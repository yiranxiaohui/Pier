import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { MethodParamsSchemas } from "@pier/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as probe from "../src/xray/probe.ts";
import { XraySources } from "../src/xray/sources.ts";
import { deferred, startTestHost } from "./helpers.ts";

const sample = { ip: "192.0.2.11", countryCode: "JP", latencyMs: 64, testedAt: "2026-12-29T00:00:00.000Z" };

describe("proxy exit checks", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("only accepts a stored ID and extracts IPv4/IPv6 and region, never the raw trace", () => {
		const schema = MethodParamsSchemas["runtime.testProxyNode"];
		expect(schema.safeParse({ id: "http://proxy.test" }).success).toBe(false);
		expect(schema.safeParse({ id: randomUUID(), url: "https://example.test" }).success).toBe(false);
		for (const ip of ["192.0.2.11", "2001:db8::8"])
			expect(probe.parseTrace(`ip=${ip}\r\nloc=JP\r\nextra=private\r\n`)).toEqual({ ip, countryCode: "JP" });
		for (const trace of ["ip=test\nloc=JP", "ip=192.0.2.11", "ip=::1%eth0\nloc=JP", "ip=::1\nloc=private"]) {
			expect(() => probe.parseTrace(trace)).toThrow("出口信息");
		}
	});

	it("uses a fixed CONNECT tunnel even with wildcard NO_PROXY, and aborts a stalled handshake", async () => {
		vi.stubEnv("NO_PROXY", "*");
		vi.stubEnv("no_proxy", "*");
		const proxy = createServer();
		proxy.listen(0, "127.0.0.1");
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string") throw new Error("missing port");
		const controller = new AbortController();
		try {
			const connecting = once(proxy, "connect");
			const check = probe.probeProxy(`http://127.0.0.1:${address.port}`, controller.signal);
			const [req, socket] = await connecting;
			socket.once("end", () => socket.end());
			socket.resume();
			const closed = once(socket, "close");
			controller.abort();
			await expect(check).rejects.toThrow();
			await closed;
			expect(req.url).toBe("www.cloudflare.com:443");
			expect(req.headers.authorization).toBeUndefined();
			expect(req.headers.cookie).toBeUndefined();
		} finally {
			controller.abort();
			proxy.close();
		}
	});

	it("shares checks, bounds concurrency, discards stale results and closes temporary listeners", async () => {
		vi.stubEnv("PIER_XRAY_PATH", process.execPath);
		const t = await startTestHost();
		const sources = new XraySources(t.host.pierDir, t.host.config);
		const { promise, resolve } = deferred<typeof sample>();
		const check = vi.spyOn(probe, "probeProxy").mockReturnValue(promise);
		try {
			const {
				sources: [source],
			} = await sources.change({
				action: "import",
				kind: "nodes",
				name: "test",
				input: Array.from({ length: 5 }, (_, n) => `http://127.0.0.1:${8100 + n}#test${n}`).join("\n"),
			});
			if (!source) throw new Error("missing source");
			const ids = source.nodes.map((n) => n.id);
			const checks = [...ids.slice(0, 4), ids[0] ?? ""].map((id) => sources.test(id));
			const settled = Promise.allSettled(checks);
			await expect(sources.test(ids[4] ?? "")).rejects.toMatchObject({ code: "CONFLICT" });
			await expect.poll(() => check.mock.calls.length).toBe(4);
			await sources.change({ action: "remove", id: source.id });
			resolve(sample);
			for (const result of await settled)
				expect(result).toMatchObject({ status: "rejected", reason: { code: "CONFLICT" } });
			for (const [route] of check.mock.calls) {
				const socket = connect(Number(new URL(route).port), "127.0.0.1");
				await expect(once(socket, "connect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
			}
		} finally {
			resolve(sample);
			sources.shutdown();
			await t.close();
		}
	});

	it("returns just the test result over RPC and leaves bindings and sources untouched on failures", async () => {
		vi.stubEnv("PIER_XRAY_PATH", process.execPath);
		const t = await startTestHost();
		const check = vi.spyOn(probe, "probeProxy").mockResolvedValueOnce(sample).mockRejectedValue(new Error("private"));
		try {
			const client = await t.connect();
			const data = await client.request("runtime.updateProxySources", {
				action: "import",
				kind: "nodes",
				name: "work",
				input: "socks5://user:private@127.0.0.1:8100#Office",
			});
			const id = data.sources[0]?.nodes[0]?.id;
			if (!id) throw new Error("missing node");
			expect(check).not.toHaveBeenCalled();
			await expect(client.request("runtime.testProxyNode", { id })).resolves.toEqual(sample);
			await expect(client.request("runtime.testProxyNode", { id })).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.not.stringContaining("private"),
			});
			await expect(client.request("runtime.testProxyNode", { id: randomUUID() })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			expect(check).toHaveBeenCalledTimes(2);
			expect(t.host.config.accountProxy("codex")).toBeUndefined();
			expect(await client.request("runtime.proxySources")).toEqual(data);
		} finally {
			await t.close();
		}
	});
});
