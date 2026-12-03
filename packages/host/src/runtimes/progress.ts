import { withoutThinkingTags } from "@pier/protocol";

/**
 * Progress updates (1.78, `session.progress`): what a model is asked to write them from, and
 * what Pier keeps of its answer. The excerpt comes from the session's own transcript, so every
 * runtime sends the same request; only how it reaches a model differs.
 */

/** What a runtime asks its model for a progress update (`ManagedSession.summarizeProgress`). */
export interface ProgressRequest {
	/** The instructions: a system prompt where the runtime takes one, else put before `prompt`. */
	system: string;
	/** The conversation excerpt and the task, as one user message. */
	prompt: string;
	/** Timestamp of the newest message the excerpt covers: the next update starts after it. */
	until: number;
}

/** Longest excerpt of the conversation in one request. */
const MAX_EXCERPT_CHARS = 16_000;
/** Longest part of a user message or reply. */
const MAX_TEXT_CHARS = 2_000;
/** Longest tool call (its arguments). */
const MAX_CALL_CHARS = 300;
/** Longest tool result; failed ones keep more. */
const MAX_RESULT_CHARS = 500;
const MAX_ERROR_CHARS = 1_000;
/** Longest quote of the request the conversation started with. */
const MAX_TASK_CHARS = 1_000;
/** Cap on the title kept from an answer. */
const MAX_TITLE_CHARS = 80;

export const PROGRESS_SYSTEM_PROMPT = [
	"You write progress updates about a coding agent's work for the user who supervises it. The user may be away from the screen and reads only these updates.",
	"You get the latest stretch of the agent's work (the user's messages, the agent's replies, and its tool calls with shortened results), and the previous progress update if there is one.",
	"",
	"Write the next progress update:",
	"- The first line is a short title that says where the work stands: at most 15 words, or about 24 Chinese characters. No label, Markdown or quotes.",
	"- Then an empty line, and the body in Markdown: short paragraphs or bullet points with what was done, what was found (results, numbers, errors, causes), where things stand now, and what comes next. Name the files, commands, tests and results concretely.",
	"- Report only what the excerpt shows. Do not guess, and do not repeat the previous update; continue from it.",
	"- Keep it short: at most about 150 words, or 300 Chinese characters.",
	"- Write in the language the user writes in.",
	"- Reply with the update only: no preamble, no tool calls, and do not carry on with the agent's task.",
].join("\n");

type Json = Record<string, unknown>;

function clip(text: string, max: number): string {
	const collapsed = text.replace(/\n{3,}/g, "\n\n").trim();
	return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max)}…`;
}

function oneLine(text: string, max: number): string {
	return clip(text.replace(/\s+/g, " "), max);
}

/** Text parts of a message's content; images and other parts as short placeholders. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: Json | undefined) => {
			if (part?.type === "text") return String(part.text ?? "");
			if (part?.type === "image") return "[image]";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function timestampOf(message: Json): number {
	return typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : 0;
}

/** The excerpt lines of one message (pi `AgentMessage` values; other runtimes build the same). */
function messageLines(message: Json): string[] {
	switch (message.role) {
		case "user": {
			const text = contentText(message.content).trim();
			return text ? [`[User] ${clip(text, MAX_TEXT_CHARS)}`] : [];
		}
		case "assistant": {
			const lines: string[] = [];
			for (const part of Array.isArray(message.content) ? (message.content as Json[]) : []) {
				if (part?.type === "text") {
					const text = withoutThinkingTags(String(part.text ?? "")).trim();
					if (text) lines.push(`[Agent] ${clip(text, MAX_TEXT_CHARS)}`);
				} else if (part?.type === "toolCall") {
					const args = JSON.stringify(part.arguments ?? {});
					lines.push(`[Agent calls ${String(part.name ?? "a tool")}] ${oneLine(args, MAX_CALL_CHARS)}`);
				}
			}
			if (message.stopReason === "error" && typeof message.errorMessage === "string" && message.errorMessage) {
				lines.push(`[Agent stopped with an error] ${oneLine(message.errorMessage, MAX_ERROR_CHARS)}`);
			}
			return lines;
		}
		case "toolResult": {
			const failed = message.isError === true;
			const text = contentText(message.content).trim() || "(no output)";
			const label = `${failed ? "Tool error" : "Tool result"} ${String(message.toolName ?? "")}`.trim();
			return [`[${label}] ${clip(text, failed ? MAX_ERROR_CHARS : MAX_RESULT_CHARS)}`];
		}
		case "bashExecution": {
			// A command the user ran themselves (pi's `!command`).
			const output = clip(String(message.output ?? ""), MAX_RESULT_CHARS);
			return [`[User ran] ${oneLine(String(message.command ?? ""), MAX_CALL_CHARS)}${output ? `\n${output}` : ""}`];
		}
		default:
			return [];
	}
}

/**
 * The request for a progress update about the conversation after `since` (the timestamp the
 * previous update covered up to): its newest messages within a budget, the previous update to
 * continue from, and the request the conversation started with. Undefined when the agent did not
 * reply since.
 */
export function progressRequest(
	messages: readonly unknown[],
	since: number | undefined,
	previous?: { title: string; body: string },
): ProgressRequest | undefined {
	const all = messages.filter((m): m is Json => !!m && typeof m === "object");
	const fresh = all.filter((m) => since === undefined || timestampOf(m) > since);
	if (!fresh.some((m) => m.role === "assistant")) return undefined;
	const until = Math.max(...fresh.map(timestampOf));

	const blocks: string[] = [];
	const quoted = new Set<Json>();
	let size = 0;
	let cut = false;
	for (let i = fresh.length - 1; i >= 0; i--) {
		const message = fresh[i];
		const block = message ? messageLines(message).join("\n") : "";
		if (!message || !block) continue;
		if (blocks.length > 0 && size + block.length > MAX_EXCERPT_CHARS) {
			cut = true;
			break;
		}
		blocks.unshift(block);
		quoted.add(message);
		size += block.length;
	}
	if (cut) blocks.unshift("[… earlier steps left out …]");

	const sections: string[] = [];
	// The request the conversation started with, when the excerpt does not quote it.
	const first = all.find((m) => m.role === "user");
	if (first && !quoted.has(first)) {
		const task = contentText(first.content).trim();
		if (task)
			sections.push(`<task>\nThe conversation started with this request:\n${clip(task, MAX_TASK_CHARS)}\n</task>`);
	}
	sections.push(
		previous
			? `<previous_update>\n${previous.title}\n\n${previous.body}\n</previous_update>`
			: "This is the first progress update of the conversation.",
	);
	sections.push(`<activity>\n${blocks.join("\n\n")}\n</activity>`);
	sections.push("Write the progress update for this activity.");
	return { system: PROGRESS_SYSTEM_PROMPT, prompt: sections.join("\n\n"), until };
}

/** The title line of an answer, without a label, Markdown marks, quotes or a closing full stop. */
function cleanTitle(line: string): string {
	const title = line
		.replace(/^#{1,6}\s+/, "")
		.replace(/^\*\*(.+)\*\*$/, "$1")
		.replace(/^(标题|title)\s*[:：]\s*/i, "")
		.replace(/^["'“”‘’「」『』《》`*\s]+|["'“”‘’「」『』《》`*\s。.]+$/gu, "")
		.replace(/\s+/g, " ")
		.trim();
	return Array.from(title).slice(0, MAX_TITLE_CHARS).join("");
}

/** The title and body of a model's answer, or undefined when it has neither. */
export function parseProgress(answer: string | undefined): { title: string; body: string } | undefined {
	let text = withoutThinkingTags(answer ?? "").trim();
	// A reply wrapped in a code fence as a whole.
	const fenced = /^```[\w-]*\n([\s\S]*?)\n```$/.exec(text);
	if (fenced?.[1]) text = fenced[1].trim();
	if (!text) return undefined;
	const lines = text.split("\n");
	const index = lines.findIndex((line) => line.trim());
	const title = cleanTitle(lines[index] ?? "");
	const body = lines
		.slice(index + 1)
		.join("\n")
		.replace(/^\s*(正文|body)\s*[:：]\s*/i, "")
		.trim();
	if (title) return { title, body };
	return body ? { title: cleanTitle(body.split("\n")[0] ?? ""), body } : undefined;
}
