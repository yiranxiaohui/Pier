/**
 * Built-in `pier-read-images` extension: images pi's `read` tool leaves out because Photon cannot
 * decode them.
 *
 * pi decodes an image with Photon (Rust's `image` crate compiled to WebAssembly) before scaling it
 * down, and that decoder refuses to allocate more than 512 MiB. A JPEG over about 179 megapixels
 * (an RGBA PNG over about 134) therefore never decodes, however small the file, and pi answers
 * "[Image omitted: could not be resized below the inline image size limit.]": the model sees no
 * image and tends to lower the JPEG quality, which does not help. The Pier executable runs on Bun,
 * whose `Bun.Image` (libjpeg-turbo, libspng, libwebp) decodes such images, scaling JPEGs while it
 * decodes them. This extension scales the file down to the model's image size with it and hands
 * the result to pi's own resize, so the model gets the image as pi sends any other one, with a
 * dimension note giving the original size.
 */
import { readFile } from "node:fs/promises";
import type { ExtensionFactory, InlineExtension, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import type { PiAgentModule } from "./sdk.ts";

/** pi's maximum image width and height when the model sets none (`DEFAULT_OPTIONS` of pi's resize). */
const DEFAULT_MAX_DIMENSION = 2000;

/** An image file scaled down outside pi. */
export interface ScaledImage {
	/** The image as a PNG, within the requested size. */
	png: Uint8Array;
	/** Size of the source image, after its EXIF orientation. */
	width: number;
	height: number;
}

export interface ImageScaler {
	/** `bytes` scaled to fit within `maxWidth` × `maxHeight`, never enlarged. Rejects images it cannot decode. */
	scale(bytes: Uint8Array, maxWidth: number, maxHeight: number): Promise<ScaledImage>;
}

/** The parts of `Bun.Image` the scaler uses. */
interface BunImage {
	metadata(): Promise<{ width: number; height: number }>;
	resize(width: number, height: number, options: { fit: "inside"; withoutEnlargement: boolean }): BunImage;
	png(): BunImage;
	bytes(): Promise<Uint8Array>;
}
type BunImageConstructor = new (input: Uint8Array) => BunImage;

/** `Bun.Image` as an {@link ImageScaler}; none on Node, which has no image codecs. */
export function bunImageScaler(): ImageScaler | undefined {
	const Image = (globalThis as { Bun?: { Image?: BunImageConstructor } }).Bun?.Image;
	if (!Image) return undefined;
	return {
		async scale(bytes, maxWidth, maxHeight) {
			// Both apply the EXIF orientation first, as pi does.
			const { width, height } = await new Image(bytes).metadata();
			const resized = new Image(bytes).resize(maxWidth, maxHeight, { fit: "inside", withoutEnlargement: true });
			return { png: await resized.png().bytes(), width, height };
		},
	};
}

type ReadImageApi = Pick<PiAgentModule, "createReadTool" | "resizeImage" | "formatDimensionNote">;

/**
 * When `content` is the answer of a `read` that could not attach an image, the notes pi put after
 * its "[Image omitted: could not …]" line (such as the one for models without image input).
 */
function omittedImageNotes(content: ToolResultEventResult["content"]): string[] | undefined {
	const [block, ...others] = content ?? [];
	if (others.length > 0 || block?.type !== "text") return undefined;
	const [header, omitted, ...notes] = block.text.split("\n");
	if (!header?.startsWith("Read image file [") || !omitted?.startsWith("[Image omitted: could not ")) return undefined;
	return notes;
}

/**
 * The file pi's `read` tool read for `input`. pi resolves paths its own way (an `@` prefix, `~`,
 * Unicode spaces, macOS screenshot names), so its read tool resolves this one again, with file
 * operations that stop it at the first file access.
 */
async function readPath(
	agent: ReadImageApi,
	cwd: string,
	input: Record<string, unknown>,
	signal: AbortSignal | undefined,
): Promise<string | undefined> {
	let path: string | undefined;
	const stop = async (absolutePath: string): Promise<never> => {
		path ??= absolutePath;
		throw new Error("path resolved");
	};
	const tool = agent.createReadTool(cwd, { operations: { access: stop, readFile: stop } });
	await tool.execute("pier-read-images", input as Parameters<typeof tool.execute>[1], signal).catch(() => undefined);
	return path;
}

export function createReadImagesExtension(
	agent: ReadImageApi,
	scaler: ImageScaler,
): Exclude<InlineExtension, ExtensionFactory> {
	const factory: ExtensionFactory = (pi) => {
		pi.on("tool_result", async (event, ctx) => {
			if (event.toolName !== "read" || event.isError) return undefined;
			const notes = omittedImageNotes(event.content);
			if (!notes) return undefined;
			try {
				const path = await readPath(agent, ctx.cwd, event.input, ctx.signal);
				if (!path) return undefined;
				const limits = ctx.model?.inputLimits?.images?.resize;
				const scaled = await scaler.scale(
					await readFile(path),
					limits?.maxWidth ?? DEFAULT_MAX_DIMENSION,
					limits?.maxHeight ?? DEFAULT_MAX_DIMENSION,
				);
				if (ctx.signal?.aborted) return undefined;
				// pi encodes it under the model's byte limit, as it does every image it reads.
				const resized = await agent.resizeImage(scaled.png, "image/png", limits);
				if (!resized) return undefined;
				const note = agent.formatDimensionNote({
					...resized,
					originalWidth: scaled.width,
					originalHeight: scaled.height,
					wasResized: resized.width !== scaled.width || resized.height !== scaled.height,
				});
				const text = [`Read image file [${resized.mimeType}]`, ...(note ? [note] : []), ...notes].join("\n");
				const image = { type: "image" as const, data: resized.data, mimeType: resized.mimeType };
				return {
					content: [{ type: "text" as const, text }, image],
					// What pi's read returns to scripts (codemode) for an image.
					...(event.structuredContent === undefined ? {} : { structuredContent: { ...image, note: text } }),
				};
			} catch {
				// Not an image this runtime decodes either (or the file went away): pi's answer stands.
				return undefined;
			}
		});
	};
	return { name: "pier-read-images", factory };
}
