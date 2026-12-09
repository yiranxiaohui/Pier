import { ChannelResponder, generateKeyPair, type SecureTransport } from "@pier/crypto";
import { describe, expect, it } from "vitest";
import type { WebSocketLike } from "../src/client.ts";
import { SecureWebSocket } from "../src/secure.ts";

/** A host socket in memory: answers the IK handshake and hands out the host's transport. */
function fakeHost() {
	const hostKeys = generateKeyPair();
	const responder = new ChannelResponder({
		hostKeyPair: hostKeys,
		hostHello: { hostId: "h", hostName: "Host" },
		isKnownDevice: () => true,
		pairingOpen: () => false,
	});
	let transport: SecureTransport | undefined;
	let socket: (WebSocketLike & { deliver(text: string): void }) | undefined;
	const createWebSocket = (): WebSocketLike => {
		const s = {
			readyState: 0,
			onopen: null as ((event: unknown) => void) | null,
			onmessage: null as ((event: { data: unknown }) => void) | null,
			onclose: null as ((event: { code?: number; reason?: string }) => void) | null,
			onerror: null as ((event: unknown) => void) | null,
			send(frame: string) {
				if (transport) return;
				const step = responder.receive(frame);
				if (step.kind !== "connected") throw new Error(step.kind);
				transport = step.transport;
				setTimeout(() => s.deliver(step.frame), 0);
			},
			close(code = 1000, reason = "") {
				if (s.readyState === 3) return;
				s.readyState = 3;
				// Like a WebSocket: the other side echoes the close frame.
				setTimeout(() => s.onclose?.({ code, reason }), 0);
			},
			deliver(text: string) {
				s.onmessage?.({ data: text });
			},
		};
		socket = s;
		setTimeout(() => {
			s.readyState = 1;
			s.onopen?.({});
		}, 0);
		return s;
	};
	return {
		hostPublicKey: hostKeys.publicKey,
		createWebSocket,
		get transport() {
			return transport;
		},
		get socket() {
			return socket;
		},
	};
}

describe("secure socket", () => {
	it("closes with the reason the encrypted channel failed", async () => {
		const host = fakeHost();
		const secure = new SecureWebSocket({
			addresses: ["127.0.0.1:1"],
			hostPublicKey: host.hostPublicKey,
			deviceKeyPair: generateKeyPair(),
			createWebSocket: host.createWebSocket,
		});
		await new Promise<void>((resolve) => {
			secure.onopen = () => resolve();
		});
		const closed = new Promise<{ code?: number; reason?: string }>((resolve) => {
			secure.onclose = resolve;
		});
		const frame = host.transport?.seal('{"type":"evt"}') ?? "";
		host.socket?.deliver(frame);
		host.socket?.deliver(frame);
		expect(await closed).toEqual({ code: 4400, reason: "Secure channel: Replayed frame" });
	});
});
