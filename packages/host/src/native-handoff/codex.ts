import { randomBytes } from "node:crypto";
import { posix, win32 } from "node:path";
import {
	CallIds,
	type ImportConversation,
	type ImportImage,
	type ImportToolCall,
	shellQuote,
	toolCallText,
} from "./conversation.ts";
import { applyPatchInput, unifiedDiff } from "./diff.ts";

/**
 * A converted conversation as a Codex rollout file (`~/.codex/sessions/YYYY/MM/DD/rollout-…`), in the
 * paginated format Codex 0.177 writes: `response_item` lines carry what the model sees,
 * `item_completed` events what the thread shows (prompts, replies, commands, file changes), and
 * `task_started` / `task_complete` mark the turns. Shell, read, search and list calls become
 * `exec_command` calls; writes and edits become `apply_patch` calls.
 */

type Json = Record<string, unknown>;

/** A time-ordered UUID (version 7), like the ids Codex gives threads and turns. */
export function uuidv7(now = Date.now()): string {
	const bytes = randomBytes(16);
	bytes.writeUIntBE(now, 0, 6);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `rollout-<local time>-<id>.jsonl` and its `YYYY/MM/DD` directory, as Codex names rollouts. */
export function rolloutName(threadId: string, at: Date): { dir: string[]; file: string } {
	const pad = (n: number) => String(n).padStart(2, "0");
	const date = [String(at.getFullYear()), pad(at.getMonth() + 1), pad(at.getDate())];
	const time = `${date.join("-")}T${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
	return { dir: date, file: `rollout-${time}-${threadId}.jsonl` };
}

export interface CodexRolloutOptions {
	threadId: string;
	/** Version of the Codex that will read the file. */
	cliVersion: string;
	/** The provider Codex is configured with, so the thread lists with the others. */
	modelProvider?: string;
	/** Windows: commands run in PowerShell. */
	windows?: boolean;
	now?: number;
}

function imageUrl(image: ImportImage): string {
	return `data:${image.mimeType};base64,${image.data}`;
}

/** The shell command a call becomes, or undefined for calls that are not commands. */
function command(call: ImportToolCall, windows: boolean): string | undefined {
	const tool = call.tool;
	const q = windows ? (value: string) => `'${value.replace(/'/g, "''")}'` : shellQuote;
	switch (tool.kind) {
		case "shell":
			return tool.command;
		case "read": {
			if (windows) return `Get-Content ${q(tool.path)}`;
			if (tool.offset === undefined && tool.limit === undefined) return `cat ${q(tool.path)}`;
			const start = Math.max(1, tool.offset ?? 1);
			const end = tool.limit !== undefined ? start + tool.limit - 1 : "$";
			return `sed -n '${start},${end}p' ${q(tool.path)}`;
		}
		case "grep":
			return `rg -n${tool.glob ? ` -g ${q(tool.glob)}` : ""} -- ${q(tool.pattern)}${tool.path ? ` ${q(tool.path)}` : ""}`;
		case "find":
			return `rg --files -g ${q(tool.pattern)}${tool.path ? ` ${q(tool.path)}` : ""}`;
		case "ls":
			return windows ? `Get-ChildItem ${q(tool.path)}` : `ls -la ${q(tool.path)}`;
		default:
			return undefined;
	}
}

function absolute(path: string, cwd: string, windows: boolean): string {
	const paths = windows ? win32 : posix;
	return paths.isAbsolute(path) ? path : paths.join(cwd, path);
}

function fileUri(path: string, windows: boolean): string {
	if (!windows) return `file://${encodeURI(path)}`;
	return `file:///${encodeURI(path.replace(/\\/g, "/"))}`;
}

function callOutput(text: string, images: ImportImage[]): string | Json[] {
	if (!images.length) return text;
	return [
		{ type: "input_text", text },
		...images.map((image) => ({ type: "input_image", image_url: imageUrl(image) })),
	];
}

export function codexRollout(conversation: ImportConversation, options: CodexRolloutOptions): string[] {
	const windows = options.windows ?? process.platform === "win32";
	const threadId = options.threadId;
	const cwd = conversation.cwd;
	const ids = new CallIds("call_");
	const lines: Json[] = [];
	let clock = options.now ?? Date.now();
	const at = () => new Date(clock).toISOString();
	const push = (type: string, payload: Json) => lines.push({ timestamp: at(), ordinal: lines.length, type, payload });
	const item = (turnId: string, value: Json) =>
		push("event_msg", {
			type: "item_completed",
			thread_id: threadId,
			turn_id: turnId,
			item: value,
			started_at_ms: clock,
			completed_at_ms: clock,
		});
	push("session_meta", {
		session_id: threadId,
		id: threadId,
		timestamp: at(),
		cwd,
		originator: "pier",
		cli_version: options.cliVersion,
		source: "vscode",
		...(options.modelProvider ? { model_provider: options.modelProvider } : {}),
		history_mode: "paginated",
	});
	let message = 0;
	const nextId = (prefix: string) => `${prefix}_${threadId}_${++message}`;
	for (const turn of conversation.turns) {
		clock += 1;
		const turnId = uuidv7(clock);
		push("event_msg", {
			type: "task_started",
			turn_id: turnId,
			started_at: Math.floor(clock / 1000),
			model_context_window: null,
			collaboration_mode_kind: "default",
		});
		push("response_item", {
			type: "message",
			role: "user",
			content: [
				{ type: "input_text", text: turn.prompt },
				...turn.images.map((image) => ({ type: "input_image", image_url: imageUrl(image) })),
			],
		});
		item(turnId, {
			type: "UserMessage",
			id: nextId("user"),
			content: [
				{ type: "text", text: turn.prompt, text_elements: [] },
				...turn.images.map((image) => ({ type: "image", image_url: imageUrl(image) })),
			],
		});
		const texts: string[] = [];
		const say = (text: string) => {
			texts.push(text);
			push("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
			item(turnId, { type: "AgentMessage", id: nextId("msg"), content: [{ type: "Text", text }] });
		};
		for (const reply of turn.replies) {
			for (const part of reply.parts) {
				clock += 1;
				if (part.type === "text") {
					say(part.text);
					continue;
				}
				const call = part.call;
				const result = call.result;
				const callId = ids.of(call);
				const cmd = command(call, windows);
				if (cmd !== undefined) {
					const workdir = call.tool.kind === "shell" && call.tool.cwd ? call.tool.cwd : cwd;
					push("response_item", {
						type: "function_call",
						name: "exec_command",
						arguments: JSON.stringify({ cmd, workdir }),
						call_id: callId,
					});
					const exit = result.isError ? 1 : 0;
					push("response_item", {
						type: "function_call_output",
						call_id: callId,
						output: callOutput(
							result.unfinished ? result.text : `Process exited with code ${exit}\nOutput:\n${result.text}`,
							result.images,
						),
					});
					item(turnId, {
						type: "CommandExecution",
						id: callId,
						command: windows ? ["powershell.exe", "-Command", cmd] : ["/bin/bash", "-lc", cmd],
						cwd: fileUri(workdir, windows),
						parsed_cmd: [{ type: "unknown", cmd }],
						source: "agent",
						status: result.unfinished || result.isError ? "failed" : "completed",
						aggregated_output: result.text,
						...(result.unfinished ? {} : { exit_code: exit }),
						duration: { secs: 0, nanos: 0 },
					});
					continue;
				}
				const tool = call.tool;
				if (tool.kind === "write" || tool.kind === "edit") {
					const input =
						tool.kind === "write"
							? applyPatchInput(tool.path, { content: tool.content })
							: applyPatchInput(tool.path, { hunks: tool.hunks });
					push("response_item", {
						type: "custom_tool_call",
						status: "completed",
						call_id: callId,
						name: "apply_patch",
						input,
					});
					push("response_item", { type: "custom_tool_call_output", call_id: callId, output: result.text });
					const path = absolute(tool.path, cwd, windows);
					item(turnId, {
						type: "FileChange",
						id: callId,
						changes: {
							[path]:
								tool.kind === "write"
									? { type: "add", content: tool.content }
									: { type: "update", unified_diff: unifiedDiff(tool.hunks), move_path: null },
						},
						status: result.isError ? "failed" : "completed",
					});
					continue;
				}
				say(toolCallText(call));
			}
		}
		push("event_msg", {
			type: "task_complete",
			turn_id: turnId,
			last_agent_message: texts.at(-1) ?? null,
		});
	}
	return lines.map((line) => JSON.stringify(line));
}
