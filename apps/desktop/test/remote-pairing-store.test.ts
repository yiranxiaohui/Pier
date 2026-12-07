/* biome-ignore-all lint/complexity/useLiteralKeys: Seed private store state without changing its public API. */
import type { PierClient } from "@pier/client";
import type { EventFrame, PairingRequest, RemoteAccessStatus } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../src/lib/bridge.ts";
import { LOCAL_NODE, PierStore } from "../src/lib/store.tsx";

beforeEach(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));
afterEach(() => vi.unstubAllGlobals());

const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
const code = { uri: "pier://pair?v=1&host=peer", expiresAt, addresses: ["10.0.0.2:7433"], relays: [] };

const status = (patch: Partial<RemoteAccessStatus>): RemoteAccessStatus => ({
	enabled: true,
	port: 7433,
	running: true,
	addresses: ["10.0.0.2:7433"],
	hostFingerprint: "peer-key",
	mdns: false,
	pairingActive: true,
	pairingExpiresAt: expiresAt,
	...patch,
});

const request: PairingRequest = {
	id: "req-1",
	device: { name: "New phone", platform: "android" },
	fingerprint: "AAAA-BBBB",
	createdAt: new Date().toISOString(),
	expiresAt: new Date(Date.now() + 120_000).toISOString(),
	initiator: { deviceId: "this-computer", name: "desk" },
};

function setup() {
	const store = new PierStore({ kind: "tauri" } as unknown as Bridge);
	let remote = status({});
	const local = vi.fn(async (method: string) => {
		throw new Error(`Unexpected local request: ${method}`);
	});
	const peer = vi.fn(async (method: string, _params?: unknown) => {
		if (method === "pairing.start") return code;
		if (method === "pairing.cancel") return { cancelled: true };
		if (method === "pairing.respond") return { accepted: true };
		if (method === "remote.status") return remote;
		if (method === "device.list") return { devices: [] };
		if (method === "peer.list") return { peers: [] };
		throw new Error(`Unexpected request: ${method}`);
	});
	store["clients"].set(LOCAL_NODE, { request: local } as unknown as PierClient);
	store["clients"].set("peer", { request: peer, close: vi.fn() } as unknown as PierClient);
	store["patchNode"]("peer", { connection: "open" });
	store["set"]({ peers: [{ id: "peer", name: "spark", addresses: [], deviceId: "d", pairedAt: "", connected: true }] });
	return {
		store,
		local,
		peer,
		setRemote: (next: RemoteAccessStatus) => {
			remote = next;
		},
	};
}

const event = (e: EventFrame["event"]): EventFrame => ({ type: "evt", event: e });

describe("pairing a new device with a paired computer (1.84)", () => {
	it("shows the code generated there, then asks here and answers that computer", async () => {
		const { store, local, peer } = setup();
		await store.startPeerPairing("peer");
		expect(store.getState().peerPairings.peer).toEqual(code);
		expect(peer).toHaveBeenCalledWith("pairing.start");

		store["onNodeEvent"]("peer", event({ type: "pairing.request", request }));
		// The code is used up; the question belongs to that computer.
		expect(store.getState().peerPairings.peer).toBeUndefined();
		expect(store.getState().pairingRequests).toEqual([{ ...request, node: "peer" }]);

		await store.respondPairing(request.id, true, "peer");
		expect(peer).toHaveBeenCalledWith("pairing.respond", { requestId: request.id, accept: true });
		expect(store.getState().pairingRequests).toEqual([]);
		expect(local).not.toHaveBeenCalled();
	});

	it("keeps requests of different computers apart and names the computer in the result", () => {
		const { store } = setup();
		store["onLocalEvent"](event({ type: "pairing.request", request: { ...request, initiator: undefined } }));
		store["onNodeEvent"]("peer", event({ type: "pairing.request", request }));
		expect(store.getState().pairingRequests.map((r) => r.node)).toEqual([LOCAL_NODE, "peer"]);
		store["onNodeEvent"]("peer", event({ type: "pairing.resolved", requestId: request.id, resolution: "accepted" }));
		expect(store.getState().pairingRequests.map((r) => r.node)).toEqual([LOCAL_NODE]);
		expect(store.getState().toasts.at(-1)?.message).toBe("spark · New phone：已配对");
	});

	it("stops showing the code once it expired, was used, or was replaced there", async () => {
		const { store, setRemote } = setup();
		await store.startPeerPairing("peer");
		await store.remoteOverview("peer");
		expect(store.getState().peerPairings.peer).toEqual(code);

		setRemote(status({ pairingExpiresAt: new Date(Date.now() + 60_000).toISOString() }));
		await store.remoteOverview("peer");
		expect(store.getState().peerPairings.peer).toBeUndefined();

		await store.startPeerPairing("peer");
		setRemote(status({ pairingActive: false, pairingExpiresAt: undefined }));
		await store.remoteOverview("peer");
		expect(store.getState().peerPairings.peer).toBeUndefined();
	});

	it("does not let an earlier status read hide a newer code", async () => {
		const { store, peer } = setup();
		let answer!: (value: RemoteAccessStatus) => void;
		peer.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					answer = resolve as (value: RemoteAccessStatus) => void;
				}),
		);
		const reading = store.remoteOverview("peer");
		await store.startPeerPairing("peer");
		answer(status({ pairingActive: false, pairingExpiresAt: undefined }));
		await reading;
		expect(store.getState().peerPairings.peer).toEqual(code);
	});

	it("forgets the code and the questions of a computer it disconnected from", async () => {
		const { store } = setup();
		await store.startPeerPairing("peer");
		store["onNodeEvent"]("peer", event({ type: "pairing.request", request }));
		await store.startPeerPairing("peer");
		store["closeNode"]("peer");
		expect(store.getState().peerPairings.peer).toBeUndefined();
		expect(store.getState().pairingRequests).toEqual([]);
	});

	it("cancels the code it shows on that computer", async () => {
		const { store, peer } = setup();
		await store.startPeerPairing("peer");
		await store.cancelPeerPairing("peer");
		expect(store.getState().peerPairings.peer).toBeUndefined();
		expect(peer).toHaveBeenCalledWith("pairing.cancel");
	});

	it("drops this computer's own code once a paired computer replaced it", async () => {
		const { store, local } = setup();
		local.mockResolvedValueOnce(code);
		await store.startPairing();
		expect(store.getState().pairing).toEqual(code);
		store["onLocalEvent"](event({ type: "remote.changed", status: status({}) }));
		expect(store.getState().pairing).toEqual(code);
		store["onLocalEvent"](
			event({
				type: "remote.changed",
				status: status({
					pairingExpiresAt: new Date(Date.now() + 60_000).toISOString(),
					pairingInitiator: { deviceId: "d", name: "desk" },
				}),
			}),
		);
		expect(store.getState().pairing).toBeUndefined();
	});
});
