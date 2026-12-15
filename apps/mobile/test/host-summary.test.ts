import { afterEach, describe, expect, it, vi } from "vitest";
import { hostSummary, isHostConnected } from "../src/host-summary.ts";
import type { PairedHost } from "../src/hosts.ts";

const host: PairedHost = {
	hostId: "test",
	hostName: "Workstation",
	hostPublicKey: "",
	deviceId: "phone",
	pairedAt: "2026-10-10T10:00:00Z",
	lastConnectedAt: "2026-10-10T10:50:00Z",
	addresses: ["192.0.2.1:7433", "example.test:7433"],
	relays: ["wss://relay.example.test"],
};

describe("home screen computer summary", () => {
	afterEach(() => vi.useRealTimers());

	it("keeps the additional address count separate from a potentially truncated address", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-10-10T11:00:00Z"));
		expect(hostSummary(host)).toMatchObject({
			tone: "muted",
			label: "10 分钟前",
			description: "上次连接 10 分钟前",
			address: "192.0.2.1:7433",
			extra: 2,
		});
		expect(hostSummary({ ...host, lastConnectedAt: undefined, addresses: [] })).toMatchObject({
			description: "配对时间 1 小时前",
			address: "中继 · relay.example.test",
			extra: 0,
		});
	});

	it("prefers the actual live route even if the first saved address is different", () => {
		expect(
			hostSummary(host, { connection: "open", route: { kind: "direct", address: "example.test:7433" } }),
		).toMatchObject({
			label: "已连接",
			address: "直连 · example.test:7433",
			extra: 2,
		});
		expect(
			hostSummary(host, { connection: "open", route: { kind: "relay", relay: "wss://relay.example.test" } }),
		).toMatchObject({
			address: "中继 · relay.example.test",
			extra: 2,
		});
		expect(
			hostSummary(host, { connection: "open", route: { kind: "p2p", relay: "wss://relay.example.test" } }),
		).toMatchObject({
			address: "P2P 直连",
			extra: 0,
		});
	});

	it("ignores the previous route when reconnecting or after a pairing is revoked", () => {
		const route = { kind: "relay", relay: "ws://old.example.test" } as const;
		expect(hostSummary(host, { connection: "connecting" }).label).toBe("连接中");
		expect(hostSummary(host, { connection: "reconnecting", route })).toMatchObject({
			label: "重连中",
			address: "192.0.2.1:7433",
		});
		expect(hostSummary(host, { connection: "open", revoked: true, route })).toMatchObject({
			label: "需重新配对",
			tone: "danger",
			address: "192.0.2.1:7433",
		});
	});

	it("only counts open, authorized connections", () => {
		expect(isHostConnected({ connection: "open" })).toBe(true);
		expect(isHostConnected({ connection: "open", revoked: true })).toBe(false);
		for (const connection of ["none", "idle", "connecting", "reconnecting", "closed"] as const) {
			expect(isHostConnected({ connection })).toBe(false);
		}
		expect(isHostConnected()).toBe(false);
	});

	it("handles a saved pairing with no usable time or addresses", () => {
		const saved = { ...host, addresses: [], relays: [], lastConnectedAt: undefined, pairedAt: "" };
		expect(hostSummary(saved, { connection: "closed" })).toMatchObject({ label: "已配对", address: "", extra: 0 });
	});
});
