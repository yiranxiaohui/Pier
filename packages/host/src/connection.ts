import { randomUUID } from "node:crypto";
import {
	type ClientInfo,
	type EventFrame,
	type HostFrame,
	PierProtocolError,
	type ResponseFrame,
} from "@pier/protocol";
import { DeltaCoalescer } from "./coalesce.ts";
import type { ManagedSession, SessionSubscriber } from "./managed-session.ts";

/** Minimal message transport (a WebSocket, or an in-memory pipe in tests). */
export interface Transport {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	/** Bytes queued but not yet flushed, when the transport can report it. */
	readonly bufferedAmount?: number;
	/** Close the connection once more than this many bytes are queued (default {@link MAX_BUFFERED_BYTES}). */
	readonly maxBufferedBytes?: number;
}

export type ConnectionKind = "local" | "remote";

/** The paired device behind a remote connection (authenticated by the secure channel). */
export interface RemoteDevice {
	id: string;
	name: string;
	/** Network address the device connected from. */
	address?: string;
}

export interface RequestHandler {
	handle(connection: Connection, raw: string): Promise<{ response: ResponseFrame; after: Array<() => void> }>;
	disconnected(connection: Connection): void;
}

/** Maximum deferred JSON on a remote connection, or the transport limit on a local one. */
export const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const PAUSE_REMOTE_BYTES = 4 * 1024 * 1024;
const RESUME_REMOTE_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_FRAMES = 8192;
const DRAIN_TIMEOUT_MS = 30_000;

export class Connection implements SessionSubscriber {
	readonly connectionId = randomUUID();
	authenticated = false;
	client: ClientInfo | undefined;
	/** Whether the client takes larger transcript images as references (`host.hello`, 1.85). */
	imageRefs = false;
	readonly subscriptions = new Set<ManagedSession>();
	private coalescer: DeltaCoalescer | undefined;
	private closed = false;
	private readonly pending: string[] = [];
	private pendingBytes = 0;
	private drainTimer: ReturnType<typeof setInterval> | undefined;
	/** Frames are handled one at a time until `host.hello` succeeds, so clients may pipeline after hello. */
	private preAuthChain: Promise<void> = Promise.resolve();

	constructor(
		readonly kind: ConnectionKind,
		private readonly transport: Transport,
		private readonly handler: RequestHandler,
		/** Set for remote connections. */
		readonly device?: RemoteDevice,
	) {}

	get isClosed(): boolean {
		return this.closed;
	}

	/** Include deferred sends so producers like terminals also pause while the link catches up. */
	get bufferedAmount(): number {
		return this.pendingBytes + (this.transport.bufferedAmount ?? 0);
	}

	setCoalesceWindow(ms: number): void {
		this.coalescer?.flush();
		this.coalescer = ms > 0 ? new DeltaCoalescer(ms, (frame) => this.write(frame)) : undefined;
	}

	/** Deliver an event frame (session subscriptions and host broadcasts). */
	send(frame: EventFrame): void {
		if (this.closed) return;
		if (this.coalescer) this.coalescer.push(frame);
		else this.write(frame);
	}

	private write(frame: HostFrame): void {
		if (this.closed) return;
		try {
			const buffered = this.transport.bufferedAmount ?? 0;
			const limit = this.transport.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
			if (this.kind === "remote" && (this.drainTimer || buffered >= PAUSE_REMOTE_BYTES)) {
				// Enqueue responses as well as events, in order. Freeze the contents now: a live
				// message can change before the next drain, and paths can switch to P2P.
				const data = JSON.stringify(frame);
				this.pendingBytes += Buffer.byteLength(data);
				if (this.pendingBytes > limit || this.pending.length >= MAX_PENDING_FRAMES) {
					this.overloaded();
					return;
				}
				this.pending.push(data);
				this.waitForDrain(buffered);
				return;
			}
			if (buffered > limit) this.overloaded();
			else this.transport.send(JSON.stringify(frame));
		} catch {
			this.close(1011, "Send failed");
		}
	}

	/** The encrypted WebSocket and P2P paths share bufferedAmount, but no drain event. */
	private waitForDrain(previous: number): void {
		if (this.drainTimer) return;
		let lastProgress = Date.now();
		this.drainTimer = setInterval(() => {
			const buffered = this.transport.bufferedAmount ?? 0;
			if (buffered < previous) lastProgress = Date.now();
			previous = buffered;
			if (Date.now() - lastProgress >= DRAIN_TIMEOUT_MS) return this.overloaded();
			if (buffered > RESUME_REMOTE_BYTES) return;
			try {
				while (this.pending.length && (this.transport.bufferedAmount ?? 0) < PAUSE_REMOTE_BYTES) {
					const data = this.pending.shift();
					if (data === undefined) break;
					this.pendingBytes -= Buffer.byteLength(data);
					this.transport.send(data);
				}
			} catch {
				this.close(1011, "Send failed");
				return;
			}
			if (!this.pending.length) this.clearPending();
			else lastProgress = Date.now();
		}, 25);
		this.drainTimer.unref?.();
	}

	private overloaded(): void {
		this.close(1013, "Client is not keeping up; reconnect and resume");
	}

	private clearPending(): void {
		clearInterval(this.drainTimer);
		this.drainTimer = undefined;
		this.pending.length = 0;
		this.pendingBytes = 0;
	}

	async receive(raw: string): Promise<void> {
		if (this.closed) return;
		if (!this.authenticated) {
			const run = this.preAuthChain.then(() => this.process(raw));
			this.preAuthChain = run.catch(() => undefined);
			return run;
		}
		return this.process(raw);
	}

	private async process(raw: string): Promise<void> {
		if (this.closed) return;
		const { response, after } = await this.handler.handle(this, raw);
		// Responses must not overtake nor be overtaken by pending merged deltas.
		this.coalescer?.flush();
		this.write(response);
		for (const fn of after) fn();
	}

	close(code = 1000, reason = ""): void {
		if (this.closed) return;
		this.closed = true;
		this.coalescer?.dispose();
		this.clearPending();
		try {
			this.transport.close(code, reason);
		} catch {
			// Already closed.
		}
		this.handler.disconnected(this);
	}

	/** The transport closed from the remote side. */
	onTransportClosed(): void {
		if (this.closed) return;
		this.closed = true;
		this.coalescer?.dispose();
		this.clearPending();
		this.handler.disconnected(this);
	}
}

export function badFrameResponse(raw: string): ResponseFrame {
	let id = "";
	try {
		const value = JSON.parse(raw) as { id?: unknown };
		if (typeof value.id === "string") id = value.id;
	} catch {
		// Not JSON.
	}
	return {
		type: "res",
		id,
		ok: false,
		error: new PierProtocolError("BAD_REQUEST", "Invalid request frame").toJSON(),
	};
}
