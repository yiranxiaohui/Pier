import { randomBytes, randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import {
	CallIds,
	type ImportConversation,
	type ImportImage,
	type ImportToolCall,
	shellQuote,
	toolCallText,
} from "./conversation.ts";

/**
 * A converted conversation as a Claude Code session file (`~/.claude/projects/<dir>/<id>.jsonl`):
 * one entry per message, each pointing at the one before (`parentUuid`). Replies are assistant
 * entries with `text` and `tool_use` blocks, tool output is a user entry of `tool_result` blocks.
 * Common tools become Claude Code's (`Bash`, `Read`, `Write`, `Edit`, `Grep`, `Glob`).
 */

type Json = Record<string, unknown>;

/** Claude Code's project directory name for a cwd (long paths are cut and get a hash). */
export function claudeProjectDirName(cwd: string): string {
	const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
	if (name.length <= 200) return name;
	let hash = 0;
	for (let i = 0; i < cwd.length; i++) hash = ((hash << 5) - hash + cwd.charCodeAt(i)) | 0;
	return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

export interface ClaudeTranscriptOptions {
	sessionId: string;
	/** Claude Code's version, as its entries record it. */
	version?: string;
	gitBranch?: string;
	windows?: boolean;
	now?: number;
}

function imageBlock(image: ImportImage): Json {
	return { type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } };
}

function absolute(path: string, cwd: string, windows: boolean): string {
	const paths = windows ? win32 : posix;
	return paths.isAbsolute(path) ? path : paths.join(cwd, path);
}

/** Claude Code tool calls for a converted call (several for an edit with several replacements). */
function claudeCalls(
	call: ImportToolCall,
	cwd: string,
	sameRuntime: boolean,
	windows: boolean,
): Array<{ name: string; input: Json }> | undefined {
	const tool = call.tool;
	const file = (path: string) => absolute(path, cwd, windows);
	switch (tool.kind) {
		case "shell":
			return [{ name: "Bash", input: { command: tool.command } }];
		case "read":
			return [
				{
					name: "Read",
					input: {
						file_path: file(tool.path),
						...(tool.offset !== undefined ? { offset: tool.offset } : {}),
						...(tool.limit !== undefined ? { limit: tool.limit } : {}),
					},
				},
			];
		case "write":
			return [{ name: "Write", input: { file_path: file(tool.path), content: tool.content } }];
		case "edit":
			return tool.edits.map((edit) => ({
				name: "Edit",
				input: { file_path: file(tool.path), old_string: edit.oldText, new_string: edit.newText },
			}));
		case "grep":
			return [
				{
					name: "Grep",
					input: {
						pattern: tool.pattern,
						...(tool.path ? { path: tool.path } : {}),
						...(tool.glob ? { glob: tool.glob } : {}),
						output_mode: "content",
						"-n": true,
					},
				},
			];
		case "find":
			return [{ name: "Glob", input: { pattern: tool.pattern, ...(tool.path ? { path: tool.path } : {}) } }];
		case "ls":
			return [{ name: "Bash", input: { command: `ls -la ${shellQuote(tool.path)}` } }];
		default:
			// Claude Code's own tools (`TodoWrite`, `WebFetch`, MCP tools, ...) when it continues itself.
			return sameRuntime && !call.result.unfinished ? [{ name: call.name, input: call.arguments }] : undefined;
	}
}

export function claudeTranscript(conversation: ImportConversation, options: ClaudeTranscriptOptions): Json[] {
	const windows = options.windows ?? process.platform === "win32";
	const cwd = conversation.cwd;
	const sameRuntime = conversation.source.runtime === "claude-code";
	const ids = new CallIds("toolu_pier_");
	const entries: Json[] = [];
	let parent: string | null = null;
	let clock = options.now ?? Date.now();
	const base = () => ({
		parentUuid: parent,
		isSidechain: false,
		userType: "external",
		cwd,
		sessionId: options.sessionId,
		...(options.version ? { version: options.version } : {}),
		...(options.gitBranch ? { gitBranch: options.gitBranch } : {}),
	});
	const add = (type: "user" | "assistant", message: Json) => {
		const uuid = randomUUID();
		entries.push({ ...base(), type, message, uuid, timestamp: new Date(clock).toISOString() });
		parent = uuid;
		clock += 1;
	};
	for (const turn of conversation.turns) {
		add("user", {
			role: "user",
			content: turn.images.length
				? [{ type: "text", text: turn.prompt || "（图片）" }, ...turn.images.map(imageBlock)]
				: turn.prompt || "（空消息）",
		});
		for (const reply of turn.replies) {
			let content: Json[] = [];
			let results: Json[] = [];
			const flush = () => {
				if (!content.length) return;
				const calls = content.some((block) => block.type === "tool_use");
				add("assistant", {
					id: `msg_pier_${randomBytes(12).toString("hex")}`,
					type: "message",
					role: "assistant",
					model: reply.model ?? "pier-handoff",
					content,
					stop_reason: calls ? "tool_use" : "end_turn",
					stop_sequence: null,
					usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
				});
				if (results.length) add("user", { role: "user", content: results });
				content = [];
				results = [];
			};
			for (const part of reply.parts) {
				if (part.type === "text") {
					// Text after tool calls answers their output: a new response.
					if (results.length) flush();
					content.push({ type: "text", text: part.text });
					continue;
				}
				const call = part.call;
				const calls = claudeCalls(call, cwd, sameRuntime, windows);
				if (!calls) {
					if (results.length) flush();
					content.push({ type: "text", text: toolCallText(call) });
					continue;
				}
				const result = call.result;
				for (const [index, claudeCall] of calls.entries()) {
					const id = index === 0 ? ids.of(call) : `${ids.of(call)}_${index + 1}`;
					content.push({ type: "tool_use", id, name: claudeCall.name, input: claudeCall.input });
					const text = index === 0 ? result.text || "（没有输出）" : "（同一次修改的另一处替换，结果见上一条。）";
					results.push({
						type: "tool_result",
						tool_use_id: id,
						content:
							index === 0 && result.images.length ? [{ type: "text", text }, ...result.images.map(imageBlock)] : text,
						is_error: result.isError,
					});
				}
			}
			flush();
		}
	}
	return entries;
}
