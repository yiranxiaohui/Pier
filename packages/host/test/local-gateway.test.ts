import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import type { EventFrame } from "@pier/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection, MAX_BUFFERED_BYTES, type RequestHandler } from "../src/connection.ts";
import { describeEnd, LOCAL_MAX_BUFFERED_BYTES } from "../src/gateway/local-gateway.ts";
import { type GatewayScenarioResults, runGatewayScenarios } from "./fixtures/local-gateway-scenarios.ts";

const MiB = 1024 * 1024;

function expectScenarios(results: GatewayScenarioResults): void {
	// Soft: a platform that differs shows every difference at once.
	const check = expect.soft;
	check(results.bigFrame).toBe(20 * MiB);
	check(results.oversized.received).toBe(false);
	check(results.oversized.closeCode).not.toBe(1000);
	check(results.origins.allowed).toContain(" 101 ");
	check(results.origins.missing).toContain(" 101 ");
	check(results.origins.other).toContain(" 403 ");
	check(results.peer).toBe("a b");
	check(results.binary).toEqual({ code: 1003, reason: "Binary frames are not supported" });
	// Bun on Windows reports nothing queued here (`getBufferedAmount()` stays 0).
	if (results.runtime === "node" || process.platform !== "win32") check(results.backpressure.queued).toBeGreaterThan(0);
	check(results.backpressure).toMatchObject({
		frames: 40,
		closeCode: 1013,
		closeReason: "Client is not keeping up; reconnect and resume",
	});
	check(results.logs).toEqual(
		expect.arrayContaining([
			expect.stringMatching(/^local connection lost \(1006\) after \d+s$/),
			"closed a local connection (1003 Binary frames are not supported) after 0s",
			expect.stringMatching(
				/^closed a local connection \(1013 Client is not keeping up; reconnect and resume(; \d+\.\d MB queued)?\) after \d+s$/,
			),
		]),
	);
	// Clients that close normally are not logged.
	check(results.logs.some((line) => line.includes("(1000"))).toBe(false);
}

describe("local gateway", () => {
	it("passes the gateway scenarios on Node (ws)", async () => {
		const results = await runGatewayScenarios();
		expect(results.runtime).toBe("node");
		expectScenarios(results);
	}, 60_000);

	const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
	it.skipIf(bun.status !== 0)(
		"passes the gateway scenarios on Bun (Bun.serve, as in the Pier executable)",
		() => {
			const fixture = join(import.meta.dirname, "fixtures", "local-gateway.ts");
			const output = execFileSync("bun", [fixture], { encoding: "utf8", timeout: 90_000 });
			const results = JSON.parse(output.trim().split("\n").at(-1) ?? "") as GatewayScenarioResults;
			expect(results.runtime).toBe("bun");
			expectScenarios(results);
		},
		120_000,
	);

	it("describes connections that ended other than normally", () => {
		expect(describeEnd(undefined, 1000, "Client closed", 5_000)).toBeUndefined();
		expect(describeEnd(undefined, 1001, "", 5_000)).toBeUndefined();
		expect(describeEnd(undefined, 1006, "", 75_000)).toBe("local connection lost (1006) after 1m 15s");
		expect(describeEnd(undefined, 1009, "Max payload size exceeded", 3_700_000)).toBe(
			"local connection lost (1009 Max payload size exceeded) after 1h 1m",
		);
		expect(describeEnd({ code: 1001, reason: "Host shutting down", queued: 0 }, 1001, "", 1_000)).toBeUndefined();
		expect(describeEnd({ code: 4401, reason: "Authentication failed", queued: 0 }, 4401, "", 1_000)).toBe(
			"closed a local connection (4401 Authentication failed) after 1s",
		);
		expect(describeEnd({ code: 1013, reason: "Client is not keeping up", queued: 300 * MiB }, 1006, "", 20_000)).toBe(
			"closed a local connection (1013 Client is not keeping up; 300.0 MB queued) after 20s",
		);
	});
});

describe("Connection backpressure limit", () => {
	const handler: RequestHandler = { handle: () => Promise.reject(new Error("unused")), disconnected: () => {} };
	const frame: EventFrame = { type: "evt", event: { type: "host.notice", level: "info", message: "x" } };
	afterEach(() => vi.useRealTimers());

	it("pauses on a large remote burst and drains responses and events in order", async () => {
		vi.useFakeTimers();
		const sent: Array<string | number> = [];
		const transport = {
			bufferedAmount: 0,
			send(data: string) {
				const message = JSON.parse(data);
				sent.push(message.seq ?? message.id);
				this.bufferedAmount += 2_500_000;
			},
			close: vi.fn(),
		};
		const remote = new Connection("remote", transport, {
			...handler,
			handle: async () => ({ response: { type: "res", ok: true, id: "response", result: {} }, after: [] }),
		});
		for (let seq = 1; seq <= 7; seq++) remote.send({ ...frame, seq });
		await remote.receive("request");
		remote.send({ ...frame, seq: 8 });
		expect(sent).toEqual([1, 2]);
		expect(remote.bufferedAmount).toBeGreaterThan(transport.bufferedAmount);
		vi.advanceTimersByTime(100);
		expect(sent).toEqual([1, 2]);
		for (let i = 0; i < 4; i++) {
			transport.bufferedAmount = 0;
			vi.advanceTimersByTime(100);
		}
		expect(sent).toEqual([1, 2, 3, 4, 5, 6, 7, "response", 8]);
		expect(transport.close).not.toHaveBeenCalled();
		expect(remote.bufferedAmount).toBe(transport.bufferedAmount);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("bounds deferred sends and releases them on disconnect", () => {
		vi.useFakeTimers();
		const transport = { bufferedAmount: 5 * MiB, maxBufferedBytes: 100, send: vi.fn(), close: vi.fn() };
		const remote = new Connection("remote", transport, handler);
		remote.send(frame);
		expect(remote.isClosed).toBe(false);
		remote.send(frame);
		expect(transport.close).toHaveBeenCalledWith(1013, "Client is not keeping up; reconnect and resume");
		const next = new Connection("remote", transport, handler);
		next.send(frame);
		next.onTransportClosed();
		transport.bufferedAmount = 0;
		expect(vi.getTimerCount()).toBe(0);
		expect(next.bufferedAmount).toBe(0);
		expect(transport.send).not.toHaveBeenCalled();
	});

	it("closes a stalled remote connection and respects the larger local limit", () => {
		vi.useFakeTimers();
		const closes: Array<[number | undefined, string | undefined]> = [];
		const remote = new Connection(
			"remote",
			{
				bufferedAmount: MAX_BUFFERED_BYTES + 1,
				send: () => {},
				close: (code, reason) => closes.push([code, reason]),
			},
			handler,
		);
		remote.send(frame);
		expect(closes).toEqual([]);
		vi.advanceTimersByTime(30_000);
		expect(closes).toEqual([[1013, "Client is not keeping up; reconnect and resume"]]);

		const sent: string[] = [];
		const local = new Connection(
			"local",
			{
				bufferedAmount: MAX_BUFFERED_BYTES + 1,
				maxBufferedBytes: LOCAL_MAX_BUFFERED_BYTES,
				send: (data) => sent.push(data),
				close: () => closes.push([0, "local"]),
			},
			handler,
		);
		local.send(frame);
		expect(sent).toHaveLength(1);
		expect(local.isClosed).toBe(false);
	});
});
