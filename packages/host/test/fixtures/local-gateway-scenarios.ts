/**
 * Scenarios for the local gateway, run under Node (`ws`) by `local-gateway.test.ts` and under
 * Bun (`Bun.serve`, as in the Pier executable) through `local-gateway.ts` in this directory.
 */
import { connect, type Socket } from "node:net";
import type { Transport } from "../../src/connection.ts";
import { startLocalGateway } from "../../src/gateway/local-gateway.ts";
import type { PierHost } from "../../src/host.ts";

export interface GatewayScenarioResults {
	runtime: "bun" | "node";
	/** Length of a 20 MiB frame as the host received it. */
	bigFrame: number | null;
	/** A frame over `maxPayloadBytes`: whether it arrived, and how the client saw the connection end. */
	oversized: { received: boolean; closeCode: number };
	origins: { allowed: string; missing: string; other: string };
	peer: string | null;
	binary: { code: number; reason: string };
	backpressure: { queued: number; frames: number; closeCode: number | null; closeReason: string };
	logs: string[];
}

const MiB = 1024 * 1024;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(read: () => T | undefined, what: string, timeoutMs = 20_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(10);
	}
}

/** A host that records what reaches it and answers every frame with its length. */
function fakeHost() {
	const transports: Transport[] = [];
	const received: number[] = [];
	const peers: string[] = [];
	const host = {
		connect(transport: Transport) {
			transports.push(transport);
			let closed = false;
			return {
				receive: async (raw: string) => {
					received.push(raw.length);
					transport.send(JSON.stringify({ length: raw.length }));
				},
				close: (code?: number, reason?: string) => {
					if (closed) return;
					closed = true;
					transport.close(code, reason);
				},
				onTransportClosed: () => {
					closed = true;
				},
			};
		},
		peers: {
			attachProxy: (socket: { send(data: string): void }, id: string) => {
				peers.push(id);
				socket.send(JSON.stringify({ peer: id }));
			},
		},
	} as unknown as PierHost;
	return { host, transports, received, peers };
}

/** Upgrade a raw TCP connection and stop reading once the response headers are in. */
function rawUpgrade(
	port: number,
	path = "/",
	origin?: string,
): Promise<{ socket: Socket; status: string; rest: Buffer }> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1", () => {
			socket.write(
				[
					`GET ${path} HTTP/1.1`,
					`Host: 127.0.0.1:${port}`,
					"Upgrade: websocket",
					"Connection: Upgrade",
					"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
					"Sec-WebSocket-Version: 13",
					...(origin ? [`Origin: ${origin}`] : []),
					"",
					"",
				].join("\r\n"),
			);
		});
		let buffer = Buffer.alloc(0);
		const onData = (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			const end = buffer.indexOf("\r\n\r\n");
			if (end < 0) return;
			socket.off("data", onData);
			socket.pause();
			resolve({
				socket,
				status: buffer.subarray(0, buffer.indexOf("\r\n")).toString(),
				rest: buffer.subarray(end + 4),
			});
		};
		socket.on("data", onData);
		socket.once("error", reject);
	});
}

/** Read server frames from an upgraded raw socket until the connection ends. */
function readFrames(
	socket: Socket,
	rest: Buffer,
): Promise<{ frames: number; closeCode: number | null; closeReason: string }> {
	return new Promise((resolve) => {
		let buffer = rest;
		let frames = 0;
		let closeCode: number | null = null;
		let closeReason = "";
		const parse = () => {
			for (;;) {
				if (buffer.length < 2) return;
				const opcode = (buffer[0] ?? 0) & 0x0f;
				let length = (buffer[1] ?? 0) & 0x7f;
				let offset = 2;
				if (length === 126) {
					if (buffer.length < 4) return;
					length = buffer.readUInt16BE(2);
					offset = 4;
				} else if (length === 127) {
					if (buffer.length < 10) return;
					length = Number(buffer.readBigUInt64BE(2));
					offset = 10;
				}
				if (buffer.length < offset + length) return;
				const payload = buffer.subarray(offset, offset + length);
				if (opcode === 0x8) {
					closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : null;
					closeReason = payload.subarray(2).toString();
					// Answer like a browser (an empty, masked close frame), so the server ends the connection.
					socket.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
				} else if (opcode === 0x1) frames++;
				buffer = buffer.subarray(offset + length);
			}
		};
		parse();
		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			parse();
		});
		socket.on("close", () => resolve({ frames, closeCode, closeReason }));
		socket.on("error", () => {});
		socket.resume();
	});
}

function openSocket(url: string): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(url);
		socket.onopen = () => resolve(socket);
		socket.onerror = () => reject(new Error(`could not open ${url}`));
	});
}

function nextMessage(socket: WebSocket): Promise<string> {
	return new Promise((resolve, reject) => {
		socket.onmessage = (event) => resolve(String(event.data));
		socket.onclose = (event) => reject(new Error(`closed (${event.code})`));
	});
}

function closed(socket: WebSocket): Promise<{ code: number; reason: string }> {
	return new Promise((resolve) => {
		socket.onclose = (event) => resolve({ code: event.code, reason: event.reason });
	});
}

export async function runGatewayScenarios(): Promise<GatewayScenarioResults> {
	const logs: string[] = [];
	const fake = fakeHost();
	const gateway = await startLocalGateway(fake.host, { log: (message) => logs.push(message) });
	try {
		// A frame over Bun's default 16 MiB limit reaches the host.
		const big = await openSocket(gateway.url);
		const answer = nextMessage(big);
		big.send("x".repeat(20 * MiB));
		const bigFrame = (JSON.parse(await answer) as { length: number }).length;
		const bigClosed = closed(big);
		big.close(1000, "done");
		await bigClosed;

		// Origins: the desktop app and clients without one, nothing else.
		const allowed = await rawUpgrade(gateway.port, "/", "tauri://localhost");
		allowed.socket.destroy();
		const missing = await rawUpgrade(gateway.port, "/");
		missing.socket.destroy();
		const other = await rawUpgrade(gateway.port, "/", "https://example.com");
		other.socket.destroy();

		// `/peer/<id>` goes to the peer proxy with the id decoded.
		const peerSocket = await openSocket(`${gateway.url}/peer/a%20b`);
		const peer = (JSON.parse(await nextMessage(peerSocket)) as { peer: string }).peer;
		peerSocket.close(1000);

		// Binary frames are refused with a reason.
		const binarySocket = await openSocket(gateway.url);
		const binaryClosed = closed(binarySocket);
		binarySocket.send(new Uint8Array([1, 2, 3]));
		const binary = await binaryClosed;

		// The host closes a connection that has frames queued: they all arrive, then the close
		// frame with its reason.
		const count = fake.transports.length;
		const slow = await rawUpgrade(gateway.port, "/");
		const transport = await waitFor(() => fake.transports[count], "the slow connection");
		const chunk = "y".repeat(MiB);
		for (let i = 0; i < 40; i++) transport.send(JSON.stringify({ i, chunk }));
		await sleep(50);
		const queued = transport.bufferedAmount ?? 0;
		transport.close(1013, "Client is not keeping up; reconnect and resume");
		await sleep(200);
		const backpressure = { queued, ...(await readFrames(slow.socket, slow.rest)) };

		// A connection that just vanishes is logged.
		const lostCount = fake.transports.length;
		const lost = await rawUpgrade(gateway.port, "/");
		await waitFor(() => fake.transports[lostCount], "the lost connection");
		lost.socket.destroy();
		await waitFor(() => logs.find((line) => line.startsWith("local connection lost")), "the lost connection's log");

		// `maxPayloadBytes` is honored.
		const small = await startLocalGateway(fakeHost().host, { maxPayloadBytes: MiB });
		let oversized: GatewayScenarioResults["oversized"];
		try {
			const socket = await openSocket(small.url);
			const end = closed(socket);
			let received = false;
			socket.onmessage = () => {
				received = true;
			};
			socket.send("z".repeat(2 * MiB));
			const { code } = await end;
			oversized = { received, closeCode: code };
		} finally {
			await small.close();
		}

		return {
			runtime: process.versions.bun ? "bun" : "node",
			bigFrame,
			oversized,
			origins: { allowed: allowed.status, missing: missing.status, other: other.status },
			peer,
			binary,
			backpressure,
			logs,
		};
	} finally {
		await gateway.close();
	}
}
