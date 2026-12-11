import {
	type AnyMessage,
	type AssistantMessage,
	agentRuntimeLabel,
	type BashExecutionMessage,
	contentImages,
	contentText,
	isSubagentTool,
	summarizeToolCall,
	type ToolCallPart,
	type ToolResultMessage,
	toolOutputText,
	userText,
} from "@pier/chat-state";
import {
	type GitCommitInfo,
	type GitStatus,
	type HandoffBlock,
	parseHandoffPrompt,
	splitThinkingTags,
} from "@pier/protocol";

/**
 * The record `session.handoff` (1.81) gives another agent: what the source session's user asked,
 * what its agent said and did, how the session ended, and the state of the workspace. It is
 * built from the transcript every runtime already converts to pi messages, without asking a
 * model, so it works when the source agent is out of quota.
 */

/** Longest record, in characters (about 8–30k tokens, depending on the language). */
export const HANDOFF_MAX_CHARS = 32_000;

export interface HandoffInput {
	/** Display name of the source session's agent, e.g. `Claude Code`. */
	agent: string;
	sessionId: string;
	title?: string;
	/** The source session's transcript (pi `AgentMessage` values, as in a snapshot). */
	messages: readonly unknown[];
	/** The session's error, as in a snapshot. */
	errorMessage?: string;
	workspacePath: string;
	git?: GitStatus;
	/** Latest commits of the workspace's repository, newest first. */
	commits?: GitCommitInfo[];
	maxChars?: number;
	/**
	 * `earlier`: a record of the first turns of a conversation that a native handoff (1.87) could
	 * not keep as messages, put in front of the first turn it kept. It describes only those turns:
	 * no workspace state and no end of the session, which the conversation after it shows.
	 */
	scope?: "earlier";
}

export interface HandoffRecord {
	body: string;
	turns: number;
	shortenedTurns: number;
	omittedTurns: number;
}

type ActionKind = "command" | "write" | "edit" | "look" | "agent" | "web" | "other";

interface Action {
	kind: ActionKind;
	/** One line: the command, the path, the tool and its main argument. */
	text: string;
	paths: string[];
	failed: boolean;
	/** No result: the run ended before the tool finished. */
	unfinished: boolean;
	/** What to show of the output in a full turn (a failure, a subagent's report). */
	output?: string;
}

type Entry = { kind: "reply"; text: string } | { kind: "action"; action: Action } | { kind: "note"; text: string };

interface Turn {
	/** 1-based; 0 for what came before the first user message (e.g. a compaction summary). */
	number: number;
	user?: string;
	images: number;
	/** The record of an earlier handoff this turn's message carried. */
	earlier?: HandoffBlock;
	entries: Entry[];
}

const FULL_USER_CHARS = 6000;
const FULL_LAST_REPLY_CHARS = 4000;
const FULL_REPLY_CHARS = 800;
const FULL_TURN_CHARS = 12_000;
const LAST_TURN_CHARS = 16_000;
const FULL_OUTPUT_CHARS = 600;
const AGENT_REPORT_CHARS = 1200;
const EARLIER_RECORD_CHARS = 8000;
const BRIEF_USER_CHARS = 500;
const BRIEF_REPLY_CHARS = 400;
const BRIEF_EARLIER_CHARS = 1500;
const STATUS_FILES = 40;
/** Turns at the end kept whole before older ones are left out. */
const RECENT_FULL_TURNS = 3;
const SESSION_FILES = 60;

function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The start and the end of a long text, which hold its purpose and its conclusion. */
function clipMiddle(text: string, max: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= max) return trimmed;
	const head = Math.floor(max * 0.4);
	const tail = max - head;
	return `${trimmed.slice(0, head).trimEnd()}\n\n…（中间省略 ${trimmed.length - max} 字）…\n\n${trimmed.slice(-tail).trimStart()}`;
}

/** The end of a long output, where commands print their errors. */
function clipStart(text: string, max: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= max) return trimmed;
	return `…${trimmed.slice(-max).trimStart()}`;
}

/** A Markdown code fence longer than any run of backticks in `text`. */
function fence(text: string): string {
	const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
	const marks = "`".repeat(Math.max(3, longest + 1));
	return `${marks}\n${text}\n${marks}`;
}

/** Inline code that survives backticks in `text`. */
function code(text: string): string {
	const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
	const marks = "`".repeat(longest + 1);
	return longest ? `${marks} ${text} ${marks}` : `${marks}${text}${marks}`;
}

function indent(text: string, prefix = "  "): string {
	return text
		.split("\n")
		.map((line) => (line ? prefix + line : line))
		.join("\n");
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function relativePath(path: string, root: string): string {
	const normalizedRoot = root.replace(/[\\/]+$/, "");
	for (const separator of ["/", "\\"]) {
		const prefix = normalizedRoot + separator;
		if (path.startsWith(prefix)) return path.slice(prefix.length);
	}
	return path;
}

/** The reply text of an assistant message, without thinking written as tags. */
function replyText(message: AssistantMessage): string {
	const texts: string[] = [];
	for (const part of message.content ?? []) {
		if (part?.type !== "text") continue;
		for (const segment of splitThinkingTags(part.text ?? "")) {
			if (segment.kind === "text" && segment.text.trim()) texts.push(segment.text.trim());
		}
	}
	return texts.join("\n\n");
}

function actionOf(call: ToolCallPart, result: ToolResultMessage | undefined, workspace: string): Action {
	const args = (call.arguments && typeof call.arguments === "object" ? call.arguments : {}) as Record<string, unknown>;
	const failed = result?.isError === true;
	const base = { failed, unfinished: !result };
	const output = result ? toolOutputText(result) : "";
	const path = (value: unknown) => (typeof value === "string" && value ? relativePath(value, workspace) : undefined);
	switch (call.name) {
		case "bash":
		case "powershell": {
			const command = str(args.command) ?? "";
			return {
				...base,
				kind: "command",
				text: oneLine(command, 300),
				paths: [],
				...(failed && output.trim() ? { output: clipStart(output, FULL_OUTPUT_CHARS) } : {}),
			};
		}
		case "write":
		case "edit": {
			const paths = [
				path(args.path) ?? path(args.file_path),
				...(Array.isArray(args.paths) ? args.paths.map(path) : []),
			]
				.filter((p): p is string => !!p)
				.filter((p, i, all) => all.indexOf(p) === i);
			return {
				...base,
				kind: call.name === "write" ? "write" : "edit",
				text: paths.join("、") || call.name,
				paths,
				...(failed && output.trim() ? { output: clipStart(output, FULL_OUTPUT_CHARS) } : {}),
			};
		}
		case "read":
		case "ls":
		case "grep":
		case "find": {
			const summary = summarizeToolCall(call.name, args);
			const target = call.name === "read" || call.name === "ls" ? (path(summary) ?? summary) : summary;
			return { ...base, kind: "look", text: oneLine(target, 160), paths: [] };
		}
		case "web_search":
		case "web_fetch":
		case "WebSearch":
		case "WebFetch":
			return { ...base, kind: "web", text: oneLine(summarizeToolCall(call.name, args), 200), paths: [] };
		default: {
			if (isSubagentTool(call.name)) {
				const task = str(args.description) ?? str(args.task) ?? str(args.prompt) ?? summarizeToolCall(call.name, args);
				return {
					...base,
					kind: "agent",
					text: oneLine(task, 200),
					paths: [],
					...(output.trim() ? { output: clipStart(output, AGENT_REPORT_CHARS) } : {}),
				};
			}
			const summary = summarizeToolCall(call.name, args);
			return {
				...base,
				kind: "other",
				text: summary ? `${call.name}：${oneLine(summary, 200)}` : call.name,
				paths: [],
				...(failed && output.trim() ? { output: clipStart(output, FULL_OUTPUT_CHARS) } : {}),
			};
		}
	}
}

/** Group the transcript into turns, one per user message. */
function turnsOf(messages: readonly AnyMessage[], workspace: string): Turn[] {
	const results = new Map<string, ToolResultMessage>();
	for (const message of messages) {
		if (message?.role === "toolResult") {
			const result = message as ToolResultMessage;
			results.set(result.toolCallId, result);
		}
	}
	const turns: Turn[] = [];
	let turn: Turn = { number: 0, images: 0, entries: [] };
	const finish = () => {
		if (turn.number > 0 || turn.entries.length) turns.push(turn);
	};
	for (const message of messages) {
		if (!message || typeof message !== "object") continue;
		switch (message.role) {
			case "user": {
				finish();
				const content = (message as { content: unknown }).content;
				const parsed = parseHandoffPrompt(userText(content));
				turn = {
					number: turns.filter((t) => t.number > 0).length + 1,
					user: parsed.text,
					images: contentImages(content).length,
					...(parsed.handoff ? { earlier: parsed.handoff } : {}),
					entries: [],
				};
				break;
			}
			case "assistant": {
				const assistant = message as AssistantMessage;
				const text = replyText(assistant);
				if (text) turn.entries.push({ kind: "reply", text });
				for (const part of assistant.content ?? []) {
					if (part?.type !== "toolCall") continue;
					turn.entries.push({ kind: "action", action: actionOf(part, results.get(part.id), workspace) });
				}
				if (assistant.stopReason === "error" || assistant.errorMessage) {
					turn.entries.push({
						kind: "note",
						text: `模型请求出错${assistant.errorMessage ? `：${oneLine(assistant.errorMessage, 400)}` : ""}`,
					});
				} else if (assistant.stopReason === "aborted") {
					turn.entries.push({ kind: "note", text: "这一轮被用户中断" });
				}
				break;
			}
			case "bashExecution": {
				const bash = message as BashExecutionMessage;
				const failed = (bash.exitCode ?? 0) !== 0 || bash.cancelled;
				turn.entries.push({
					kind: "action",
					action: {
						kind: "command",
						text: `${oneLine(bash.command, 300)}（用户在终端中执行${bash.exitCode ? `，退出码 ${bash.exitCode}` : ""}）`,
						paths: [],
						failed,
						unfinished: false,
						...(bash.output.trim() ? { output: clipStart(bash.output, FULL_OUTPUT_CHARS) } : {}),
					},
				});
				break;
			}
			case "custom": {
				const custom = message as { display?: boolean; customType?: string; content: unknown };
				const text = contentText(custom.content).trim();
				if (custom.display && text) {
					turn.entries.push({
						kind: "note",
						text: `扩展消息（${custom.customType ?? "custom"}）：${oneLine(text, 500)}`,
					});
				}
				break;
			}
			case "compactionSummary": {
				const summary = String((message as { summary?: unknown }).summary ?? "").trim();
				if (summary) turn.entries.push({ kind: "note", text: `此前的对话已被压缩，摘要如下：\n\n${summary}` });
				break;
			}
			case "branchSummary": {
				const summary = String((message as { summary?: unknown }).summary ?? "").trim();
				if (summary) turn.entries.push({ kind: "note", text: `分支摘要：\n\n${summary}` });
				break;
			}
		}
	}
	finish();
	return turns;
}

const LOOK_LABEL = "查看";

function actionLine(action: Action, full: boolean): string {
	const status = action.unfinished ? "（未完成）" : action.failed ? "（失败）" : "";
	let line: string;
	switch (action.kind) {
		case "command":
			line = `运行命令 ${code(action.text)}${status}`;
			break;
		case "write":
			line = `写入 ${action.paths.map(code).join("、") || action.text}${status}`;
			break;
		case "edit":
			line = `修改 ${action.paths.map(code).join("、") || action.text}${status}`;
			break;
		case "look":
			line = `${LOOK_LABEL} ${code(action.text)}${status}`;
			break;
		case "agent":
			line = `派出子 Agent：${action.text}${status}`;
			break;
		case "web":
			line = `搜索网页：${action.text}${status}`;
			break;
		default:
			line = `调用工具 ${action.text}${status}`;
	}
	const output = full && action.output ? `\n${indent(fence(action.output))}` : "";
	return `- ${line}${output}`;
}

/** A turn's entries in order; consecutive lookups (read, ls, grep, find) share one line. */
function renderEntries(entries: Entry[], agent: string): string[] {
	const lines: string[] = [];
	const replies = entries.filter((e) => e.kind === "reply");
	const lastReply = replies.at(-1);
	let looks: string[] = [];
	const flushLooks = () => {
		if (!looks.length) return;
		const shown = looks.slice(0, 8).map(code).join("、");
		lines.push(`- ${LOOK_LABEL} ${shown}${looks.length > 8 ? ` 等 ${looks.length} 处` : ""}`);
		looks = [];
	};
	for (const entry of entries) {
		if (entry.kind === "action" && entry.action.kind === "look" && !entry.action.failed) {
			looks.push(entry.action.text);
			continue;
		}
		flushLooks();
		if (entry.kind === "reply") {
			const max = entry === lastReply ? FULL_LAST_REPLY_CHARS : FULL_REPLY_CHARS;
			lines.push(`**${agent}**：${clipMiddle(entry.text, max)}`);
		} else if (entry.kind === "action") lines.push(actionLine(entry.action, true));
		else lines.push(quote(entry.text));
	}
	flushLooks();
	return lines;
}

/** Keep the first and the last lines of a turn within `max` characters. */
function fitLines(lines: string[], max: number): string[] {
	const total = lines.reduce((sum, line) => sum + line.length + 2, 0);
	if (total <= max) return lines;
	const head: string[] = [];
	let used = 0;
	for (const line of lines.slice(0, 2)) {
		if (used + line.length > max / 4) break;
		head.push(line);
		used += line.length + 2;
	}
	const tail: string[] = [];
	for (let i = lines.length - 1; i >= head.length; i--) {
		const line = lines[i] as string;
		if (used + line.length + 2 > max) break;
		tail.unshift(line);
		used += line.length + 2;
	}
	const skipped = lines.length - head.length - tail.length;
	return skipped > 0 ? [...head, `（省略了这一轮中间的 ${skipped} 条记录）`, ...tail] : [...head, ...tail];
}

function quote(text: string): string {
	return text
		.split("\n")
		.map((line) => (line ? `> ${line}` : ">"))
		.join("\n");
}

/**
 * The conversation part of an earlier record, its headings below this record's: its workspace
 * state is out of date.
 */
function earlierRecord(block: HandoffBlock, max: number): string {
	const agent = agentRuntimeLabel(block.runtime);
	const from = block.title ? `${agent} 的会话「${oneLine(block.title, 80)}」` : `${agent} 的会话`;
	const start = block.body.indexOf("## 会话记录");
	const history = (start >= 0 ? block.body.slice(start) : block.body).replace(/^(#{2,4}) /gm, "$1## ");
	return quote(`这条消息带有更早一次交接的记录（来自 ${from}）：\n\n${clipMiddle(history, max)}`);
}

/** Paragraphs apart, but the items of one list together. */
function joinBlocks(lines: string[]): string {
	let out = "";
	for (const [index, line] of lines.entries()) {
		if (index > 0) out += line.startsWith("- ") && lines[index - 1]?.startsWith("- ") ? "\n" : "\n\n";
		out += line;
	}
	return out;
}

function renderFull(turn: Turn, agent: string, last: boolean): string {
	const parts: string[] = [turn.number ? `### 第 ${turn.number} 轮` : "### 开始之前"];
	if (turn.earlier) parts.push(earlierRecord(turn.earlier, EARLIER_RECORD_CHARS));
	if (turn.number) {
		const images = turn.images ? `\n\n（附带 ${turn.images} 张图片，交接记录中没有包含）` : "";
		parts.push(`**用户**：${clipMiddle(turn.user || "（空消息）", FULL_USER_CHARS)}${images}`);
	}
	const body = fitLines(renderEntries(turn.entries, agent), last ? LAST_TURN_CHARS : FULL_TURN_CHARS);
	if (!body.length && turn.number) body.push(`（${agent} 在这一轮没有回复）`);
	return [...parts, joinBlocks(body)].filter(Boolean).join("\n\n");
}

function countLabel(count: number, unit: string, label: string): string | undefined {
	return count ? `${label} ${count} ${unit}` : undefined;
}

function renderBrief(turn: Turn, agent: string): string {
	const parts: string[] = [turn.number ? `### 第 ${turn.number} 轮（摘要）` : "### 开始之前（摘要）"];
	if (turn.earlier) parts.push(earlierRecord(turn.earlier, BRIEF_EARLIER_CHARS));
	if (turn.number) parts.push(`**用户**：${clipMiddle(turn.user || "（空消息）", BRIEF_USER_CHARS)}`);
	const notes = turn.entries.filter((e) => e.kind === "note").map((e) => oneLine(e.text, BRIEF_REPLY_CHARS));
	for (const note of notes) parts.push(quote(note));
	const lastReply = turn.entries.filter((e) => e.kind === "reply").at(-1);
	if (lastReply) parts.push(`**${agent}**：${clipMiddle(lastReply.text, BRIEF_REPLY_CHARS)}`);
	const actions = turn.entries.flatMap((e) => (e.kind === "action" ? [e.action] : []));
	if (actions.length) {
		const commands = actions.filter((a) => a.kind === "command");
		const failed = commands.filter((a) => a.failed).length;
		const changed = [...new Set(actions.flatMap((a) => (a.kind === "write" || a.kind === "edit" ? a.paths : [])))];
		const summary = [
			commands.length ? `运行 ${commands.length} 条命令${failed ? `（${failed} 条失败）` : ""}` : undefined,
			changed.length
				? `改动 ${changed.slice(0, 6).map(code).join("、")}${changed.length > 6 ? ` 等 ${changed.length} 个文件` : ""}`
				: undefined,
			countLabel(actions.filter((a) => a.kind === "look").length, "处", "查看"),
			countLabel(actions.filter((a) => a.kind === "agent").length, "个子 Agent", "派出"),
			countLabel(actions.filter((a) => a.kind === "other" || a.kind === "web").length, "次其他工具", "调用"),
		].filter(Boolean);
		parts.push(`操作：${summary.join("，")}`);
	}
	return parts.join("\n\n");
}

function workspaceSection(input: Pick<HandoffInput, "workspacePath" | "git" | "commits">): string {
	const lines = [`- 目录：${code(input.workspacePath)}`];
	const git = input.git;
	if (git?.repository) {
		const branch = git.branch
			? `分支 ${code(git.branch)}`
			: `HEAD 处于分离状态${git.head ? `（${git.head.slice(0, 12)}）` : ""}`;
		const tracking = git.upstream
			? `，跟踪 ${code(git.upstream)}${git.ahead ? `，领先 ${git.ahead} 个提交` : ""}${git.behind ? `，落后 ${git.behind} 个提交` : ""}`
			: "";
		lines.push(`- Git：${branch}${tracking}`);
		if (git.operation) lines.push(`- 进行中的 Git 操作：${git.operation}（尚未完成）`);
		const files = git.files ?? [];
		if (files.length) {
			lines.push(`- 未提交的更改（${files.length}${git.truncated ? "+" : ""} 个）：`);
			for (const file of files.slice(0, STATUS_FILES)) {
				const status = `${file.index}${file.worktree}`.replace(/ /g, "·");
				const path = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
				lines.push(`  - ${code(`${status} ${path}`)}${file.conflict ? "（冲突）" : ""}`);
			}
			if (files.length > STATUS_FILES) lines.push(`  - …以及另外 ${files.length - STATUS_FILES} 个`);
		} else lines.push("- 没有未提交的更改");
		if (input.commits?.length) {
			lines.push("- 最近的提交：");
			for (const commit of input.commits) lines.push(`  - ${code(commit.shortHash)} ${oneLine(commit.subject, 120)}`);
		}
	} else if (git?.gitMissing) lines.push("- 这台电脑上没有 Git");
	else if (git) lines.push("- 不在 Git 仓库中");
	return `## 工作区现状（交接时）\n\n${lines.join("\n")}`;
}

function changedFilesSection(turns: Turn[]): string | undefined {
	const files: string[] = [];
	for (const turn of turns) {
		for (const entry of turn.entries) {
			if (entry.kind !== "action" || entry.action.failed) continue;
			if (entry.action.kind !== "write" && entry.action.kind !== "edit") continue;
			for (const path of entry.action.paths) if (!files.includes(path)) files.push(path);
		}
	}
	if (!files.length) return undefined;
	const shown = files.slice(-SESSION_FILES);
	const more = files.length > shown.length ? `\n- …以及更早的 ${files.length - shown.length} 个` : "";
	return `## 这个会话改动过的文件\n\n${shown.map((f) => `- ${code(f)}`).join("\n")}${more}`;
}

function endSection(turns: Turn[], errorMessage: string | undefined, agent: string): string {
	const lines: string[] = [];
	const last = turns.at(-1);
	const entries = last?.entries ?? [];
	const lastEntry = entries.at(-1);
	if (errorMessage) lines.push(`- 会话报告的错误：${oneLine(errorMessage, 500)}`);
	if (lastEntry?.kind === "note") lines.push(`- 最后一轮的结尾：${oneLine(lastEntry.text, 500)}`);
	const unfinished = entries.flatMap((e) => (e.kind === "action" && e.action.unfinished ? [e.action] : []));
	for (const action of unfinished.slice(-3)) {
		lines.push(`- 没有完成的操作：${actionLine({ ...action, unfinished: false }, false).slice(2)}`);
	}
	if (!last) lines.push("- 会话中还没有对话");
	else if (!entries.some((e) => e.kind === "reply" || e.kind === "action"))
		lines.push(`- ${agent} 还没有回应最后一条用户消息`);
	else if (!lines.length) lines.push(`- 最后一轮正常结束；以 ${agent} 最后的回复为准判断还有什么没做完`);
	return `## 会话结束时的状态\n\n${lines.join("\n")}`;
}

/** Build the record of a source session for the agent that continues it. */
export function buildHandoffRecord(input: HandoffInput): HandoffRecord {
	const max = input.maxChars ?? HANDOFF_MAX_CHARS;
	const agent = input.agent;
	const turns = turnsOf(input.messages as AnyMessage[], input.workspacePath);
	const userTurns = turns.filter((t) => t.number > 0).length;

	const earlier = input.scope === "earlier";
	const intro = earlier
		? `这是 ${agent} 在这个工作区中的会话较早的部分。为了控制上下文的长度，Pier 没有把这些轮次转换成消息，而是整理成了下面的记录：「${agent}」的回复和操作都是对方做的，工具输出可能被截断。之后的对话保留为消息。`
		: `你将接手 ${agent} 在这个工作区中的工作并继续完成。以下是 Pier 根据那个会话整理的交接记录：「${agent}」的回复和操作都是对方做的，不是你做的；工具输出可能被截断。文件和 Git 的实际状态以磁盘为准：继续之前先核实相关文件，不要重复已经完成的步骤。`;
	const source = (shortened: boolean) =>
		[
			"## 来源",
			"",
			`- Agent：${agent}`,
			`- 会话：${input.title ? `「${oneLine(input.title, 120)}」` : "未命名"}（${code(input.sessionId)}）`,
			earlier
				? `- 这里是会话最初的 ${userTurns} 轮对话${shortened ? "；为控制篇幅，其中较早的轮次只保留了摘要或已省略" : ""}`
				: `- 共 ${userTurns} 轮对话${shortened ? "；为控制篇幅，较早的轮次只保留了摘要或已省略" : ""}`,
		].join("\n");
	const workspace = earlier ? "" : workspaceSection(input);
	const changed = changedFilesSection(turns);
	const end = earlier ? "" : endSection(turns, input.errorMessage, agent);
	const fixed = [intro, source(true), workspace, changed ?? "", end];
	const fixedLength = fixed.reduce((sum, s) => sum + s.length + 2, 0) + 40;
	const budget = Math.max(4000, max - fixedLength);

	// 0: full, 1: brief, 2: left out.
	const levels = turns.map(() => 0);
	const cache = new Map<string, string>();
	const render = (index: number): string => {
		const level = levels[index] as number;
		const key = `${index}:${level}`;
		let text = cache.get(key);
		if (text === undefined) {
			const turn = turns[index] as Turn;
			text =
				level === 0 ? renderFull(turn, agent, index === turns.length - 1) : level === 1 ? renderBrief(turn, agent) : "";
			cache.set(key, text);
		}
		return text;
	};
	const sections = (): string[] => {
		const out: string[] = [];
		let omitted: number[] = [];
		const flush = () => {
			if (!omitted.length) return;
			const first = omitted[0] as number;
			const lastOmitted = omitted.at(-1) as number;
			out.push(
				first === lastOmitted
					? `（第 ${first} 轮已省略）`
					: `（第 ${first}–${lastOmitted} 轮已省略，共 ${omitted.length} 轮）`,
			);
			omitted = [];
		};
		for (const [index, turn] of turns.entries()) {
			if (levels[index] === 2) {
				omitted.push(turn.number);
				continue;
			}
			flush();
			out.push(render(index));
		}
		flush();
		return out;
	};
	const size = () => sections().reduce((sum, s) => sum + s.length + 2, 0);
	const lastIndex = turns.length - 1;
	// The last turns stay whole the longest, then the oldest go first. The first turn (the
	// original task) and the last one are never left out.
	const recent = Math.max(0, turns.length - RECENT_FULL_TURNS);
	const steps: Array<{ from: number; to: number; first: number; end: number }> = [
		{ from: 0, to: 1, first: 0, end: recent },
		{ from: 1, to: 2, first: 0, end: recent },
		{ from: 0, to: 1, first: recent, end: lastIndex },
		{ from: 1, to: 2, first: recent, end: lastIndex },
	];
	for (const step of steps) {
		for (let index = step.first; index < step.end && size() > budget; index++) {
			if (levels[index] !== step.from) continue;
			if (step.to === 2 && (turns[index] as Turn).number <= 1) continue;
			levels[index] = step.to;
		}
	}
	let history = sections().join("\n\n");
	if (history.length > budget) history = clipStart(history, budget);
	const body = [
		intro,
		source(levels.some((level) => level > 0)),
		workspace,
		...(changed ? [changed] : []),
		`## 会话记录\n\n${history || "（没有对话）"}`,
		end,
	]
		.filter(Boolean)
		.join("\n\n");
	return {
		body,
		turns: userTurns,
		shortenedTurns: levels.filter((level, i) => level === 1 && (turns[i] as Turn).number > 0).length,
		omittedTurns: levels.filter((level) => level === 2).length,
	};
}

export interface NativeHandoffNoteInput {
	/** Display name of the source session's agent. */
	agent: string;
	sessionId: string;
	title?: string;
	workspacePath: string;
	git?: GitStatus;
	commits?: GitCommitInfo[];
	/** Turns of the source that are in a record in front of the first converted message. */
	summarizedTurns: number;
}

/**
 * The note in front of the first message a session sends after a native handoff (1.87): where the
 * conversation above came from, how it was converted, and the state of the workspace now.
 */
export function buildNativeHandoffNote(input: NativeHandoffNoteInput): string {
	const agent = input.agent;
	const session = input.title ? `「${oneLine(input.title, 120)}」` : "";
	const summarized = input.summarizedTurns
		? `；较早的 ${input.summarizedTurns} 轮对话整理成了第一条消息前面的记录`
		: "";
	const intro = `上面的对话来自 ${agent} 在这个工作区中的会话${session}（${code(input.sessionId)}），Pier 把它转换成了你的会话格式，由你接着完成其中的工作。其中的回复和工具调用都是 ${agent} 做的，不是你做的：能对应的工具调用换成了你的工具，没有对应工具的写成了文字，工具输出可能被截断${summarized}。文件和 Git 的实际状态以磁盘为准：继续之前先核实相关文件，不要重复已经完成的步骤。`;
	return [intro, workspaceSection(input)].join("\n\n");
}
