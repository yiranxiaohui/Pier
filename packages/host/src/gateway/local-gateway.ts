import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type { Transport } from "../connection.ts";
import type { PierHost } from "../host.ts";

/** Origins of the Tauri WebView (production and Vite dev server). Clients without an Origin (CLI) are allowed. */
export const DEFAULT_ALLOWED_ORIGINS = [
	"tauri://localhost",
	"http://tauri.localhost",
	"https://tauri.localhost",
	"http://localhost:1420",
	"http://127.0.0.1:1420",
];

/** `ws://127.0.0.1:<port>/peer/<peerId>` connects to a paired computer through this host. */
export const PEER_PATH = "/peer/";

/** Largest frame a local client may send (images are sent inline). */
export const MAX_LOCAL_PAYLOAD_BYTES = 64 * 1024 * 1024;

/**
 * How far a local client may fall behind before its connection is closed. The desktop UI on the
 * same computer only falls behind while its window is busy (drawing a long session, a burst of
 * snapshots after a reconnect) and then catches up; closing it would only make it reconnect and
 * ask for all of it again. So only a window that stopped reading for good is cut off.
 */
export const LOCAL_MAX_BUFFERED_BYTES = 256 * 1024 * 1024;

/** A close waits this long for what is still queued to reach the client, then the socket is dropped. */
export const CLOSE_DRAIN_TIMEOUT_MS = 30_000;

export interface LocalGatewayOptions {
	/** 0 picks a free port. */
	port?: number;
	allowedOrigins?: string[];
	/** Maximum incoming frame size (default {@link MAX_LOCAL_PAYLOAD_BYTES}). */
	maxPayloadBytes?: number;
	/** Bytes that may be queued for a local connection before it is closed (default {@link LOCAL_MAX_BUFFERED_BYTES}). */
	maxBufferedBytes?: number;
	/** How long a close waits for queued frames on Bun (default {@link CLOSE_DRAIN_TIMEOUT_MS}). */
	closeDrainTimeoutMs?: number;
	/** Diagnostics: local connections that ended other than normally. */
	log?: (message: string) => void;
}

export interface LocalGateway {
	readonly port: number;
	readonly url: string;
	close(): Promise<void>;
}

/** A client socket, the same on Node (`ws`) and on Bun (`Bun.serve`). */
interface GatewaySocket {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	/** Bytes queued for the client but not sent yet. */
	readonly bufferedAmount: number;
	on(event: "message", listener: (data: { toString(): string }, isBinary: boolean) => void): unknown;
	on(event: "close", listener: (code: number, reason: { toString(): string }) => void): unknown;
	on(event: "error", listener: () => void): unknown;
}

interface Settings {
	port: number;
	allowed: ReadonlySet<string>;
	maxPayloadBytes: number;
	closeDrainTimeoutMs: number;
}

type Accept = (socket: GatewaySocket, path: string) => void;

/**
 * WebSocket gateway bound to 127.0.0.1 for the desktop UI and local tools. Browsers
 * cannot set headers on WebSockets, so the local token is checked in `host.hello`;
 * the Origin check keeps other web pages from even opening a connection.
 *
 * `/peer/<peerId>` is proxied to that paired computer over the secure channel; the first
 * frame must still be `host.hello` with the local token.
 *
 * In the Pier executable (Bun) the gateway runs on `Bun.serve`: Bun's stand-in for the `ws`
 * package ignores `maxPayload` (it cuts off frames over 16 MiB without a close frame), reports
 * only part of what is queued as `bufferedAmount`, and loses the close frame, reason included,
 * when a connection with frames still queued is closed. The client then saw only "Connection
 * closed". Under Node (development, tests) the `ws` package is used.
 */
export function startLocalGateway(host: PierHost, options: LocalGatewayOptions = {}): Promise<LocalGateway> {
	const settings: Settings = {
		port: options.port ?? 0,
		allowed: new Set(options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS),
		maxPayloadBytes: options.maxPayloadBytes ?? MAX_LOCAL_PAYLOAD_BYTES,
		closeDrainTimeoutMs: options.closeDrainTimeoutMs ?? CLOSE_DRAIN_TIMEOUT_MS,
	};
	const maxBufferedBytes = options.maxBufferedBytes ?? LOCAL_MAX_BUFFERED_BYTES;
	const log = options.log;

	const accept: Accept = (socket, path) => {
		if (path.startsWith(PEER_PATH)) {
			// The desktop UI talking to a paired computer (see PeerManager.attachProxy).
			let peerId = "";
			try {
				peerId = decodeURIComponent(path.slice(PEER_PATH.length));
			} catch {
				// Malformed escape: unknown peer.
			}
			host.peers.attachProxy(socket, peerId);
			return;
		}
		const openedAt = Date.now();
		let closing: { code: number; reason: string; queued: number } | undefined;
		const transport: Transport = {
			send: (data) => socket.send(data),
			close: (code, reason) => {
				closing ??= { code: code ?? 1005, reason: reason ?? "", queued: socket.bufferedAmount };
				socket.close(code, reason);
			},
			get bufferedAmount() {
				return socket.bufferedAmount;
			},
			maxBufferedBytes,
		};
		const connection = host.connect(transport, "local");
		socket.on("message", (data, isBinary) => {
			if (isBinary) {
				connection.close(1003, "Binary frames are not supported");
				return;
			}
			void connection.receive(data.toString()).catch(() => connection.close(1011, "Internal error"));
		});
		socket.on("close", (code, reason) => {
			connection.onTransportClosed();
			const message = describeEnd(closing, code, reason.toString(), Date.now() - openedAt);
			if (message) log?.(message);
		});
		socket.on("error", () => connection.onTransportClosed());
	};

	const bun = (globalThis as { Bun?: BunRuntime }).Bun;
	return bun ? startBunGateway(bun, settings, accept) : startWsGateway(settings, accept);
}

/** A line for the log when a local connection ended other than normally, else undefined. */
export function describeEnd(
	closing: { code: number; reason: string; queued: number } | undefined,
	code: number,
	reason: string,
	durationMs: number,
): string | undefined {
	const after = `after ${formatDuration(durationMs)}`;
	if (closing) {
		// The host closed it; shutting down is normal.
		if (closing.code === 1000 || closing.code === 1001) return undefined;
		const queued = closing.queued > 0 ? `; ${formatMegabytes(closing.queued)} queued` : "";
		return `closed a local connection (${closing.code}${closing.reason ? ` ${closing.reason}` : ""}${queued}) ${after}`;
	}
	// The desktop closes with 1000 (host restarted, app quit) or 1001 (window reloaded).
	if (code === 1000 || code === 1001) return undefined;
	return `local connection lost (${code}${reason ? ` ${reason}` : ""}) ${after}`;
}

function formatDuration(ms: number): string {
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatMegabytes(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function startWsGateway(settings: Settings, accept: Accept): Promise<LocalGateway> {
	const wss = new WebSocketServer({
		host: "127.0.0.1",
		port: settings.port,
		maxPayload: settings.maxPayloadBytes,
		verifyClient: (
			info: { origin: string; req: IncomingMessage },
			done: (ok: boolean, code?: number, message?: string) => void,
		) => {
			if (!info.origin || settings.allowed.has(info.origin)) done(true);
			else done(false, 403, "Origin not allowed");
		},
	});
	wss.on("connection", (socket, req) => accept(socket, (req.url ?? "/").split("?")[0] ?? "/"));

	return new Promise((resolve, reject) => {
		wss.once("error", reject);
		wss.once("listening", () => {
			wss.off("error", reject);
			const port = (wss.address() as AddressInfo).port;
			resolve({
				port,
				url: `ws://127.0.0.1:${port}`,
				close: () =>
					new Promise<void>((done) => {
						for (const client of wss.clients) client.terminate();
						wss.close(() => done());
					}),
			});
		});
	});
}

// ---- Bun ----------------------------------------------------------------------------------

/** The parts of Bun's `ServerWebSocket` the gateway uses. */
interface BunServerWebSocket {
	readonly data: BunSocketData;
	/** Bytes sent, -1 when queued behind backpressure, 0 when dropped. */
	send(data: string): number;
	close(code?: number, reason?: string): void;
	terminate(): void;
	getBufferedAmount(): number;
}

interface BunSocketData {
	socket: BunGatewaySocket;
	path: string;
}

interface BunServer {
	readonly port: number;
	upgrade(request: Request, options: { data: BunSocketData }): boolean;
	stop(closeActiveConnections?: boolean): Promise<void> | void;
}

interface BunRuntime {
	serve(options: {
		hostname: string;
		port: number;
		fetch(request: Request, server: BunServer): Response | undefined;
		websocket: {
			maxPayloadLength: number;
			backpressureLimit: number;
			closeOnBackpressureLimit: boolean;
			perMessageDeflate: boolean;
			open(ws: BunServerWebSocket): void;
			message(ws: BunServerWebSocket, message: string | Uint8Array): void;
			drain(ws: BunServerWebSocket): void;
			close(ws: BunServerWebSocket, code: number, reason: string): void;
		};
	}): BunServer;
}

/**
 * Bun never holds a frame back itself (a dropped frame would silently break a session's event
 * order): the connection decides when its client fell too far behind (`maxBufferedBytes`).
 */
const BUN_BACKPRESSURE_LIMIT = 2 ** 31 - 1;

/** One client of the Bun gateway, with the `ws` socket API the gateway uses. */
class BunGatewaySocket extends EventEmitter implements GatewaySocket {
	private ws: BunServerWebSocket | undefined;
	private state: "connecting" | "open" | "draining" | "closing" | "closed" = "connecting";
	private pendingClose: { code?: number; reason?: string; timer: ReturnType<typeof setTimeout> } | undefined;

	constructor(private readonly drainTimeoutMs: number) {
		super();
	}

	get bufferedAmount(): number {
		return this.ws && this.state !== "closed" ? this.ws.getBufferedAmount() : 0;
	}

	opened(ws: BunServerWebSocket): void {
		this.ws = ws;
		this.state = "open";
	}

	send(data: string): void {
		if (this.state !== "open" || !this.ws) return;
		if (this.ws.send(data) === 0) throw new Error("The frame could not be sent");
	}

	close(code?: number, reason?: string): void {
		const ws = this.ws;
		if (this.state !== "open" || !ws) return;
		// Bun drops what is still queued when a socket is closed, and the close frame with it: the
		// client would only see the connection end, without the reason. Close once it drained.
		if (ws.getBufferedAmount() > 0) {
			this.state = "draining";
			const timer = setTimeout(() => this.ws?.terminate(), this.drainTimeoutMs);
			timer.unref?.();
			this.pendingClose = { ...(code !== undefined ? { code } : {}), ...(reason ? { reason } : {}), timer };
			return;
		}
		this.state = "closing";
		ws.close(code, reason);
	}

	drained(): void {
		const pending = this.pendingClose;
		if (this.state !== "draining" || !pending || !this.ws || this.ws.getBufferedAmount() > 0) return;
		clearTimeout(pending.timer);
		this.pendingClose = undefined;
		this.state = "closing";
		// Not from within the drain handler: Bun does not send the FIN for a close issued there, and
		// the client waits for the connection to end until Bun's ping timeout.
		setImmediate(() => {
			if (this.state === "closing") this.ws?.close(pending.code, pending.reason);
		});
	}

	received(message: string | Uint8Array): void {
		if (this.state === "closed") return;
		const binary = typeof message !== "string";
		this.emit("message", binary ? Buffer.from(message) : message, binary);
	}

	closed(code: number, reason: string): void {
		if (this.state === "closed") return;
		this.state = "closed";
		if (this.pendingClose) clearTimeout(this.pendingClose.timer);
		this.pendingClose = undefined;
		this.emit("close", code, reason);
	}
}

function startBunGateway(bun: BunRuntime, settings: Settings, accept: Accept): Promise<LocalGateway> {
	let server: BunServer;
	try {
		server = bun.serve({
			hostname: "127.0.0.1",
			port: settings.port,
			fetch(request, srv) {
				const origin = request.headers.get("origin");
				if (origin && !settings.allowed.has(origin)) return new Response("Origin not allowed", { status: 403 });
				const data: BunSocketData = {
					socket: new BunGatewaySocket(settings.closeDrainTimeoutMs),
					path: new URL(request.url).pathname,
				};
				if (srv.upgrade(request, { data })) return undefined;
				return new Response("Upgrade Required", { status: 426 });
			},
			websocket: {
				maxPayloadLength: settings.maxPayloadBytes,
				backpressureLimit: BUN_BACKPRESSURE_LIMIT,
				closeOnBackpressureLimit: false,
				perMessageDeflate: false,
				open(ws) {
					ws.data.socket.opened(ws);
					accept(ws.data.socket, ws.data.path);
				},
				message(ws, message) {
					ws.data.socket.received(message);
				},
				drain(ws) {
					ws.data.socket.drained();
				},
				close(ws, code, reason) {
					ws.data.socket.closed(code, reason);
				},
			},
		});
	} catch (error) {
		return Promise.reject(error);
	}
	const port = server.port;
	return Promise.resolve({
		port,
		url: `ws://127.0.0.1:${port}`,
		close: async () => {
			await server.stop(true);
		},
	});
}
