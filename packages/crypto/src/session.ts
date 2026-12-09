/**
 * An established secure channel that may move between network paths.
 *
 * A connection starts on one path (a LAN WebSocket, or a WebSocket through a Pier Relay).
 * When both sides support it, the device can open a peer-to-peer path (a WebRTC data
 * channel) and move the connection onto it without a new handshake: the same Noise
 * transport keeps sealing frames, so the session key, the nonce counters and the protocol
 * connection on top (subscriptions, pending requests) are all unchanged.
 *
 * Frames may arrive on several paths during the move, so the receiver delivers them in
 * nonce order, holding back frames that arrive early. A sealed `fin` control frame on the
 * old path tells the other side that nothing more will be sent there, so it can close it.
 *
 * A missing frame is not lost while a path that can still bring it is open: every path is
 * ordered, so a path can bring it only while everything it carried so far had a lower nonce.
 * A large frame sent just before the move can take long on a slow relay while the new path
 * already delivers later frames; the receiver waits for it (up to
 * {@link SecureSessionOptions.stallTimeoutMs}). Once no open path can bring it, for example
 * after the old path closed (see {@link SecureSession.pathClosed}), it is lost.
 *
 * Control frames travel inside the encryption, as plaintext that starts with
 * {@link CONTROL_PREFIX} (Pier protocol frames are JSON objects, which never do). They are
 * only sent to a side that announced the `ctl` capability in the handshake.
 *
 * Large Pier frames (session snapshots, file contents) can be compressed with raw DEFLATE
 * before they are encrypted: their plaintext is {@link COMPRESSED_MARKER} followed by the
 * compressed text. They are only sent to a side that announced {@link CAP_DEFLATE}, and only
 * when the sender has a {@link FrameCompression} itself (the platform supplies it).
 */
import { utf8Decode, utf8Encode } from "./bytes.ts";
import { ChannelError, type ChannelFrame, parseChannelFrame, type SecureTransport } from "./channel.ts";

/** First character of a control frame's plaintext. */
export const CONTROL_PREFIX = "\u0000";
/** Handshake capability: the side understands control frames. */
export const CAP_CONTROL = "ctl";
/** Handshake capability: the side accepts compressed frames (raw DEFLATE). */
export const CAP_DEFLATE = "deflate";
/** First byte of a compressed frame's plaintext (JSON text and control frames never start with it). */
export const COMPRESSED_MARKER = 0x01;
/** Frames shorter than this (in UTF-16 code units) are sent as they are. */
export const MIN_COMPRESSED_FRAME = 1024;
/** Largest frame a compressed frame may expand to; larger frames are sent uncompressed. */
export const MAX_INFLATED_FRAME = 64 * 1024 * 1024;

/** Raw DEFLATE (RFC 1951) for frames, supplied by the platform (e.g. `node:zlib`). */
export interface FrameCompression {
	deflate(data: Uint8Array): Uint8Array;
	/** Must throw when the output would be larger than `maxBytes`. */
	inflate(data: Uint8Array, maxBytes: number): Uint8Array;
}

export type ControlMessage = { c: string } & Record<string, unknown>;

/** One network path a session can send on (a socket or a data channel). */
export interface SessionPath {
	send(frame: string): void;
	close(code?: number, reason?: string): void;
	/** Bytes queued but not yet sent, when the path can report it. */
	readonly bufferedAmount?: number;
}

export interface SecureSessionHandlers {
	/** A decrypted Pier frame, in order. */
	message(text: string): void;
	/** A decrypted control frame, in order, with the path it arrived on. */
	control(message: ControlMessage, path: SessionPath | undefined): void;
	/** The channel is broken (bad frame, lost frame); close the connection. */
	fail(error: ChannelError): void;
}

export interface SecureSessionOptions {
	/** Frames held back while waiting for an earlier nonce (default 4096). */
	maxPending?: number;
	/** How long a missing frame may be waited for once no open path can still bring it (default 15 s). */
	gapTimeoutMs?: number;
	/**
	 * How long a missing frame may be waited for while a path that can still bring it is open
	 * (default 2 minutes), restarted whenever frames are delivered. Dead paths close long
	 * before that (keepalive pings); this only bounds a path that stays open but stalls.
	 */
	stallTimeoutMs?: number;
	/** Decompresses frames the other side compressed, and compresses outgoing ones when `compressOutgoing`. */
	compression?: FrameCompression;
	/** The other side announced {@link CAP_DEFLATE}: compress large outgoing frames. */
	compressOutgoing?: boolean;
}

const DEFAULT_GAP_TIMEOUT_MS = 15_000;
const DEFAULT_STALL_TIMEOUT_MS = 120_000;

export class SecureSession {
	private active: SessionPath;
	/** The path the session started on; frames received without a path came on it. */
	private readonly initial: SessionPath;
	private readonly pending = new Map<number, { frame: ChannelFrame & { t: "enc" }; path: SessionPath | undefined }>();
	/** Open paths the other side sends on, with the highest nonce received on each (-1: none yet). */
	private readonly lastNonce = new Map<SessionPath, number>();
	private readonly closedPaths = new WeakSet<SessionPath>();
	private gapTimer: ReturnType<typeof setTimeout> | undefined;
	/** Whether the running gap timer waits for an open path that can still bring the missing frame. */
	private gapTimerWaitsForPath = false;
	private failed = false;

	constructor(
		readonly transport: SecureTransport,
		path: SessionPath,
		private readonly handlers: SecureSessionHandlers,
		private readonly options: SecureSessionOptions = {},
	) {
		this.active = path;
		this.initial = path;
		this.lastNonce.set(path, -1);
	}

	/** The path frames are sent on. */
	get path(): SessionPath {
		return this.active;
	}

	get bufferedAmount(): number {
		return this.active.bufferedAmount ?? 0;
	}

	/** Seal and send a Pier frame on the active path. */
	send(text: string): void {
		this.active.send(this.seal(text));
	}

	/** Seal a Pier frame, compressed when the other side accepts it and it is worth it. */
	private seal(text: string): string {
		const codec = this.options.compression;
		if (!codec || !this.options.compressOutgoing || text.length < MIN_COMPRESSED_FRAME) {
			return this.transport.seal(text);
		}
		const bytes = utf8Encode(text);
		if (bytes.length > MAX_INFLATED_FRAME) return this.transport.sealBytes(bytes);
		let packed: Uint8Array;
		try {
			packed = codec.deflate(bytes);
		} catch {
			return this.transport.sealBytes(bytes);
		}
		// Incompressible data (images, encrypted blobs) is not worth the other side's work.
		if (packed.length + 1 > bytes.length * 0.9) return this.transport.sealBytes(bytes);
		const plaintext = new Uint8Array(packed.length + 1);
		plaintext[0] = COMPRESSED_MARKER;
		plaintext.set(packed, 1);
		return this.transport.sealBytes(plaintext);
	}

	/** Seal and send a control frame on the active path (or `path`). */
	sendControl(message: ControlMessage, path: SessionPath = this.active): void {
		path.send(this.transport.seal(CONTROL_PREFIX + JSON.stringify(message)));
	}

	/**
	 * Send on `next` from now on. A `fin` control frame goes out on the old path first, so
	 * the other side knows it can close it once it got there. Returns the old path.
	 */
	switchPath(next: SessionPath): SessionPath {
		const old = this.active;
		if (old === next) return old;
		try {
			this.sendControl({ c: "fin" }, old);
		} catch {
			// The old path is already gone; frames are ordered by nonce anyway.
		}
		this.active = next;
		return old;
	}

	/**
	 * Feed a raw frame that arrived on `path` (default: the path the session started on).
	 * Delivers it (and any held-back frames) in nonce order.
	 */
	receive(raw: string, path?: SessionPath): void {
		if (this.failed) return;
		const frame = parseChannelFrame(raw);
		if (frame?.t !== "enc") {
			this.fail(
				frame?.t === "error"
					? new ChannelError(frame.code, frame.message)
					: new ChannelError("BAD_HANDSHAKE", frame ? `Unexpected ${frame.t} frame` : "Invalid channel frame"),
			);
			return;
		}
		const problem = this.misplaced(frame.n);
		if (problem) {
			this.fail(new ChannelError("BAD_HANDSHAKE", problem));
			return;
		}
		const via = path ?? this.initial;
		if (!this.closedPaths.has(via)) this.lastNonce.set(via, Math.max(this.lastNonce.get(via) ?? -1, frame.n));
		if (frame.n > this.transport.receiveNonce) {
			this.pending.set(frame.n, { frame, path });
			this.watchGap(false);
			return;
		}
		this.deliver(frame, path);
		for (;;) {
			if (this.failed) return;
			const next = this.pending.get(this.transport.receiveNonce);
			if (!next) break;
			this.pending.delete(next.frame.n);
			this.deliver(next.frame, next.path);
		}
		if (this.failed) return;
		this.watchGap(true);
	}

	/**
	 * A path the other side sent on closed (not the one this side sends on; that ends the
	 * connection). Frames still missing can no longer arrive on it.
	 */
	pathClosed(path: SessionPath): void {
		if (this.failed) return;
		this.closedPaths.add(path);
		this.lastNonce.delete(path);
		this.watchGap(false);
	}

	/** Why a frame with nonce `n` cannot be accepted (or held back), if it cannot. */
	private misplaced(n: number): string | undefined {
		const expected = this.transport.receiveNonce;
		if (n < expected) return "Replayed frame";
		if (n === expected) return undefined;
		if (this.pending.has(n)) return "Duplicate frame";
		if (this.pending.size >= (this.options.maxPending ?? 4096)) return "Too many frames out of order";
		return undefined;
	}

	/** Whether an open path can still bring the next frame: it carried only lower nonces so far. */
	private missingCanArrive(): boolean {
		const expected = this.transport.receiveNonce;
		for (const last of this.lastNonce.values()) if (last < expected) return true;
		return false;
	}

	/**
	 * Time the wait for a missing frame: long while an open path can still bring it, short once
	 * none can. `progress` (frames were delivered) restarts the wait.
	 */
	private watchGap(progress: boolean): void {
		if (!this.pending.size) {
			if (this.gapTimer) clearTimeout(this.gapTimer);
			this.gapTimer = undefined;
			return;
		}
		const waitsForPath = this.missingCanArrive();
		if (this.gapTimer && !progress && waitsForPath === this.gapTimerWaitsForPath) return;
		if (this.gapTimer) clearTimeout(this.gapTimer);
		this.gapTimerWaitsForPath = waitsForPath;
		this.gapTimer = setTimeout(
			() => {
				this.gapTimer = undefined;
				if (!this.pending.size) return;
				this.fail(
					new ChannelError(
						"BAD_HANDSHAKE",
						waitsForPath
							? "A frame sent before switching paths did not arrive in time"
							: "A frame was lost while switching paths",
					),
				);
			},
			waitsForPath
				? (this.options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS)
				: (this.options.gapTimeoutMs ?? DEFAULT_GAP_TIMEOUT_MS),
		);
		(this.gapTimer as { unref?: () => void }).unref?.();
	}

	private deliver(frame: ChannelFrame, path: SessionPath | undefined): void {
		let text: string;
		try {
			text = this.plaintext(this.transport.openFrameBytes(frame));
		} catch (error) {
			this.fail(error instanceof ChannelError ? error : new ChannelError("BAD_HANDSHAKE", "Invalid encrypted frame"));
			return;
		}
		if (text.startsWith(CONTROL_PREFIX)) {
			let message: unknown;
			try {
				message = JSON.parse(text.slice(CONTROL_PREFIX.length));
			} catch {
				return;
			}
			if (message && typeof message === "object" && typeof (message as { c?: unknown }).c === "string") {
				this.handlers.control(message as ControlMessage, path);
			}
			return;
		}
		this.handlers.message(text);
	}

	/** The text of a decrypted frame, decompressing it when it is compressed. */
	private plaintext(bytes: Uint8Array): string {
		if (bytes[0] !== COMPRESSED_MARKER) return utf8Decode(bytes);
		const codec = this.options.compression;
		if (!codec) throw new ChannelError("BAD_HANDSHAKE", "Compressed frames were not negotiated");
		try {
			return utf8Decode(codec.inflate(bytes.subarray(1), MAX_INFLATED_FRAME));
		} catch {
			throw new ChannelError("BAD_HANDSHAKE", "Invalid compressed frame");
		}
	}

	private fail(error: ChannelError): void {
		if (this.failed) return;
		this.failed = true;
		this.dispose();
		this.handlers.fail(error);
	}

	/** Stop timers (the connection is closing). */
	dispose(): void {
		if (this.gapTimer) clearTimeout(this.gapTimer);
		this.gapTimer = undefined;
		this.pending.clear();
		this.lastNonce.clear();
	}
}
