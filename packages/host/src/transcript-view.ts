import { createHash } from "node:crypto";
import type { ImageRef, SessionImage, WireEvent } from "@pier/protocol";

/**
 * Images with less base64 than this stay inline in the messages clients get: a reference would
 * cost a round trip to save little (icons, small diagrams).
 */
export const MIN_IMAGE_REF_CHARS = 8 * 1024;

/** Images a session keeps by reference before it forgets the oldest (it can look them up again). */
const MAX_REMEMBERED_IMAGES = 4096;

/** Base64 read to find an image's dimensions; JPEG puts them after its metadata. */
const HEADER_CHARS = 128 * 1024;

/** The reference of an image: the same image (type and data) always has the same one. */
export function imageRef(mimeType: string, data: string): string {
	return createHash("sha256").update(mimeType).update("\n").update(data).digest("base64url").slice(0, 32);
}

/** Bytes of the file whose base64 is `data`. */
export function base64Size(data: string): number {
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/** Pixel dimensions of a PNG, GIF, WebP or JPEG image from the start of its base64, if found there. */
export function imageDimensions(data: string): { width: number; height: number } | undefined {
	try {
		return readDimensions(Buffer.from(data.slice(0, HEADER_CHARS), "base64"));
	} catch {
		return undefined;
	}
}

function readDimensions(b: Buffer): { width: number; height: number } | undefined {
	const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined);
	if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString("ascii", 12, 16) === "IHDR") {
		return ok(b.readUInt32BE(16), b.readUInt32BE(20));
	}
	if (b.length >= 10 && b.toString("ascii", 0, 4) === "GIF8") return ok(b.readUInt16LE(6), b.readUInt16LE(8));
	if (b.length >= 30 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
		const chunk = b.toString("ascii", 12, 16);
		if (chunk === "VP8X") return ok(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
		if (chunk === "VP8 ") return ok(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
		if (chunk === "VP8L" && b[20] === 0x2f) {
			const bits = b.readUInt32LE(21);
			return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
		}
		return undefined;
	}
	if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
		let i = 2;
		while (i + 9 < b.length) {
			if (b[i] !== 0xff) return undefined;
			const marker = b.readUInt8(i + 1);
			if (marker === 0xff) {
				i++;
				continue;
			}
			// Start of frame (baseline, progressive, ...); C4, C8 and CC are other segments.
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
				return ok(b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
			}
			if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
				i += 2;
				continue;
			}
			i += 2 + b.readUInt16BE(i + 2);
		}
	}
	return undefined;
}

function hasContent(value: unknown): value is { content: unknown[] } {
	return !!value && typeof value === "object" && Array.isArray((value as { content?: unknown }).content);
}

function inlineImage(part: unknown): { mimeType: string; data: string } | undefined {
	if (!part || typeof part !== "object") return undefined;
	const p = part as { type?: unknown; data?: unknown; mimeType?: unknown };
	if (p.type !== "image" || typeof p.data !== "string" || p.data.length < MIN_IMAGE_REF_CHARS) return undefined;
	return { mimeType: typeof p.mimeType === "string" ? p.mimeType : "image/png", data: p.data };
}

/**
 * The images of one session's transcript for clients that take them by reference (1.85,
 * `host.hello` with `imageRefs`): messages and events go out with larger images replaced by an
 * {@link ImageRef}, and `session.image` returns the data. Images are remembered by reference
 * as they go out; a reference that was forgotten (or never sent by this host process, e.g. to a
 * client that cached the transcript) is looked up in the transcript again.
 */
export class TranscriptImages {
	private readonly images = new Map<string, SessionImage>();
	/** Values (messages, tool results, events) already converted, by the object that went in. */
	private readonly converted = new WeakMap<object, unknown>();

	private remember(ref: string, image: SessionImage): void {
		this.images.delete(ref);
		this.images.set(ref, image);
		if (this.images.size <= MAX_REMEMBERED_IMAGES) return;
		const oldest = this.images.keys().next().value;
		if (oldest !== undefined) this.images.delete(oldest);
	}

	private part(part: unknown): unknown {
		const image = inlineImage(part);
		if (!image) return part;
		const ref = imageRef(image.mimeType, image.data);
		this.remember(ref, image);
		const out: ImageRef = {
			...(part as object),
			type: "image",
			mimeType: image.mimeType,
			data: "",
			ref,
			size: base64Size(image.data),
			...imageDimensions(image.data),
		};
		return out;
	}

	/**
	 * A message or tool result (anything with `content` parts) with its larger images as
	 * references; the same value when it has none.
	 */
	value<T>(value: T): T {
		if (!hasContent(value)) return value;
		const done = this.converted.get(value);
		if (done !== undefined) return done as T;
		let changed = false;
		const content = value.content.map((part) => {
			const next = this.part(part);
			if (next !== part) changed = true;
			return next;
		});
		const result = changed ? ({ ...value, content } as T) : value;
		this.converted.set(value, result);
		return result;
	}

	/** {@link value} for a list; the same array when nothing changed. */
	values(values: readonly unknown[]): unknown[] {
		let changed = false;
		const out = values.map((v) => {
			const next = this.value(v);
			if (next !== v) changed = true;
			return next;
		});
		return changed ? out : (values as unknown[]);
	}

	/** An event as a client taking image references gets it; the same event when it carries no images. */
	event(event: WireEvent): WireEvent {
		const done = this.converted.get(event);
		if (done !== undefined) return done as WireEvent;
		let result: WireEvent = event;
		switch (event.type) {
			case "message_start":
			case "message_end": {
				const message = this.value(event.message);
				if (message !== event.message) result = { ...event, message };
				break;
			}
			case "turn_end": {
				const message = this.value(event.message);
				const toolResults = Array.isArray(event.toolResults) ? this.values(event.toolResults) : event.toolResults;
				if (message !== event.message || toolResults !== event.toolResults) result = { ...event, message, toolResults };
				break;
			}
			case "agent_end": {
				const messages = Array.isArray(event.messages) ? this.values(event.messages) : event.messages;
				if (messages !== event.messages) result = { ...event, messages };
				break;
			}
			case "tool_execution_update": {
				const partialResult = this.value(event.partialResult);
				if (partialResult !== event.partialResult) result = { ...event, partialResult };
				break;
			}
			case "tool_execution_end": {
				const value = this.value(event.result);
				if (value !== event.result) result = { ...event, result: value };
				break;
			}
		}
		this.converted.set(event, result);
		return result;
	}

	/** The image with `ref`: remembered, or else found in `sources` (messages and other values with content). */
	get(ref: string, sources: readonly unknown[] = []): SessionImage | undefined {
		const known = this.images.get(ref);
		if (known) return known;
		for (const source of sources) {
			if (!hasContent(source)) continue;
			for (const part of source.content) {
				const image = inlineImage(part);
				if (!image || imageRef(image.mimeType, image.data) !== ref) continue;
				this.remember(ref, image);
				return image;
			}
		}
		return undefined;
	}
}

function role(message: unknown): unknown {
	return message && typeof message === "object" ? (message as { role?: unknown }).role : undefined;
}

/**
 * Move a cut in a transcript back to where it separates no tool result from the assistant
 * message whose call it answers.
 */
export function alignTranscriptCut(messages: readonly unknown[], index: number): number {
	let i = Math.max(0, Math.min(index, messages.length));
	while (i > 0 && i < messages.length && role(messages[i]) === "toolResult") i--;
	return i;
}

/**
 * Where a snapshot that needs the last `tail` messages starts (1.85): 0 when the transcript is not
 * much longer than that, so the client does not have to page for a few more.
 */
export function transcriptTailStart(messages: readonly unknown[], tail: number): number {
	if (messages.length <= tail + Math.ceil(tail / 4)) return 0;
	return alignTranscriptCut(messages, messages.length - tail);
}

/** Where a page of about `limit` messages ending before `before` starts (`session.messages`, 1.85). */
export function transcriptPageStart(messages: readonly unknown[], before: number, limit: number): number {
	const target = before - limit;
	if (target <= Math.ceil(limit / 4)) return 0;
	return alignTranscriptCut(messages, target);
}
