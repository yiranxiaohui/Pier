import type { PierClient } from "@pier/client";
import { isImageRef, type SessionImage } from "@pier/protocol";
import type { ImagePart } from "./messages.ts";

/** Base64 of loaded images a client keeps before it drops the least recently used. */
const MAX_CACHED_CHARS = 96 * 1024 * 1024;

/** Images loaded at a time per computer, so they do not hold up the rest of a slow connection. */
const MAX_PARALLEL = 3;

/** `session.image` may take a while for a large image over a slow relay. */
const IMAGE_TIMEOUT_MS = 120_000;

/**
 * Loads the images that transcript messages carry as references (1.85) from one computer's host,
 * a few at a time, and keeps the recent ones. A reference names the same image wherever it
 * appears, so images are kept by reference alone.
 */
export class ImageLoader {
	private readonly cache = new Map<string, Promise<SessionImage>>();
	private readonly sizes = new Map<string, number>();
	private total = 0;
	private active = 0;
	private readonly waiting: Array<() => void> = [];

	constructor(private readonly client: PierClient) {}

	/** The image with `ref` in session `sessionId`. */
	load(sessionId: string, ref: string): Promise<SessionImage> {
		const cached = this.cache.get(ref);
		if (cached) {
			// Most recently used last.
			this.cache.delete(ref);
			this.cache.set(ref, cached);
			return cached;
		}
		const promise = this.limited(() =>
			this.client.request("session.image", { sessionId, ref }, { timeoutMs: IMAGE_TIMEOUT_MS }),
		);
		this.cache.set(ref, promise);
		promise.then(
			(image) => {
				if (this.cache.get(ref) !== promise) return;
				this.sizes.set(ref, image.data.length);
				this.total += image.data.length;
				this.evict(ref);
			},
			() => {
				if (this.cache.get(ref) === promise) this.cache.delete(ref);
			},
		);
		return promise;
	}

	/** Drop the least recently used loaded images (other than `keep`) while the cache is too large. */
	private evict(keep: string): void {
		for (const ref of this.cache.keys()) {
			if (this.total <= MAX_CACHED_CHARS) return;
			if (ref === keep || !this.sizes.has(ref)) continue;
			this.total -= this.sizes.get(ref) ?? 0;
			this.sizes.delete(ref);
			this.cache.delete(ref);
		}
	}

	private async limited<T>(run: () => Promise<T>): Promise<T> {
		if (this.active >= MAX_PARALLEL) await new Promise<void>((resolve) => this.waiting.push(resolve));
		this.active++;
		try {
			return await run();
		} finally {
			this.active--;
			this.waiting.shift()?.();
		}
	}
}

const loaders = new WeakMap<PierClient, ImageLoader>();

/** The image loader of a computer's client. */
export function imageLoader(client: PierClient): ImageLoader {
	let loader = loaders.get(client);
	if (!loader) {
		loader = new ImageLoader(client);
		loaders.set(client, loader);
	}
	return loader;
}

/** An image part with its data: as it is when inline, else loaded from the host (1.85). */
export async function resolveImage(
	part: ImagePart,
	load: (ref: string) => Promise<SessionImage>,
): Promise<{ data: string; mimeType: string }> {
	if (!isImageRef(part)) return { data: part.data, mimeType: part.mimeType };
	const image = await load(part.ref);
	return { data: image.data, mimeType: image.mimeType || part.mimeType };
}
