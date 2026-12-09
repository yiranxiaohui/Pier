/**
 * Picking up relayed connections that fail, run under Node (`ws`) by `relay-client.test.ts` and
 * under Bun (as in the Pier executable) through `relay-accept.ts` in this directory. A fake relay
 * registers the host, then announces device connections the host cannot pick up: one the relay
 * refuses with 404 (the device left before the host answered), and one the relay never answers
 * until the host stops.
 */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
	createRelayChallenge,
	generateKeyPair,
	RELAY_PROTOCOL_VERSION,
	type RelayRegisterMessage,
	type RelayServerMessage,
} from "@pier/crypto";
import { WebSocketServer } from "ws";
import { RelayClient } from "../../src/remote/relay-client.ts";

export interface RelayAcceptResults {
	runtime: "bun" | "node";
	/** Connections handed to the host's secure channel (none can open here). */
	incoming: number;
	/** Accept requests that reached the relay, by id. */
	accepts: string[];
	logs: string[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(10);
	}
}

function refuse(socket: Socket, status: number, message: string): void {
	socket.write(
		`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
	);
	socket.destroy();
}

export async function runRelayAcceptScenarios(): Promise<RelayAcceptResults> {
	const accepts: string[] = [];
	const held = new Set<Socket>();
	const wss = new WebSocketServer({ noServer: true });
	const server = createServer();
	server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
		const url = new URL(req.url ?? "/", "http://relay");
		if (url.pathname === "/v1/host") {
			wss.handleUpgrade(req, socket, head, (ws) => {
				const challenge = createRelayChallenge();
				const send = (message: RelayServerMessage) => ws.send(JSON.stringify(message));
				ws.on("message", (data) => {
					const message = JSON.parse(data.toString()) as RelayRegisterMessage;
					if (message.t !== "register" || !challenge.verify(message.pk, message.proof)) {
						ws.close(4601, "Unauthorized");
						return;
					}
					send({ t: "registered", mode: "open", iceServers: [] });
					// The device went away before the host picked it up.
					send({ t: "incoming", id: "gone", addr: "192.0.2.1" });
					// The relay takes its time with this one.
					send({ t: "incoming", id: "slow" });
				});
				send({ t: "challenge", v: RELAY_PROTOCOL_VERSION, mode: "open", nonce: challenge.nonce, ek: challenge.ek });
			});
			return;
		}
		if (url.pathname === "/v1/accept") {
			const id = url.searchParams.get("id") ?? "";
			accepts.push(id);
			if (id === "slow") {
				held.add(socket);
				socket.on("error", () => {});
				socket.on("close", () => held.delete(socket));
				return;
			}
			refuse(socket, 404, "Not Found");
			return;
		}
		refuse(socket, 404, "Not Found");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;

	const logs: string[] = [];
	let incoming = 0;
	const client = new RelayClient({
		url: `ws://127.0.0.1:${port}`,
		identity: generateKeyPair(),
		onIncoming: (socket) => {
			incoming += 1;
			socket.close();
		},
		onChange: () => {},
		log: (message) => logs.push(message),
	});
	try {
		await waitFor(() => client.state === "online", "registration");
		await waitFor(() => accepts.includes("gone") && accepts.includes("slow"), "both accept requests");
		await waitFor(() => logs.some((line) => line.includes("could not pick up")), "the refused accept");
		// Errors a failed handshake still has to deliver arrive meanwhile.
		await sleep(300);
		// Stopping drops the accept the relay is still holding.
		client.stop();
		await sleep(300);
	} finally {
		client.stop();
		for (const socket of held) socket.destroy();
		wss.close();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	return { runtime: "Bun" in globalThis ? "bun" : "node", incoming, accepts, logs };
}
