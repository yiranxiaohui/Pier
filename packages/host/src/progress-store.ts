import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ProgressEntry } from "@pier/protocol";
import { z } from "zod";
import { writePrivateFile } from "./config.ts";

const ProgressFileSchema = z.object({
	version: z.literal(1),
	/** Timestamp of the newest message the latest update covered: the next one starts after it. */
	until: z.number().optional(),
	entries: z.array(
		z.object({
			id: z.string(),
			createdAt: z.string(),
			title: z.string(),
			body: z.string(),
			steps: z.number(),
		}),
	),
});
type ProgressFile = z.infer<typeof ProgressFileSchema>;

/** Most progress updates kept per session; the oldest ones go first. */
export const MAX_PROGRESS_ENTRIES = 500;

/** What `ProgressStore.state` tells about a session's progress updates. */
export interface ProgressSummary {
	count: number;
	latest?: ProgressEntry;
	/** Timestamp of the newest message the latest update covered. */
	until?: number;
}

/**
 * The progress updates of sessions (1.78), one file per session in `~/.pier/progress`. They are
 * Pier's own: the runtimes' session files are not changed.
 */
export class ProgressStore {
	/** What each session's file holds besides the updates themselves, once read. */
	private readonly summaries = new Map<string, ProgressSummary>();

	constructor(
		private readonly dir: string,
		private readonly log: (message: string) => void = () => {},
	) {}

	/** The session's file: its id when that is a safe file name (UUIDs, `ses_…`), else a hash of it. */
	private file(sessionId: string): string {
		const name = /^[A-Za-z0-9_-]{1,128}$/.test(sessionId)
			? sessionId
			: createHash("sha256").update(sessionId).digest("hex");
		return join(this.dir, `${name}.json`);
	}

	private read(sessionId: string): ProgressFile {
		const path = this.file(sessionId);
		if (!existsSync(path)) return { version: 1, entries: [] };
		try {
			const parsed = ProgressFileSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
			if (parsed.success) return parsed.data;
			this.log(`ignoring invalid ${path}: ${parsed.error.message}`);
		} catch (error) {
			this.log(`ignoring unreadable ${path}: ${error instanceof Error ? error.message : error}`);
		}
		return { version: 1, entries: [] };
	}

	private remember(sessionId: string, file: ProgressFile): ProgressSummary {
		const latest = file.entries.at(-1);
		const summary: ProgressSummary = {
			count: file.entries.length,
			...(latest ? { latest } : {}),
			...(file.until !== undefined ? { until: file.until } : {}),
		};
		this.summaries.set(sessionId, summary);
		return summary;
	}

	/** The session's progress updates, oldest first. */
	list(sessionId: string): ProgressEntry[] {
		const file = this.read(sessionId);
		this.remember(sessionId, file);
		return file.entries;
	}

	/** How many updates the session has, the latest one, and where the next one starts. */
	state(sessionId: string): ProgressSummary {
		return this.summaries.get(sessionId) ?? this.remember(sessionId, this.read(sessionId));
	}

	/** Add an update that covers the conversation up to the message at `until` (a timestamp). */
	append(sessionId: string, entry: ProgressEntry, until: number): ProgressSummary {
		const entries = [...this.read(sessionId).entries, entry].slice(-MAX_PROGRESS_ENTRIES);
		const file: ProgressFile = { version: 1, until, entries };
		writePrivateFile(this.file(sessionId), `${JSON.stringify(file)}\n`);
		return this.remember(sessionId, file);
	}

	/** Forget the updates of a deleted session. */
	delete(sessionId: string): void {
		this.summaries.delete(sessionId);
		rmSync(this.file(sessionId), { force: true });
	}
}
