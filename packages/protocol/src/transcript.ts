import type { ImageRef, TranscriptUsage } from "./domain.ts";

interface UsageFields {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: { total?: number };
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Token usage of transcript messages (pi `AgentMessage` values), continuing from `before`, the
 * usage of the messages in front of them (1.85): prompt tokens count cache reads and writes, and
 * the context size is that of the last reply with usage since the latest compaction. pi keeps the
 * latest turns after a compaction summary; their usage still measured the conversation it
 * replaced, so replies from before the compaction do not count for the context size.
 */
export function transcriptUsage(messages: readonly unknown[], before?: TranscriptUsage): TranscriptUsage {
	let input = before?.input ?? 0;
	let output = before?.output ?? 0;
	let cacheRead = before?.cacheRead ?? 0;
	let cacheWrite = before?.cacheWrite ?? 0;
	let cost = before?.cost ?? 0;
	let lastContext = before?.lastContext ?? 0;
	let compactedAt = before?.compactedAt;
	for (const message of messages) {
		if (!message || typeof message !== "object") continue;
		const { role, timestamp, usage } = message as { role?: unknown; timestamp?: unknown; usage?: unknown };
		if (role === "compactionSummary") {
			compactedAt = Math.max(compactedAt ?? 0, num(timestamp));
			lastContext = 0;
			continue;
		}
		if (role !== "assistant" || !usage || typeof usage !== "object") continue;
		const u = usage as UsageFields;
		const read = num(u.cacheRead);
		const write = num(u.cacheWrite);
		input += num(u.input) + read + write;
		cacheRead += read;
		cacheWrite += write;
		output += num(u.output);
		cost += num(u.cost?.total);
		const stale = compactedAt !== undefined && typeof timestamp === "number" && timestamp <= compactedAt;
		if (num(u.totalTokens) && !stale) lastContext = num(u.totalTokens);
	}
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		cost,
		lastContext,
		...(compactedAt !== undefined ? { compactedAt } : {}),
	};
}

/** Whether a message content part is an image sent as a reference (`ImageRef`, 1.85). */
export function isImageRef(part: unknown): part is ImageRef {
	if (!part || typeof part !== "object") return false;
	const p = part as { type?: unknown; ref?: unknown };
	return p.type === "image" && typeof p.ref === "string" && p.ref.length > 0;
}
