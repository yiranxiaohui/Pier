import type { WorkspaceInfo } from "@pier/protocol";
import type { ManagedSession } from "../src/managed-session.ts";
import { buildConversation, closeTurns, type ImportConversation } from "../src/native-handoff/conversation.ts";
import type { TestHost } from "./helpers.ts";

/**
 * A Claude Code conversation as its transcript reaches Pier's clients: a read, an edit, a failing
 * command, a tool only Claude Code has, and a search in a second turn.
 */
export function sampleConversation(cwd: string): ImportConversation {
	const call = (id: string, name: string, args: Record<string, unknown>) => ({
		type: "toolCall",
		id,
		name,
		arguments: args,
	});
	const result = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "tool",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
		...extra,
	});
	const reply = (content: unknown[]) => ({ role: "assistant", content, model: "claude-test", timestamp: 2 });
	return closeTurns(
		buildConversation({
			source: { runtime: "claude-code", agent: "Claude Code", sessionId: "claude-src", title: "Fix greeting" },
			cwd,
			messages: [
				{ role: "user", content: "change hello to hi in greeting.txt, then run the tests", timestamp: 1 },
				reply([{ type: "text", text: "Looking at the file." }, call("toolu_01", "read", { path: "greeting.txt" })]),
				result("toolu_01", "hello world\n"),
				reply([call("toolu_02", "edit", { path: "greeting.txt", edits: [{ oldText: "hello", newText: "hi" }] })]),
				result("toolu_02", "The file greeting.txt has been updated.", {
					details: { diff: "-1 hello world\n+1 hi world" },
				}),
				reply([call("toolu_03", "bash", { command: "npm test" })]),
				result("toolu_03", 'npm error Missing script: "test"', { isError: true }),
				reply([call("toolu_04", "TodoWrite", { todos: [{ content: "add a test script", status: "pending" }] })]),
				result("toolu_04", "Todos have been modified successfully."),
				reply([{ type: "text", text: "Changed hello to hi; there is no test script." }]),
				{ role: "user", content: "where else is hello?", timestamp: 4 },
				reply([call("toolu_05", "grep", { pattern: "hello", path: "." })]),
				result("toolu_05", "README.md:3:hello there"),
				reply([{ type: "text", text: "README.md line 3." }]),
			],
		}),
	);
}

/** A pi session holding {@link sampleConversation}, as a native handoff from Claude Code makes it. */
export function samplePiSession(t: TestHost, workspace: WorkspaceInfo): Promise<ManagedSession> {
	return t.host.pool.importConversation(workspace, "pi", sampleConversation(workspace.path), "Fix greeting");
}

/** Text of a pi `context.messages` entry. */
export function messageText(message: unknown): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	return ((content ?? []) as Array<{ type?: string; text?: string }>)
		.map((part) => (part.type === "text" ? (part.text ?? "") : ""))
		.join("");
}
