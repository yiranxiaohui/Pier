import {
	type AnyMessage,
	type AssistantMessage,
	type BashExecutionMessage,
	contentImages,
	contentText,
	type ToolCallPart,
	type ToolResultMessage,
	toolOutputText,
	userText,
} from "@pier/chat-state";
import { type AgentRuntimeId, formatHandoffPrompt, parseHandoffPrompt, splitThinkingTags } from "@pier/protocol";
import { addedContent, type DisplayHunk, editHunks, hunkEdits, parseDisplayDiff, type TextEdit } from "./diff.ts";

/**
 * A conversation handed to another agent in that agent's own session format (`session.handoff`
 * with `mode: "native"`, 1.87). Every runtime already turns its transcript into pi messages for
 * the clients; {@link buildConversation} reads those into turns of user prompts, replies and tool
 * calls, recognizing the tools every agent has (shell, read, write, edit, search, list) so each
 * runtime's writer can use its own tools for them. Other tool calls are written as text where the
 * target has no such tool. Thinking is left out: it cannot be sent to another model.
 */

export interface ImportImage {
	data: string;
	mimeType: string;
}

/** A tool call the target agent can make with a tool of its own, or `other`. */
export type ImportTool =
	| { kind: "shell"; command: string; cwd?: string }
	| { kind: "read"; path: string; offset?: number; limit?: number }
	| { kind: "write"; path: string; content: string }
	| {
			kind: "edit";
			path: string;
			edits: TextEdit[];
			/** The change as hunks; their line numbers are real when `numbered`. */
			hunks: DisplayHunk[];
			numbered: boolean;
	  }
	| { kind: "grep"; pattern: string; path?: string; glob?: string }
	| { kind: "find"; pattern: string; path?: string }
	| { kind: "ls"; path: string }
	| { kind: "other" };

export interface ImportToolResult {
	text: string;
	isError: boolean;
	images: ImportImage[];
	/** The run ended before the tool returned; `text` says so. */
	unfinished?: boolean;
}

export interface ImportToolCall {
	/** The call's id in the source transcript. */
	id: string;
	/** Name and arguments in the source transcript (pi's names and arguments for the common tools). */
	name: string;
	arguments: Record<string, unknown>;
	tool: ImportTool;
	result: ImportToolResult;
	/** The change the call made, as the source showed it (pi's display diff). */
	diff?: string;
}

export type ImportPart = { type: "text"; text: string } | { type: "tool"; call: ImportToolCall };

/** One model response of the source agent and the output of the tools it called. */
export interface ImportReply {
	parts: ImportPart[];
	timestamp: number;
	/** The model that wrote it, when the source transcript says. */
	model?: string;
}

export interface ImportTurn {
	/** What the user sent, with any record or context in front of it. */
	prompt: string;
	images: ImportImage[];
	timestamp: number;
	replies: ImportReply[];
	/** The source messages of this turn, for a record of turns that do not fit. */
	messages: AnyMessage[];
}

export interface ImportSource {
	runtime: AgentRuntimeId;
	/** Display name of the source session's agent. */
	agent: string;
	sessionId: string;
	title?: string;
}

export interface ImportConversation {
	/** Workspace directory of both sessions. */
	cwd: string;
	source: ImportSource;
	turns: ImportTurn[];
	/** User turns of the source session. */
	totalTurns: number;
	/** Turns that did not fit and are described by a record in front of the first turn (see {@link fitConversation}). */
	summarizedTurns: number;
	/** Turns that record left out. */
	omittedTurns: number;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function images(content: unknown): ImportImage[] {
	return contentImages(content)
		.filter((image) => image.data)
		.map((image) => ({ data: image.data, mimeType: image.mimeType }));
}

/** The reply text of an assistant message, without thinking written as tags. */
function replyText(message: AssistantMessage): string[] {
	const texts: string[] = [];
	for (const part of message.content ?? []) {
		if (part?.type !== "text") continue;
		const text = splitThinkingTags(part.text ?? "")
			.filter((segment) => segment.kind === "text")
			.map((segment) => segment.text)
			.join("")
			.trim();
		if (text) texts.push(text);
	}
	return texts;
}

/** The replacements of an edit call's arguments, in any of the agents' argument names. */
function argumentEdits(args: Record<string, unknown>): TextEdit[] {
	const edits: TextEdit[] = [];
	const pair = (value: Record<string, unknown>) => {
		const oldText = value.oldText ?? value.old_string ?? value.oldString;
		const newText = value.newText ?? value.new_string ?? value.newString;
		if (typeof oldText === "string" && typeof newText === "string") edits.push({ oldText, newText });
	};
	if (Array.isArray(args.edits)) {
		for (const edit of args.edits) if (edit && typeof edit === "object") pair(edit as Record<string, unknown>);
	}
	pair(args);
	return edits;
}

function pathOf(args: Record<string, unknown>): string | undefined {
	return str(args.path) ?? str(args.file_path) ?? str(args.filePath);
}

const SHELL_WRAPPER = /^(?:\S*\/)?(?:bash|zsh|sh)(?:\.exe)?\s+-l?c\s+([\s\S]+)$/;
const POWERSHELL_WRAPPER = /^(?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?(?:\s+-NoProfile)?\s+-Command\s+([\s\S]+)$/i;

/** One shell word: a quoted string without its quotes, or undefined when `word` is not one. */
function unquote(word: string): string | undefined {
	if (/^'(?:[^']|'\\'')*'$/.test(word)) return word.slice(1, -1).replace(/'\\''/g, "'");
	if (/^"(?:[^"\\]|\\.)*"$/.test(word)) return word.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
	return /^[^\s'"\\$`;&|<>()]+$/.test(word) ? word : undefined;
}

/**
 * The command a shell wrapper runs: Codex reports commands as `/bin/bash -lc '<command>'`, which
 * another agent would wrap again.
 */
export function unwrapShell(command: string): string {
	const trimmed = command.trim();
	const match = SHELL_WRAPPER.exec(trimmed) ?? POWERSHELL_WRAPPER.exec(trimmed);
	const inner = match?.[1] ? unquote(match[1].trim()) : undefined;
	return inner === undefined ? command : unwrapShell(inner);
}

/**
 * The tool of a call, from its name and arguments in the pi transcript (pi's names, which
 * Claude Code, Codex and Hermes calls are mapped to, and OpenCode's own) and its result's diff.
 */
export function importTool(name: string, args: Record<string, unknown>, diff?: string): ImportTool {
	switch (name) {
		case "bash":
		case "powershell":
		case "shell":
		case "Bash": {
			const argv = Array.isArray(args.command) ? args.command.map(String) : undefined;
			const command =
				argv && argv.length === 3 && /^-l?c$|^-Command$/i.test(argv[1] ?? "")
					? argv[2]
					: argv
						? argv.join(" ")
						: (str(args.command) ?? str(args.cmd));
			const cwd = str(args.cwd) ?? str(args.workdir);
			return command ? { kind: "shell", command: unwrapShell(command), ...(cwd ? { cwd } : {}) } : { kind: "other" };
		}
		case "read":
		case "Read": {
			const path = pathOf(args);
			if (!path) return { kind: "other" };
			const offset = num(args.offset);
			const limit = num(args.limit);
			return {
				kind: "read",
				path,
				...(offset !== undefined ? { offset } : {}),
				...(limit !== undefined ? { limit } : {}),
			};
		}
		case "write":
		case "Write": {
			const path = pathOf(args);
			if (!path) return { kind: "other" };
			const content = typeof args.content === "string" ? args.content : undefined;
			if (content !== undefined) return { kind: "write", path, content };
			const hunks = diff ? parseDisplayDiff(diff) : undefined;
			const added = hunks ? addedContent(hunks) : undefined;
			if (added !== undefined) return { kind: "write", path, content: added };
			return hunks ? { kind: "edit", path, edits: hunkEdits(hunks), hunks, numbered: true } : { kind: "other" };
		}
		case "edit":
		case "Edit":
		case "MultiEdit":
		case "multiedit": {
			const path = pathOf(args);
			if (!path || (Array.isArray(args.paths) && args.paths.length > 1)) return { kind: "other" };
			const hunks = diff ? parseDisplayDiff(diff) : undefined;
			const edits = argumentEdits(args);
			if (edits.length) {
				return hunks
					? { kind: "edit", path, edits, hunks, numbered: true }
					: { kind: "edit", path, edits, hunks: editHunks(edits), numbered: false };
			}
			if (!hunks) return { kind: "other" };
			const added = addedContent(hunks);
			if (added !== undefined) return { kind: "write", path, content: added };
			const fromDiff = hunkEdits(hunks);
			return fromDiff.length ? { kind: "edit", path, edits: fromDiff, hunks, numbered: true } : { kind: "other" };
		}
		case "grep":
		case "Grep": {
			const pattern = str(args.pattern);
			if (!pattern) return { kind: "other" };
			const path = str(args.path);
			const glob = str(args.glob) ?? str(args.include);
			return { kind: "grep", pattern, ...(path ? { path } : {}), ...(glob ? { glob } : {}) };
		}
		case "find":
		case "glob":
		case "Glob": {
			const pattern = str(args.pattern);
			if (!pattern) return { kind: "other" };
			const path = str(args.path);
			return { kind: "find", pattern, ...(path ? { path } : {}) };
		}
		case "ls":
		case "list":
		case "LS":
			return { kind: "ls", path: str(args.path) ?? "." };
		default:
			return { kind: "other" };
	}
}

const UNFINISHED = "（这个工具调用没有完成：运行在它返回结果之前就结束了。）";

function toolCall(part: ToolCallPart, result: ToolResultMessage | undefined): ImportToolCall {
	const args = (part.arguments && typeof part.arguments === "object" ? part.arguments : {}) as Record<string, unknown>;
	const details = result?.details && typeof result.details === "object" ? (result.details as { diff?: unknown }) : {};
	const diff = typeof details.diff === "string" && details.diff ? details.diff : undefined;
	return {
		id: part.id,
		name: part.name,
		arguments: args,
		tool: importTool(part.name, args, diff),
		...(diff ? { diff } : {}),
		result: result
			? { text: toolOutputText(result), isError: result.isError === true, images: images(result.content) }
			: { text: UNFINISHED, isError: true, images: [], unfinished: true },
	};
}

function fence(text: string): string {
	const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
	const marks = "`".repeat(Math.max(3, longest + 1));
	return `${marks}\n${text}\n${marks}`;
}

/** Context the user side of a pi session adds between prompts: terminal commands and extension messages. */
function contextText(message: AnyMessage, firstTurn: boolean): string | undefined {
	switch (message.role) {
		case "bashExecution": {
			const bash = message as BashExecutionMessage;
			const status = bash.cancelled ? "，被取消" : bash.exitCode ? `，退出码 ${bash.exitCode}` : "";
			const output = bash.output.trim();
			return `（用户在终端中执行了 \`${bash.command}\`${status}）${output ? `\n${fence(output)}` : ""}`;
		}
		case "custom": {
			const custom = message as { display?: boolean; customType?: string; content: unknown };
			const text = contentText(custom.content).trim();
			return custom.display && text ? `（扩展消息 ${custom.customType ?? "custom"}）\n${text}` : undefined;
		}
		case "compactionSummary": {
			// The messages before a compaction are in the transcript too, unless it starts with it.
			if (!firstTurn) return undefined;
			const summary = String((message as { summary?: unknown }).summary ?? "").trim();
			return summary ? `（此前的对话已被压缩，摘要如下）\n${summary}` : undefined;
		}
		case "branchSummary": {
			const summary = String((message as { summary?: unknown }).summary ?? "").trim();
			return summary ? `（此前尝试过的另一个分支的摘要）\n${summary}` : undefined;
		}
		default:
			return undefined;
	}
}

/** Read a pi transcript into turns. Messages before the first prompt go in front of it. */
export function buildConversation(input: {
	messages: readonly unknown[];
	source: ImportSource;
	cwd: string;
}): ImportConversation {
	const messages = input.messages.filter(
		(m): m is AnyMessage => !!m && typeof m === "object" && typeof (m as { role?: unknown }).role === "string",
	);
	const results = new Map<string, ToolResultMessage>();
	for (const message of messages) {
		if (message.role === "toolResult")
			results.set((message as ToolResultMessage).toolCallId, message as ToolResultMessage);
	}
	const turns: ImportTurn[] = [];
	let context: string[] = [];
	let contextMessages: AnyMessage[] = [];
	let turn: ImportTurn | undefined;
	for (const message of messages) {
		switch (message.role) {
			case "user": {
				const content = (message as { content: unknown }).content;
				const text = userText(content);
				const parsed = parseHandoffPrompt(text);
				// Context goes after a record the message carries, which must stay at its start.
				const prompt = context.length
					? parsed.handoff
						? formatHandoffPrompt(parsed.handoff, [...context, parsed.text].join("\n\n"))
						: [...context, text].join("\n\n")
					: text;
				turn = {
					prompt,
					images: images(content),
					timestamp: num(message.timestamp) ?? Date.now(),
					replies: [],
					messages: [...contextMessages, message],
				};
				turns.push(turn);
				context = [];
				contextMessages = [];
				break;
			}
			case "assistant": {
				const assistant = message as AssistantMessage;
				const parts: ImportPart[] = replyText(assistant).map((text) => ({ type: "text", text }));
				for (const part of assistant.content ?? []) {
					if (part?.type === "toolCall") parts.push({ type: "tool", call: toolCall(part, results.get(part.id)) });
				}
				if (assistant.stopReason === "error" || assistant.errorMessage) {
					const error = assistant.errorMessage?.trim();
					parts.push({ type: "text", text: `（这一轮的模型请求出错${error ? `：${error.slice(0, 500)}` : ""}）` });
				} else if (assistant.stopReason === "aborted") {
					parts.push({ type: "text", text: "（这一轮被用户中断。）" });
				}
				if (!turn) {
					// A reply before any prompt (the transcript starts in the middle): keep it with its context.
					turn = {
						prompt: context.join("\n\n") || "（会话记录从这里开始。）",
						images: [],
						timestamp: num(message.timestamp) ?? Date.now(),
						replies: [],
						messages: [...contextMessages],
					};
					turns.push(turn);
					context = [];
					contextMessages = [];
				}
				turn.messages.push(message);
				if (parts.length) {
					const model = str(assistant.model);
					turn.replies.push({
						parts,
						timestamp: num(message.timestamp) ?? turn.timestamp,
						...(model ? { model } : {}),
					});
				}
				break;
			}
			case "toolResult":
				turn?.messages.push(message);
				break;
			default: {
				const text = contextText(message, turns.length === 0);
				if (!text) break;
				context.push(text);
				contextMessages.push(message);
			}
		}
	}
	// Context after the last prompt (a terminal command the user ran last) closes the last turn.
	if (context.length && turn) {
		turn.replies.push({ parts: context.map((text) => ({ type: "text", text })), timestamp: Date.now() });
		turn.messages.push(...contextMessages);
	}
	return {
		cwd: input.cwd,
		source: input.source,
		turns,
		totalTurns: messages.filter((m) => m.role === "user").length,
		summarizedTurns: 0,
		omittedTurns: 0,
	};
}

/** Rough token count: about four characters of ASCII per token, and more tokens for other text. */
export function estimateTokens(text: string): number {
	let ascii = 0;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
	return Math.ceil(ascii / 4 + (text.length - ascii) * 0.75);
}

/** What an image costs a model, roughly. */
const IMAGE_TOKENS = 1600;

function callTokens(call: ImportToolCall): number {
	return (
		estimateTokens(call.name) +
		estimateTokens(JSON.stringify(call.arguments)) +
		estimateTokens(call.result.text) +
		call.result.images.length * IMAGE_TOKENS
	);
}

export function turnTokens(turn: ImportTurn): number {
	let tokens = estimateTokens(turn.prompt) + turn.images.length * IMAGE_TOKENS;
	for (const reply of turn.replies) {
		for (const part of reply.parts) tokens += part.type === "text" ? estimateTokens(part.text) : callTokens(part.call);
	}
	return tokens;
}

/** The start and the end of a long text, where tools print what they did and their errors. */
export function clipText(text: string, max: number): string {
	if (text.length <= max) return text;
	const head = Math.floor(max * 0.3);
	const tail = max - head;
	return `${text.slice(0, head)}\n\n…（Pier 交接时省略了中间 ${text.length - max} 个字符）…\n\n${text.slice(-tail)}`;
}

function clipResults(turn: ImportTurn, max: number, dropImages: boolean): void {
	for (const reply of turn.replies) {
		for (const part of reply.parts) {
			if (part.type !== "tool") continue;
			const result = part.call.result;
			result.text = clipText(result.text, max);
			if (dropImages && result.images.length) {
				result.text += `\n\n（结果中的 ${result.images.length} 张图片在交接时省略了）`;
				result.images = [];
			}
		}
	}
}

/** Longest tool output a converted conversation keeps. */
const MAX_RESULT_CHARS = 24_000;
/** Turns at the end whose tool output is shortened last. */
const RECENT_TURNS = 2;

export interface FitOptions {
	/** Tokens the conversation may take in the new agent's context. */
	budget: number;
	/**
	 * A record of turns that do not fit (their source messages), put in front of the first turn
	 * that does. Returns its Markdown and how many of the turns it left out.
	 */
	record: (messages: AnyMessage[]) => { body: string; omittedTurns: number };
}

/**
 * Keep the conversation within `budget`: shorten long tool output, oldest turns first, and when
 * that is not enough, move the oldest turns into a record in front of the first turn that fits.
 * The last turn always stays a turn.
 */
export function fitConversation(conversation: ImportConversation, options: FitOptions): ImportConversation {
	const turns = conversation.turns;
	// Token counts per turn, and their sum, kept up to date as turns are shortened or moved out.
	const costs = new Map<ImportTurn, number>();
	let total = 0;
	const clip = (turn: ImportTurn, max: number, dropImages: boolean) => {
		total -= costs.get(turn) ?? 0;
		clipResults(turn, max, dropImages);
		const cost = turnTokens(turn);
		costs.set(turn, cost);
		total += cost;
	};
	for (const turn of turns) clip(turn, MAX_RESULT_CHARS, false);
	for (const max of [8000, 2000, 600]) {
		for (const turn of turns.slice(0, Math.max(0, turns.length - RECENT_TURNS))) {
			if (total <= options.budget) break;
			clip(turn, max, max <= 2000);
		}
	}
	const earlier: ImportTurn[] = [];
	while (turns.length > 1 && total > options.budget) {
		const turn = turns.shift() as ImportTurn;
		total -= costs.get(turn) ?? 0;
		earlier.push(turn);
	}
	for (const turn of turns) {
		if (total <= options.budget) break;
		clip(turn, 2000, true);
	}
	if (!earlier.length) return conversation;
	const userTurns = earlier.reduce((sum, turn) => sum + turn.messages.filter((m) => m.role === "user").length, 0);
	const record = options.record(earlier.flatMap((turn) => turn.messages));
	const first = turns[0] as ImportTurn;
	const parsed = parseHandoffPrompt(first.prompt);
	const source = conversation.source;
	// A record the first kept turn carries already (an earlier handoff) goes into the new one.
	const body = parsed.handoff ? `${record.body}\n\n---\n\n${parsed.handoff.body}` : record.body;
	first.prompt = formatHandoffPrompt(
		{
			runtime: source.runtime,
			sessionId: source.sessionId,
			...(source.title ? { title: source.title } : {}),
			body,
		},
		parsed.text,
	);
	return { ...conversation, turns, summarizedTurns: userTurns, omittedTurns: record.omittedTurns };
}

/**
 * Give every turn a reply that ends in text: a prompt with no answer and a turn that stopped after
 * a tool call get a short note, so that the next prompt starts a new turn in every agent's format
 * (some APIs refuse a tool call that ends a conversation, or two prompts in a row).
 */
export function closeTurns(conversation: ImportConversation): ImportConversation {
	const agent = conversation.source.agent;
	for (const turn of conversation.turns) {
		const last = turn.replies.at(-1);
		if (!last) {
			turn.replies.push({
				parts: [{ type: "text", text: `（${agent} 没有回复这条消息。）` }],
				timestamp: turn.timestamp,
			});
		} else if (last.parts.at(-1)?.type === "tool") {
			last.parts.push({ type: "text", text: `（${agent} 的运行在这里停止，没有给出最后的回复。）` });
		}
	}
	return conversation;
}

/** Characters of the text a converted conversation sends to the model. */
export function conversationCharacters(conversation: ImportConversation): number {
	let characters = 0;
	for (const turn of conversation.turns) {
		characters += turn.prompt.length;
		for (const reply of turn.replies) {
			for (const part of reply.parts) {
				characters +=
					part.type === "text"
						? part.text.length
						: part.call.name.length + JSON.stringify(part.call.arguments).length + part.call.result.text.length;
			}
		}
	}
	return characters;
}

/**
 * A tool call the target agent has no tool for, as text of the reply: the tool, its arguments and
 * its output.
 */
export function toolCallText(call: ImportToolCall): string {
	const args = JSON.stringify(call.arguments, null, 1) ?? "{}";
	const output = call.result.text.trim();
	const status = call.result.unfinished ? "（没有完成）" : call.result.isError ? "（失败）" : "";
	const lines = [`（调用了工具 \`${call.name}\`${status}）`, `参数：\n${fence(clipText(args, 2000))}`];
	if (output && !call.result.unfinished) lines.push(`结果：\n${fence(output)}`);
	if (call.diff) lines.push(`改动：\n${fence(clipText(call.diff, 4000))}`);
	if (call.result.images.length) lines.push(`（结果中有 ${call.result.images.length} 张图片）`);
	return lines.join("\n");
}

/** Single-quote `value` for a POSIX shell. */
export function shellQuote(value: string): string {
	return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Ids that are unique and fit the pattern every API accepts (`[A-Za-z0-9_-]`, at most 64
 * characters), for the tool calls of a converted conversation.
 */
export class CallIds {
	private readonly ids = new WeakMap<ImportToolCall, string>();
	private readonly used = new Set<string>();

	constructor(private readonly prefix: string) {}

	of(call: ImportToolCall): string {
		const known = this.ids.get(call);
		if (known) return known;
		const base = `${this.prefix}${call.id.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 56);
		let id = base;
		for (let n = 2; this.used.has(id) || id === this.prefix; n++) id = `${base}_${n}`;
		this.ids.set(call, id);
		this.used.add(id);
		return id;
	}
}
