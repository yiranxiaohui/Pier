import { describe, expect, it } from "vitest";
import { ConnectionLostError, isConnectionLost, PierClient, type WebSocketLike } from "../src/client.ts";

/** A socket the test drives by hand: it answers `host.hello` and records every other request. */
class FakeSocket implements WebSocketLike {
	readyState = 0;
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	readonly requests: Array<{ id: string; method: string }> = [];

	send(data: string): void {
		const frame = JSON.parse(data) as { id: string; method: string };
		if (frame.method === "host.hello") {
			queueMicrotask(() =>
				this.onmessage?.({
					data: JSON.stringify({
						type: "res",
						id: frame.id,
						ok: true,
						result: { protocolVersion: "1.76", connectionId: "c1", host: { protocolVersion: "1.76" } },
					}),
				}),
			);
			return;
		}
		this.requests.push(frame);
	}

	close(code = 1000, reason = ""): void {
		this.drop(code, reason);
	}

	open(): void {
		this.readyState = 1;
		this.onopen?.({});
	}

	drop(code: number, reason = ""): void {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.onclose?.({ code, reason });
	}
}

function connectedClient(): { client: PierClient; sockets: FakeSocket[]; ready: Promise<unknown> } {
	const sockets: FakeSocket[] = [];
	const client = new PierClient({
		url: "ws://127.0.0.1:1",
		client: { name: "test", version: "0" },
		reconnect: { initialDelayMs: 60_000 },
		createWebSocket: () => {
			const socket = new FakeSocket();
			sockets.push(socket);
			queueMicrotask(() => socket.open());
			return socket;
		},
	});
	return { client, sockets, ready: client.connect() };
}

describe("ConnectionLostError", () => {
	it("rejects pending requests when the connection drops, keeping the close reason", async () => {
		const { client, sockets, ready } = connectedClient();
		await ready;
		const pending = client.request("workspace.list");
		await Promise.resolve();
		sockets[0]?.drop(1006);
		const error = await pending.catch((e: unknown) => e);
		expect(isConnectionLost(error)).toBe(true);
		expect(error).toBeInstanceOf(ConnectionLostError);
		expect((error as Error).message).toBe("Connection closed");
		expect(client.state).toBe("reconnecting");

		client.close();
	});

	it("includes the host's reason and marks requests on a closed client", async () => {
		const { client, sockets, ready } = connectedClient();
		await ready;
		const pending = client.request("workspace.list");
		await Promise.resolve();
		sockets[0]?.drop(1013, "Client is not keeping up; reconnect and resume");
		const error = await pending.catch((e: unknown) => e);
		expect(isConnectionLost(error)).toBe(true);
		expect((error as Error).message).toBe("Connection closed: Client is not keeping up; reconnect and resume");

		client.close();
		const afterClose = await client.request("workspace.list").catch((e: unknown) => e);
		expect(isConnectionLost(afterClose)).toBe(true);
		expect(isConnectionLost(new Error("Connection closed"))).toBe(false);
	});
});
