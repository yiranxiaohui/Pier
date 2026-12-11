/**
 * Agent handoff (`session.handoff`, 1.81): another agent continues a session's work in a new
 * session. The host puts a record of the source session in front of the new session's first
 * message, wrapped in a `<pier-handoff>` block:
 *
 *     <pier-handoff from="claude-code" session="…" title="…">
 *     …the record, in Markdown…
 *     </pier-handoff>
 *
 *     继续完成上一个会话中未完成的工作。
 *
 * The block is part of the message the agent stores, so the context stays with the session
 * across restarts and in the agent's own CLI. Clients show it folded and what the user wrote
 * as the message.
 *
 * With a native handoff (1.87) the new session already holds the source's conversation in its own
 * format, and the block (`mode="native"`) is a short note about the handoff and the workspace. The
 * same block also stands in front of the first converted message when earlier turns of a long
 * conversation did not fit, with a record of those turns.
 */

import type { AgentRuntimeId } from "./domain.ts";

export const HANDOFF_TAG = "pier-handoff";

/** The record of a source session in a first message (see the module comment). */
export interface HandoffBlock {
	/** Runtime of the session the record comes from. */
	runtime: AgentRuntimeId;
	sessionId?: string;
	/** Name or first message of the source session. */
	title?: string;
	/** `native` (1.87): the session holds the source's conversation; the block is a note about it. */
	mode?: "native";
	/** The record, in Markdown. */
	body: string;
}

const OPEN = /^\s*<pier-handoff((?:\s+[a-z][a-z-]*="[^"]*")*)\s*>\n/;
const CLOSE = "\n</pier-handoff>";
/** The start of a block that may be cut off by a length limit (session summaries). */
const CUT_OPEN = /^\s*<pier-handoff[\s>]/;

function escapeAttribute(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/\s+/g, " ")
		.trim();
}

function unescapeAttribute(value: string): string {
	return value
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/** A body cannot end the block early or start another one. */
function escapeBody(body: string): string {
	return body.replace(/<(\/?)pier-handoff/g, "&lt;$1pier-handoff");
}

/** The text of a first message: `block` in front of what the user wrote. */
export function formatHandoffPrompt(block: HandoffBlock, text: string): string {
	const attributes = [
		`from="${escapeAttribute(block.runtime)}"`,
		...(block.sessionId ? [`session="${escapeAttribute(block.sessionId)}"`] : []),
		...(block.title ? [`title="${escapeAttribute(block.title)}"`] : []),
		...(block.mode ? [`mode="${escapeAttribute(block.mode)}"`] : []),
	];
	const head = `<${HANDOFF_TAG} ${attributes.join(" ")}>\n${escapeBody(block.body.trim())}${CLOSE}`;
	const rest = text.trim();
	return rest ? `${head}\n\n${rest}` : head;
}

/**
 * Split a message into the handoff record at its start, if any, and what the user wrote.
 * Text without a complete block is returned unchanged.
 */
export function parseHandoffPrompt(text: string): { handoff?: HandoffBlock; text: string } {
	const open = OPEN.exec(text);
	if (!open) return { text };
	const start = open[0].length;
	const end = text.indexOf(CLOSE, start - 1);
	if (end === -1) return { text };
	const after = text.slice(end + CLOSE.length);
	if (after && !/^\s/.test(after)) return { text };
	const attributes = new Map<string, string>();
	for (const match of (open[1] ?? "").matchAll(/([a-z][a-z-]*)="([^"]*)"/g)) {
		attributes.set(match[1] as string, unescapeAttribute(match[2] as string));
	}
	const sessionId = attributes.get("session");
	const title = attributes.get("title");
	return {
		handoff: {
			runtime: attributes.get("from") || "pi",
			...(sessionId ? { sessionId } : {}),
			...(title ? { title } : {}),
			...(attributes.get("mode") === "native" ? { mode: "native" as const } : {}),
			body: end >= start ? text.slice(start, end) : "",
		},
		text: after.trim(),
	};
}

/**
 * What to show of a message that may start with a handoff record, such as a session's
 * `firstMessage`: the user's text after the block, or "" when the text was cut off inside it.
 */
export function handoffDisplayText(text: string): string {
	const parsed = parseHandoffPrompt(text);
	if (parsed.handoff) return parsed.text;
	return CUT_OPEN.test(text) ? "" : text;
}
