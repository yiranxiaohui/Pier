import {
	CallIds,
	type ImportConversation,
	type ImportImage,
	type ImportToolCall,
	toolCallText,
} from "./conversation.ts";
import { displayDiff } from "./diff.ts";

/**
 * A converted conversation as pi messages, which a pi `SessionManager` appends to a new session
 * file. Common tools become pi's own (`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`); edits
 * keep their diff for the clients. Replies keep the provider and model they came from, so pi
 * treats them as another model's (it does not send other models' thinking, of which there is none).
 */

type Json = Record<string, unknown>;

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function imagePart(image: ImportImage): Json {
	return { type: "image", data: image.data, mimeType: image.mimeType };
}

/** pi's tool call for a converted call, or undefined when pi has no such tool. */
function piCall(
	call: ImportToolCall,
	sameRuntime: boolean,
): { name: string; arguments: Json; details?: Json } | undefined {
	const tool = call.tool;
	switch (tool.kind) {
		case "shell":
			return { name: "bash", arguments: { command: tool.command } };
		case "read":
			return {
				name: "read",
				arguments: {
					path: tool.path,
					...(tool.offset !== undefined ? { offset: tool.offset } : {}),
					...(tool.limit !== undefined ? { limit: tool.limit } : {}),
				},
			};
		case "write":
			return { name: "write", arguments: { path: tool.path, content: tool.content } };
		case "edit":
			return {
				name: "edit",
				arguments: { path: tool.path, edits: tool.edits.map((e) => ({ oldText: e.oldText, newText: e.newText })) },
				...(tool.numbered ? { details: { diff: displayDiff(tool.hunks) } } : {}),
			};
		case "grep":
			return {
				name: "grep",
				arguments: {
					pattern: tool.pattern,
					...(tool.path ? { path: tool.path } : {}),
					...(tool.glob ? { glob: tool.glob } : {}),
				},
			};
		case "find":
			return { name: "find", arguments: { pattern: tool.pattern, ...(tool.path ? { path: tool.path } : {}) } };
		case "ls":
			return { name: "ls", arguments: { path: tool.path } };
		default:
			// pi's other tools (extensions, subagents) when it continues itself.
			return sameRuntime && !call.result.unfinished ? { name: call.name, arguments: call.arguments } : undefined;
	}
}

/** The messages of the conversation, in order, for `SessionManager.appendMessage`. */
export function piMessages(conversation: ImportConversation): Json[] {
	const sameRuntime = conversation.source.runtime === "pi";
	const provider = conversation.source.runtime;
	const ids = new CallIds("call_");
	const messages: Json[] = [];
	for (const turn of conversation.turns) {
		const text = turn.prompt || (turn.images.length ? "（图片）" : "（空消息）");
		messages.push({
			role: "user",
			content: [{ type: "text", text }, ...turn.images.map(imagePart)],
			timestamp: turn.timestamp,
		});
		for (const reply of turn.replies) {
			let content: Json[] = [];
			let results: Json[] = [];
			const flush = () => {
				if (!content.length) return;
				const calls = content.some((part) => part.type === "toolCall");
				messages.push({
					role: "assistant",
					content,
					api: "pier-handoff",
					provider,
					model: reply.model ?? provider,
					usage: EMPTY_USAGE,
					stopReason: calls ? "toolUse" : "stop",
					timestamp: reply.timestamp,
				});
				messages.push(...results);
				content = [];
				results = [];
			};
			for (const part of reply.parts) {
				if (part.type === "text") {
					if (results.length) flush();
					content.push({ type: "text", text: part.text });
					continue;
				}
				const call = part.call;
				const mapped = piCall(call, sameRuntime);
				if (!mapped) {
					if (results.length) flush();
					content.push({ type: "text", text: toolCallText(call) });
					continue;
				}
				const id = ids.of(call);
				content.push({ type: "toolCall", id, name: mapped.name, arguments: mapped.arguments });
				results.push({
					role: "toolResult",
					toolCallId: id,
					toolName: mapped.name,
					content: [{ type: "text", text: call.result.text }, ...call.result.images.map(imagePart)],
					...(mapped.details ? { details: mapped.details } : {}),
					isError: call.result.isError,
					timestamp: reply.timestamp,
				});
			}
			flush();
		}
	}
	return messages;
}
