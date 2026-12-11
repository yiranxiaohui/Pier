import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { PierClient } from "@pier/client";
import type { WorkspaceInfo } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PiManagedSession } from "../src/pi/pi-session.ts";
import { createReadImagesExtension, type ImageScaler } from "../src/pi/read-images.ts";
import {
	fauxAssistantMessage,
	fauxToolCall,
	noisePng,
	Recorder,
	startTestHost,
	type TestHost,
	testPiSdk,
} from "./helpers.ts";

const agent = testPiSdk().agent;

function chunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
}

/**
 * A PNG whose header announces `width` × `height` RGBA pixels, with one row of data. Photon's
 * decoder refuses it before reading the data, for the same reason it refuses a real image that
 * large: it would allocate more than 512 MiB.
 */
function hugePng(width: number, height: number): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(Buffer.alloc(width * 4 + 1))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const SMALL_PNG = noisePng(40, 30);

/** A scaler standing in for `Bun.Image` (the tests run on Node): always the same small PNG. */
function fakeScaler(original = { width: 20_000, height: 15_000 }) {
	const calls: { bytes: Uint8Array; maxWidth: number; maxHeight: number }[] = [];
	const scaler: ImageScaler = {
		async scale(bytes, maxWidth, maxHeight) {
			calls.push({ bytes, maxWidth, maxHeight });
			return { png: Buffer.from(SMALL_PNG, "base64"), ...original };
		},
	};
	return { scaler, calls };
}

type ToolResultHandler = (
	event: ToolResultEvent,
	ctx: ExtensionContext,
) => Promise<{ content?: (TextContent | ImageContent)[]; structuredContent?: unknown } | undefined>;

/** The extension's `tool_result` handler. */
function toolResultHandler(scaler: ImageScaler): ToolResultHandler {
	let handler: ToolResultHandler | undefined;
	const pi = {
		on(event: string, fn: ToolResultHandler) {
			if (event === "tool_result") handler = fn;
		},
	};
	createReadImagesExtension(agent, scaler).factory(pi as unknown as ExtensionAPI);
	if (!handler) throw new Error("no tool_result handler");
	return handler;
}

function context(cwd: string, model?: unknown): ExtensionContext {
	return { cwd, model, signal: undefined } as unknown as ExtensionContext;
}

describe("pier-read-images", () => {
	let dir: string;
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "pier-read-images-")));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/** What pi's own `read` answers for `path`. */
	async function piRead(path: string) {
		return agent.createReadTool(dir).execute("call-1", { path });
	}

	function readEvent(input: Record<string, unknown>, content: (TextContent | ImageContent)[]): ToolResultEvent {
		return {
			type: "tool_result",
			toolName: "read",
			toolCallId: "call-1",
			input,
			content,
			details: undefined,
			isError: false,
		} as ToolResultEvent;
	}

	it("attaches an image pi could not decode, scaled outside pi", async () => {
		const file = hugePng(20_000, 15_000);
		writeFileSync(join(dir, "sheet.png"), file);
		const omitted = await piRead("sheet.png");
		expect(omitted.content).toEqual([
			{
				type: "text",
				text: "Read image file [image/png]\n[Image omitted: could not be resized below the inline image size limit.]",
			},
		]);

		const { scaler, calls } = fakeScaler();
		// pi resolves the path its own way (here an `@` prefix), and so does the extension.
		const result = await toolResultHandler(scaler)(readEvent({ path: "@sheet.png" }, omitted.content), context(dir));
		expect(calls).toHaveLength(1);
		expect(Buffer.from(calls[0]?.bytes ?? []).equals(file)).toBe(true);
		expect(calls[0]).toMatchObject({ maxWidth: 2000, maxHeight: 2000 });
		expect(result?.content).toEqual([
			{
				type: "text",
				text: "Read image file [image/png]\n[Image: original 20000x15000, displayed at 40x30. Multiply coordinates by 500.00 to map to original image.]",
			},
			{ type: "image", data: SMALL_PNG, mimeType: "image/png" },
		]);
	});

	it("scales to the model's image size and keeps pi's other notes", async () => {
		writeFileSync(join(dir, "sheet.png"), hugePng(20_000, 15_000));
		const { scaler, calls } = fakeScaler({ width: 40, height: 30 });
		const note = "[Current model does not support images. The image will be omitted from this request.]";
		const event = readEvent({ path: "sheet.png" }, [
			{
				type: "text",
				text: `Read image file [image/png]\n[Image omitted: could not be resized below the inline image size limit.]\n${note}`,
			},
		]);
		event.structuredContent = "Read image file [image/png]";
		const model = { inputLimits: { images: { resize: { maxWidth: 1000, maxHeight: 800 } } } };
		const result = await toolResultHandler(scaler)(event, context(dir, model));
		expect(calls[0]).toMatchObject({ maxWidth: 1000, maxHeight: 800 });
		// Not scaled after all: no dimension note.
		const text = `Read image file [image/png]\n${note}`;
		expect(result?.content?.[0]).toEqual({ type: "text", text });
		expect(result?.structuredContent).toEqual({ type: "image", data: SMALL_PNG, mimeType: "image/png", note: text });
	});

	it("leaves other results alone", async () => {
		writeFileSync(join(dir, "notes.txt"), "hello\n");
		writeFileSync(join(dir, "small.png"), Buffer.from(SMALL_PNG, "base64"));
		const { scaler, calls } = fakeScaler();
		const handle = toolResultHandler(scaler);
		const text = await piRead("notes.txt");
		expect(await handle(readEvent({ path: "notes.txt" }, text.content), context(dir))).toBeUndefined();
		const image = await piRead("small.png");
		expect(image.content.map((block) => block.type)).toEqual(["text", "image"]);
		expect(await handle(readEvent({ path: "small.png" }, image.content), context(dir))).toBeUndefined();
		const omitted = [{ type: "text" as const, text: "Read image file [image/png]\n[Image omitted: could not x.]" }];
		expect(await handle({ ...readEvent({ path: "small.png" }, omitted), isError: true }, context(dir))).toBeUndefined();
		expect(
			await handle({ ...readEvent({ path: "small.png" }, omitted), toolName: "bash" } as ToolResultEvent, context(dir)),
		).toBeUndefined();
		expect(calls).toEqual([]);
	});

	it("keeps pi's answer when the image cannot be decoded or is gone", async () => {
		writeFileSync(join(dir, "sheet.png"), hugePng(20_000, 15_000));
		const omitted = (await piRead("sheet.png")).content;
		const failing: ImageScaler = {
			scale: async () => {
				throw Object.assign(new Error("Image: input exceeds maxPixels limit"), { code: "ERR_IMAGE_TOO_MANY_PIXELS" });
			},
		};
		expect(await toolResultHandler(failing)(readEvent({ path: "sheet.png" }, omitted), context(dir))).toBeUndefined();
		const { scaler, calls } = fakeScaler();
		expect(await toolResultHandler(scaler)(readEvent({ path: "gone.png" }, omitted), context(dir))).toBeUndefined();
		expect(calls).toEqual([]);
	});
});

describe("pier-read-images in a pi session", () => {
	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;
	const { scaler } = fakeScaler();

	beforeEach(async () => {
		t = await startTestHost({ extraResources: { extensions: [createReadImagesExtension(agent, scaler)] } });
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir })).workspace;
	});
	afterEach(() => t.close());

	it("gives the model the image", async () => {
		writeFileSync(join(t.workspaceDir, "sheet.png"), hugePng(20_000, 15_000));
		t.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "sheet.png" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Seen."),
		]);
		const { session } = await client.request("session.create", { workspaceId: workspace.id });
		const rec = new Recorder();
		await client.subscribe(session.id, rec.handler, { workspaceId: workspace.id });
		await rec.waitForType("session.snapshot");
		await client.request("session.prompt", { sessionId: session.id, text: "look at the sheet" });
		await rec.waitForType("agent_settled");

		const managed = t.host.pool.get(session.id);
		if (!(managed instanceof PiManagedSession)) throw new Error("Expected a pi session");
		const result = managed.session.messages.find((message) => message.role === "toolResult");
		expect(result?.role === "toolResult" && result.content).toEqual([
			{ type: "text", text: expect.stringContaining("[Image: original 20000x15000, displayed at 40x30.") },
			{ type: "image", data: SMALL_PNG, mimeType: "image/png" },
		]);
	});
});
