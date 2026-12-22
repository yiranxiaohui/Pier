/** Running tool cards replace their preview on each update. Keep that work independent of
 * the length of a build log, including when the same updates enter the replay log. */
const PREVIEW_CHARS = 8 * 1024;
const PREVIEW_INTERVAL_MS = 100;

interface Output {
	chunks: string[];
	timer?: ReturnType<typeof setTimeout>;
}

/** Only join the end of the stream. Don't retain a growing, flattened string per preview. */
function preview(chunks: string[]): string {
	let remaining = PREVIEW_CHARS;
	for (let i = chunks.length - 1; i >= 0; i--) {
		const chunk = chunks[i] ?? "";
		if (chunk.length > remaining) {
			const tail = chunk.slice(chunk.length - remaining) + chunks.slice(i + 1).join("");
			// Avoid starting halfway through a surrogate pair, even at a chunk boundary.
			return `…\n${tail.replace(/^[\uDC00-\uDFFF]/, "")}`;
		}
		remaining -= chunk.length;
	}
	return chunks.join("");
}

/** Codex streams deltas but may omit aggregatedOutput on completion. Keep the original
 * chunks for that case. Each concurrent command has its own preview and lifetime. */
export class CommandOutput {
	private readonly outputs = new Map<string, Output>();

	constructor(private readonly update: (id: string, text: string) => void) {}

	append(id: string, delta: string): void {
		if (!delta) return;
		const output = this.outputs.get(id);
		if (!output) {
			const chunks = [delta];
			this.outputs.set(id, { chunks });
			this.update(id, preview(chunks));
			return;
		}
		output.chunks.push(delta);
		if (output.timer) return;
		output.timer = setTimeout(() => {
			output.timer = undefined;
			this.update(id, preview(output.chunks));
		}, PREVIEW_INTERVAL_MS);
		output.timer.unref?.();
	}

	finish(id: string, aggregated: unknown): string | undefined {
		const output = this.outputs.get(id);
		if (!output) return;
		clearTimeout(output.timer);
		this.outputs.delete(id);
		return typeof aggregated === "string" ? aggregated : output.chunks.join("");
	}

	clear(): void {
		for (const output of this.outputs.values()) clearTimeout(output.timer);
		this.outputs.clear();
	}
}
