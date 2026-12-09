import { describe, expect, it } from "vitest";
import {
	alignTranscriptCut,
	imageDimensions,
	imageRef,
	MIN_IMAGE_REF_CHARS,
	TranscriptImages,
	transcriptPageStart,
	transcriptTailStart,
} from "../src/transcript-view.ts";

function b64(...parts: Array<string | number[] | Buffer>): string {
	return Buffer.concat(
		parts.map((p) => (typeof p === "string" ? Buffer.from(p, "binary") : Buffer.isBuffer(p) ? p : Buffer.from(p))),
	).toString("base64");
}

function u32be(n: number): Buffer {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(n);
	return b;
}

function u32le(n: number): Buffer {
	const b = Buffer.alloc(4);
	b.writeUInt32LE(n);
	return b;
}

const pad = Buffer.alloc(64);

describe("image dimensions", () => {
	it("reads PNG, GIF, JPEG and WebP headers", () => {
		const png = b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], u32be(13), "IHDR", u32be(640), u32be(480), pad);
		expect(imageDimensions(png)).toEqual({ width: 640, height: 480 });

		expect(imageDimensions(b64("GIF89a", [0x40, 0x01, 0xf0, 0x00], pad))).toEqual({ width: 320, height: 240 });

		// A JPEG with an APP0 segment before its frame header.
		const app0 = [0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0];
		const sof = [0xff, 0xc2, 0x00, 0x11, 8, 0x02, 0xd0, 0x05, 0x00, 3];
		expect(imageDimensions(b64([0xff, 0xd8], app0, sof, pad))).toEqual({ width: 1280, height: 720 });

		const vp8x = b64(
			"RIFF",
			u32le(30),
			"WEBP",
			"VP8X",
			u32le(10),
			[0, 0, 0, 0],
			[0x7f, 0x07, 0x00],
			[0x37, 0x04, 0x00],
			pad,
		);
		expect(imageDimensions(vp8x)).toEqual({ width: 1920, height: 1080 });
		const vp8l = b64("RIFF", u32le(30), "WEBP", "VP8L", u32le(10), [0x2f], u32le(99 | (49 << 14)), pad);
		expect(imageDimensions(vp8l)).toEqual({ width: 100, height: 50 });
	});

	it("gives up on anything else", () => {
		expect(imageDimensions(b64("not an image at all", pad))).toBeUndefined();
		expect(imageDimensions("")).toBeUndefined();
		expect(imageDimensions("%%%")).toBeUndefined();
	});
});

describe("transcript cuts", () => {
	const roles = (list: string) => list.split(" ").map((role) => ({ role }));

	it("never separates tool results from their call", () => {
		const messages = roles("user assistant toolResult toolResult assistant user assistant");
		expect(alignTranscriptCut(messages, 3)).toBe(1);
		expect(alignTranscriptCut(messages, 4)).toBe(4);
		expect(alignTranscriptCut(messages, 0)).toBe(0);
		expect(alignTranscriptCut(messages, 99)).toBe(7);
	});

	it("keeps a transcript not much longer than the tail whole", () => {
		const messages = roles(Array.from({ length: 12 }, (_, i) => (i % 2 ? "assistant" : "user")).join(" "));
		expect(transcriptTailStart(messages, 10)).toBe(0);
		expect(transcriptTailStart(messages, 8)).toBe(4);
		expect(transcriptTailStart(messages, 4)).toBe(8);
	});

	it("reads the rest at once when only a few would be left", () => {
		const messages = roles(Array.from({ length: 40 }, () => "user").join(" "));
		expect(transcriptPageStart(messages, 30, 10)).toBe(20);
		expect(transcriptPageStart(messages, 12, 10)).toBe(0);
		expect(transcriptPageStart(messages, 5, 10)).toBe(0);
	});
});

describe("TranscriptImages", () => {
	const big = Buffer.alloc(MIN_IMAGE_REF_CHARS, 7).toString("base64");

	it("replaces larger images with references and finds them again", () => {
		const images = new TranscriptImages();
		const message = {
			role: "user",
			content: [
				{ type: "text", text: "see" },
				{ type: "image", mimeType: "image/png", data: big },
				{ type: "image", mimeType: "image/png", data: "c21hbGw=" },
			],
		};
		const out = images.value(message);
		expect(out).not.toBe(message);
		expect(out.content[1]).toEqual({
			type: "image",
			mimeType: "image/png",
			data: "",
			ref: imageRef("image/png", big),
			size: Buffer.from(big, "base64").length,
		});
		expect(out.content[2]).toBe(message.content[2]);
		expect(images.value(message)).toBe(out);
		expect(images.get(imageRef("image/png", big))).toEqual({ mimeType: "image/png", data: big });

		// Another session process (nothing remembered) looks it up in the transcript.
		const fresh = new TranscriptImages();
		expect(fresh.get(imageRef("image/png", big))).toBeUndefined();
		expect(fresh.get(imageRef("image/png", big), [message])).toEqual({ mimeType: "image/png", data: big });
	});

	it("converts the events that carry messages and tool results, and leaves others as they are", () => {
		const images = new TranscriptImages();
		const result = { content: [{ type: "image", mimeType: "image/jpeg", data: big }], details: {} };
		const end = { type: "tool_execution_end", toolCallId: "t1", result };
		const converted = images.event(end);
		expect(converted).not.toBe(end);
		expect(JSON.stringify(converted)).not.toContain(big);
		expect(images.event(end)).toBe(converted);
		const delta = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } };
		expect(images.event(delta)).toBe(delta);
		const plain = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } };
		expect(images.event(plain)).toBe(plain);
	});
});
