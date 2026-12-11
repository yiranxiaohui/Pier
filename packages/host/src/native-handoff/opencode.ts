import { randomBytes } from "node:crypto";
import { posix, win32 } from "node:path";
import {
	CallIds,
	type ImportConversation,
	type ImportImage,
	type ImportToolCall,
	toolCallText,
} from "./conversation.ts";

/**
 * A converted conversation as the session file `opencode export` writes and `opencode import`
 * reads: the session, then each message with its parts. A prompt is a user message; each model
 * response is an assistant message whose `tool` parts hold the call and its output. Common tools
 * become OpenCode's (`bash`, `read`, `write`, `edit`, `grep`, `glob`, `list`).
 */

type Json = Record<string, unknown>;

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** OpenCode's ascending ids (`msg_…`, `prt_…`): time and a counter in hex, then random characters. */
export class OpenCodeIds {
	private last = 0;
	private counter = 0;

	constructor(private time = Date.now()) {}

	next(prefix: "msg" | "prt"): string {
		if (this.time !== this.last) {
			this.last = this.time;
			this.counter = 0;
		}
		this.counter++;
		const value = BigInt(this.time) * 0x1000n + BigInt(this.counter);
		const hex = (value & 0xffffffffffffn).toString(16).padStart(12, "0");
		const random = Array.from(randomBytes(14), (byte) => BASE62[byte % 62]).join("");
		return `${prefix}_${hex}${random}`;
	}

	/** Move the clock (ids made later sort after the earlier ones). */
	tick(ms = 1): number {
		this.time += ms;
		return this.time;
	}

	get now(): number {
		return this.time;
	}
}

export interface OpenCodeExportOptions {
	/** The session OpenCode created for the conversation (`session.create`). */
	session: Json;
	/** The model the session continues with. */
	model: { providerID: string; modelID: string };
	agent: string;
	/** The workspace's worktree root. */
	root: string;
	windows?: boolean;
	now?: number;
}

function absolute(path: string, cwd: string, windows: boolean): string {
	const paths = windows ? win32 : posix;
	return paths.isAbsolute(path) ? path : paths.join(cwd, path);
}

/** OpenCode tool calls for a converted call (several for an edit with several replacements). */
function opencodeCalls(
	call: ImportToolCall,
	cwd: string,
	sameRuntime: boolean,
	windows: boolean,
): Array<{ tool: string; input: Json; title: string }> | undefined {
	const tool = call.tool;
	const file = (path: string) => absolute(path, cwd, windows);
	switch (tool.kind) {
		case "shell":
			return [
				{
					tool: "bash",
					input: { command: tool.command, description: tool.command.slice(0, 80) },
					title: tool.command.slice(0, 80),
				},
			];
		case "read":
			return [
				{
					tool: "read",
					input: {
						filePath: file(tool.path),
						...(tool.offset !== undefined ? { offset: tool.offset } : {}),
						...(tool.limit !== undefined ? { limit: tool.limit } : {}),
					},
					title: tool.path,
				},
			];
		case "write":
			return [{ tool: "write", input: { filePath: file(tool.path), content: tool.content }, title: tool.path }];
		case "edit":
			return tool.edits.map((edit) => ({
				tool: "edit",
				input: { filePath: file(tool.path), oldString: edit.oldText, newString: edit.newText },
				title: tool.path,
			}));
		case "grep":
			return [
				{
					tool: "grep",
					input: {
						pattern: tool.pattern,
						...(tool.path ? { path: tool.path } : {}),
						...(tool.glob ? { include: tool.glob } : {}),
					},
					title: tool.pattern,
				},
			];
		case "find":
			return [
				{
					tool: "glob",
					input: { pattern: tool.pattern, ...(tool.path ? { path: tool.path } : {}) },
					title: tool.pattern,
				},
			];
		case "ls":
			return [{ tool: "list", input: { path: file(tool.path) }, title: tool.path }];
		default:
			return sameRuntime && !call.result.unfinished
				? [{ tool: call.name, input: call.arguments, title: call.name }]
				: undefined;
	}
}

function filePart(ids: OpenCodeIds, base: Json, image: ImportImage, index: number): Json {
	const extension = image.mimeType.split("/")[1] ?? "png";
	return {
		...base,
		id: ids.next("prt"),
		type: "file",
		mime: image.mimeType,
		filename: `image-${index + 1}.${extension}`,
		url: `data:${image.mimeType};base64,${image.data}`,
	};
}

const ZERO_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

export function opencodeExport(
	conversation: ImportConversation,
	options: OpenCodeExportOptions,
): { info: Json; messages: Array<{ info: Json; parts: Json[] }> } {
	const windows = options.windows ?? process.platform === "win32";
	const cwd = conversation.cwd;
	const sessionID = String(options.session.id);
	const sameRuntime = conversation.source.runtime === "opencode";
	const ids = new OpenCodeIds(options.now ?? Date.now());
	const callIds = new CallIds("call_");
	const messages: Array<{ info: Json; parts: Json[] }> = [];
	for (const turn of conversation.turns) {
		const userID = ids.next("msg");
		const userBase = { sessionID, messageID: userID };
		const created = ids.tick();
		messages.push({
			info: {
				id: userID,
				sessionID,
				role: "user",
				time: { created },
				agent: options.agent,
				model: options.model,
			},
			parts: [
				{ ...userBase, id: ids.next("prt"), type: "text", text: turn.prompt || "（图片）" },
				...turn.images.map((image, index) => filePart(ids, userBase, image, index)),
			],
		});
		for (const reply of turn.replies) {
			let parts: Json[] = [];
			let messageID = ids.next("msg");
			let tools = false;
			const flush = () => {
				if (!parts.length) return;
				const start = ids.now;
				const end = ids.tick();
				const base = { sessionID, messageID };
				messages.push({
					info: {
						id: messageID,
						sessionID,
						role: "assistant",
						time: { created: start, completed: end },
						parentID: userID,
						modelID: options.model.modelID,
						providerID: options.model.providerID,
						mode: options.agent,
						agent: options.agent,
						path: { cwd, root: options.root },
						cost: 0,
						tokens: ZERO_TOKENS,
						finish: tools ? "tool-calls" : "stop",
					},
					parts: [
						{ ...base, id: ids.next("prt"), type: "step-start" },
						...parts.map((part) => ({ ...base, ...part, id: ids.next("prt") })),
						{
							...base,
							id: ids.next("prt"),
							type: "step-finish",
							reason: tools ? "tool-calls" : "stop",
							cost: 0,
							tokens: ZERO_TOKENS,
						},
					],
				});
				parts = [];
				tools = false;
				messageID = ids.next("msg");
			};
			for (const part of reply.parts) {
				if (part.type === "text") {
					if (tools) flush();
					const time = ids.tick();
					parts.push({ type: "text", text: part.text, time: { start: time, end: time } });
					continue;
				}
				const call = part.call;
				const calls = opencodeCalls(call, cwd, sameRuntime, windows);
				if (!calls) {
					if (tools) flush();
					const time = ids.tick();
					parts.push({ type: "text", text: toolCallText(call), time: { start: time, end: time } });
					continue;
				}
				const result = call.result;
				const images = result.images.length ? `\n\n（结果中有 ${result.images.length} 张图片，没有带过来）` : "";
				for (const [index, opencodeCall] of calls.entries()) {
					const time = ids.tick();
					const callID = index === 0 ? callIds.of(call) : `${callIds.of(call)}_${index + 1}`;
					const output = index === 0 ? `${result.text}${images}` : "（同一次修改的另一处替换，结果见上一条。）";
					parts.push({
						type: "tool",
						callID,
						tool: opencodeCall.tool,
						state:
							result.isError && index === 0
								? {
										status: "error",
										input: opencodeCall.input,
										error: output || "失败",
										time: { start: time, end: time },
									}
								: {
										status: "completed",
										input: opencodeCall.input,
										output,
										title: opencodeCall.title,
										metadata: {},
										time: { start: time, end: time },
									},
					});
				}
				tools = true;
			}
			flush();
		}
	}
	return { info: options.session, messages };
}
