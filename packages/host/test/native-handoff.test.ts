import { parseHandoffPrompt } from "@pier/protocol";
import { describe, expect, it } from "vitest";
import { claudeProjectDirName, claudeTranscript } from "../src/native-handoff/claude.ts";
import { codexRollout, rolloutName, uuidv7 } from "../src/native-handoff/codex.ts";
import {
	buildConversation,
	CallIds,
	closeTurns,
	fitConversation,
	type ImportConversation,
	type ImportToolCall,
	importTool,
	toolCallText,
	unwrapShell,
} from "../src/native-handoff/conversation.ts";
import {
	addedContent,
	applyPatchInput,
	displayDiff,
	editHunks,
	hunkEdits,
	parseDisplayDiff,
	unifiedDiff,
} from "../src/native-handoff/diff.ts";
import { OpenCodeIds, opencodeExport } from "../src/native-handoff/opencode.ts";
import { piMessages } from "../src/native-handoff/pi.ts";

const CWD = "/home/u/project";
type Json = Record<string, unknown>;

const user = (content: unknown, timestamp = 1) => ({ role: "user", content, timestamp });
const assistant = (content: unknown[], extra: Json = {}) => ({ role: "assistant", content, timestamp: 2, ...extra });
const call = (id: string, name: string, args: Json) => ({ type: "toolCall", id, name, arguments: args });
const result = (id: string, text: string, extra: Json = {}) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "tool",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 3,
	...extra,
});

/** A Claude Code conversation as its transcript reaches Pier's clients. */
function sample(): ImportConversation {
	return closeTurns(
		buildConversation({
			source: { runtime: "claude-code", agent: "Claude Code", sessionId: "src-1", title: "改问候语" },
			cwd: CWD,
			messages: [
				user("把 hello 改成 hi"),
				assistant(
					[
						{ type: "thinking", thinking: "secret" },
						{ type: "text", text: "<thinking>also secret</thinking>先看看。" },
						call("toolu|1", "read", { path: "greeting.txt" }),
					],
					{ model: "claude-x" },
				),
				result("toolu|1", "hello world\n"),
				assistant([call("t2", "edit", { path: "greeting.txt", edits: [{ oldText: "hello", newText: "hi" }] })]),
				result("t2", "updated", { details: { diff: "-1 hello world\n+1 hi world" } }),
				assistant([call("t3", "bash", { command: "npm test" })]),
				result("t3", "missing script", { isError: true }),
				assistant([call("t4", "TodoWrite", { todos: [] })]),
				result("t4", "ok"),
				assistant([{ type: "text", text: "改好了，测试缺脚本。" }]),
				user("再搜一下"),
				assistant([call("t5", "grep", { pattern: "hello", path: "." })]),
			],
		}),
	);
}

function calls(conversation: ImportConversation): ImportToolCall[] {
	return conversation.turns.flatMap((t) =>
		t.replies.flatMap((r) => r.parts.flatMap((p) => (p.type === "tool" ? [p.call] : []))),
	);
}

describe("native handoff conversation (1.87)", () => {
	it("reads turns, replies and tools from a pi transcript without thinking", () => {
		const conversation = sample();
		expect(conversation.totalTurns).toBe(2);
		expect(conversation.turns.map((t) => t.prompt)).toEqual(["把 hello 改成 hi", "再搜一下"]);
		const first = conversation.turns[0]?.replies[0];
		expect(first?.model).toBe("claude-x");
		expect(first?.parts[0]).toEqual({ type: "text", text: "先看看。" });
		expect(JSON.stringify(conversation.turns.map((t) => t.replies))).not.toContain("secret");
		expect(calls(conversation).map((c) => c.tool.kind)).toEqual(["read", "edit", "shell", "other", "grep"]);
		const edit = calls(conversation)[1]?.tool;
		expect(edit).toMatchObject({ kind: "edit", path: "greeting.txt", edits: [{ oldText: "hello", newText: "hi" }] });
		expect(edit?.kind === "edit" && edit.numbered).toBe(true);
		// The search never returned: it gets a result saying so, and the turn ends in text.
		const unfinished = calls(conversation)[4];
		expect(unfinished?.result).toMatchObject({ isError: true, unfinished: true });
		expect(conversation.turns[1]?.replies.at(-1)?.parts.at(-1)).toMatchObject({ type: "text" });
	});

	it("keeps the context the user side adds, errors and stops", () => {
		const conversation = buildConversation({
			source: { runtime: "pi", agent: "pi", sessionId: "s" },
			cwd: CWD,
			messages: [
				{ role: "compactionSummary", summary: "earlier work", tokensBefore: 10, timestamp: 0 },
				{
					role: "bashExecution",
					command: "ls",
					output: "a.txt",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: 0,
				},
				user([
					{ type: "text", text: "go" },
					{ type: "image", data: "aGk=", mimeType: "image/png" },
				]),
				assistant([], { stopReason: "error", errorMessage: "quota" }),
				user("again"),
				assistant([{ type: "text", text: "partial" }], { stopReason: "aborted" }),
				{ role: "compactionSummary", summary: "ignored later", tokensBefore: 10, timestamp: 9 },
				{ role: "bashExecution", command: "pwd", output: "/x", cancelled: false, truncated: false, timestamp: 9 },
			],
		});
		const [first, second] = conversation.turns;
		expect(first?.prompt).toContain("earlier work");
		expect(first?.prompt).toContain("用户在终端中执行了 `ls`");
		expect(first?.prompt.endsWith("go")).toBe(true);
		expect(first?.images).toEqual([{ data: "aGk=", mimeType: "image/png" }]);
		expect(first?.replies[0]?.parts).toEqual([{ type: "text", text: "（这一轮的模型请求出错：quota）" }]);
		expect(second?.replies[0]?.parts.map((p) => (p.type === "text" ? p.text : ""))).toEqual([
			"partial",
			"（这一轮被用户中断。）",
		]);
		// Context after the last prompt closes the last turn; a later compaction summary repeats the transcript.
		const last = second?.replies.at(-1)?.parts.at(-1);
		expect(last?.type === "text" && last.text).toContain("`pwd`");
		expect(JSON.stringify(conversation)).not.toContain("ignored later");
	});

	it("keeps a record a prompt carries in front, with the context after it", () => {
		const conversation = buildConversation({
			source: { runtime: "pi", agent: "pi", sessionId: "s" },
			cwd: CWD,
			messages: [
				{ role: "bashExecution", command: "ls", output: "", cancelled: false, truncated: false, timestamp: 0 },
				user('<pier-handoff from="codex" session="c1">\nrecord\n</pier-handoff>\n\ncontinue'),
			],
		});
		const parsed = parseHandoffPrompt(conversation.turns[0]?.prompt ?? "");
		expect(parsed.handoff).toMatchObject({ runtime: "codex", body: "record" });
		expect(parsed.text).toMatch(/`ls`[\s\S]*continue$/);
	});

	it("recognizes the common tools in every agent's names and arguments", () => {
		expect(importTool("bash", { command: "/bin/bash -lc 'echo '\\''hi'\\'''" })).toEqual({
			kind: "shell",
			command: "echo 'hi'",
		});
		expect(importTool("bash", { command: ["/bin/zsh", "-lc", "ls -la"], cwd: "/x" })).toEqual({
			kind: "shell",
			command: "ls -la",
			cwd: "/x",
		});
		expect(importTool("read", { filePath: "/a", offset: 3, limit: 4 })).toEqual({
			kind: "read",
			path: "/a",
			offset: 3,
			limit: 4,
		});
		expect(importTool("edit", { filePath: "a", oldString: "x", newString: "y" })).toMatchObject({
			kind: "edit",
			edits: [{ oldText: "x", newText: "y" }],
			numbered: false,
		});
		expect(importTool("edit", { file_path: "a", old_string: "x", new_string: "y" })).toMatchObject({ kind: "edit" });
		// Codex and Hermes edits carry only a path and the diff of the change.
		expect(importTool("edit", { path: "a" }, " 1 keep\n-2 old\n+2 new")).toMatchObject({
			kind: "edit",
			edits: [{ oldText: "keep\nold", newText: "keep\nnew" }],
			numbered: true,
		});
		expect(importTool("write", { path: "n.txt" }, "+1 one\n+2 two")).toEqual({
			kind: "write",
			path: "n.txt",
			content: "one\ntwo\n",
		});
		expect(importTool("edit", { path: "a", paths: ["a", "b"] }, "+1 x")).toEqual({ kind: "other" });
		expect(importTool("edit", { path: "a" })).toEqual({ kind: "other" });
		expect(importTool("grep", { pattern: "p", include: "*.ts" })).toEqual({ kind: "grep", pattern: "p", glob: "*.ts" });
		expect(importTool("glob", { pattern: "*.md" })).toEqual({ kind: "find", pattern: "*.md" });
		expect(importTool("list", {})).toEqual({ kind: "ls", path: "." });
		expect(importTool("web_search", { query: "x" })).toEqual({ kind: "other" });
	});

	it("unwraps the shell wrappers Codex reports", () => {
		expect(unwrapShell("/bin/bash -lc 'npm test'")).toBe("npm test");
		expect(unwrapShell('bash -c "echo \\"$HOME\\""')).toBe('echo "$HOME"');
		expect(unwrapShell(`/bin/bash -lc "/bin/bash -lc 'ls'"`)).toBe("ls");
		expect(unwrapShell("powershell.exe -NoProfile -Command 'Get-ChildItem'")).toBe("Get-ChildItem");
		expect(unwrapShell("bash -lc ls; rm x")).toBe("bash -lc ls; rm x");
		expect(unwrapShell("npm test")).toBe("npm test");
	});

	it("writes tools another agent lacks as text with their output", () => {
		const text = toolCallText(calls(sample())[3] as ImportToolCall);
		expect(text).toContain("`TodoWrite`");
		expect(text).toContain('"todos"');
		expect(text).toContain("ok");
	});

	it("moves the oldest turns into a record when the conversation does not fit", () => {
		const turns = Array.from({ length: 6 }, (_, i) => [
			user(`task ${i}`),
			assistant([call(`c${i}`, "bash", { command: `step ${i}` })]),
			result(`c${i}`, "x".repeat(20_000)),
			assistant([{ type: "text", text: `done ${i}` }]),
		]).flat();
		const conversation = buildConversation({
			source: { runtime: "codex", agent: "Codex", sessionId: "c", title: "long" },
			cwd: CWD,
			messages: turns,
		});
		const recorded: unknown[][] = [];
		const fitted = fitConversation(conversation, {
			budget: 4000,
			record: (messages) => {
				recorded.push(messages);
				return { body: "EARLIER", omittedTurns: 1 };
			},
		});
		expect(fitted.turns.length).toBeGreaterThanOrEqual(1);
		expect(fitted.summarizedTurns).toBe(6 - fitted.turns.length);
		expect(fitted.omittedTurns).toBe(1);
		expect(recorded[0]?.filter((m) => (m as { role: string }).role === "user")).toHaveLength(fitted.summarizedTurns);
		const first = parseHandoffPrompt(fitted.turns[0]?.prompt ?? "");
		expect(first.handoff).toMatchObject({ runtime: "codex", sessionId: "c", title: "long", body: "EARLIER" });
		expect(first.text).toBe(`task ${fitted.summarizedTurns}`);
		// The last turn always stays a turn.
		expect(parseHandoffPrompt(fitted.turns.at(-1)?.prompt ?? "").text).toBe("task 5");
		// Output is cut when even the last turn does not fit.
		const output = calls(fitted).map((c) => c.result.text.length);
		expect(Math.max(...output)).toBeLessThan(2100);
	});

	it("does not touch a conversation that fits", () => {
		const conversation = sample();
		const fitted = fitConversation(conversation, {
			budget: 100_000,
			record: () => {
				throw new Error("not needed");
			},
		});
		expect(fitted.summarizedTurns).toBe(0);
		expect(fitted.turns[0]?.prompt).toBe("把 hello 改成 hi");
	});

	it("gives ids every API accepts", () => {
		const ids = new CallIds("toolu_");
		const a = { id: "call_1|fc_2" } as ImportToolCall;
		const b = { id: "call_1|fc_2" } as ImportToolCall;
		const c = { id: "" } as ImportToolCall;
		expect(ids.of(a)).toBe("toolu_call_1_fc_2");
		expect(ids.of(a)).toBe("toolu_call_1_fc_2");
		expect(ids.of(b)).toBe("toolu_call_1_fc_2_2");
		expect(ids.of(c)).toMatch(/^toolu__\d+$/);
	});
});

describe("native handoff diffs", () => {
	it("reads and writes pi's display diffs", () => {
		const diff = " 1 a\n-2 b\n+2 B\n   ...\n 9 x\n+10 y";
		const hunks = parseDisplayDiff(diff);
		expect(hunks).toEqual([
			{ oldStart: 1, newStart: 1, lines: [" a", "-b", "+B"] },
			{ oldStart: 9, newStart: 9, lines: [" x", "+y"] },
		]);
		expect(hunkEdits(hunks ?? [])).toEqual([
			{ oldText: "a\nb", newText: "a\nB" },
			{ oldText: "x", newText: "x\ny" },
		]);
		expect(parseDisplayDiff(displayDiff(hunks ?? []))).toEqual(hunks);
		expect(unifiedDiff(hunks ?? [])).toBe("@@ -1,2 +1,2 @@\n a\n-b\n+B\n@@ -9,1 +9,2 @@\n x\n+y\n");
		expect(parseDisplayDiff("  src/a.ts\n+1 x")).toBeUndefined();
		expect(addedContent(parseDisplayDiff("+1 one\n+2 ") ?? [])).toBe("one\n\n");
	});

	it("turns edits into hunks and Codex patches", () => {
		const hunks = editHunks([{ oldText: "keep\nold\nend", newText: "keep\nnew\nend" }]);
		expect(hunks[0]?.lines).toEqual([" keep", "-old", "+new", " end"]);
		expect(applyPatchInput("a.txt", { hunks })).toBe(
			"*** Begin Patch\n*** Update File: a.txt\n@@\n keep\n-old\n+new\n end\n*** End Patch\n",
		);
		expect(applyPatchInput("n.txt", { content: "x\ny\n" })).toBe(
			"*** Begin Patch\n*** Add File: n.txt\n+x\n+y\n*** End Patch\n",
		);
	});
});

describe("native handoff writers", () => {
	it("writes a Claude Code session file", () => {
		const entries = claudeTranscript(sample(), { sessionId: "sid", version: "2.1.0", windows: false, now: 0 });
		expect(entries.map((e) => `${e.type}:${JSON.stringify((e.message as Json).content).slice(0, 30)}`)).toHaveLength(
			entries.length,
		);
		// One chain: each entry points at the one before.
		for (const [index, entry] of entries.entries()) {
			expect(entry.parentUuid).toBe(index === 0 ? null : entries[index - 1]?.uuid);
			expect(entry).toMatchObject({ sessionId: "sid", cwd: CWD, version: "2.1.0", isSidechain: false });
		}
		const blocks = entries.flatMap((e) => {
			const content = (e.message as Json).content;
			return Array.isArray(content) ? (content as Json[]) : [];
		});
		const uses = blocks.filter((b) => b.type === "tool_use");
		const results = blocks.filter((b) => b.type === "tool_result");
		// TodoWrite came from Claude Code itself: it stays its own tool.
		expect(uses.map((b) => b.name)).toEqual(["Read", "Edit", "Bash", "TodoWrite", "Grep"]);
		expect(results.map((b) => b.tool_use_id)).toEqual(uses.map((b) => b.id));
		expect(uses.every((b) => /^[A-Za-z0-9_-]+$/.test(String(b.id)))).toBe(true);
		expect(uses[0]?.input).toEqual({ file_path: `${CWD}/greeting.txt` });
		expect(uses[1]?.input).toEqual({ file_path: `${CWD}/greeting.txt`, old_string: "hello", new_string: "hi" });
		expect(results[2]).toMatchObject({ is_error: true, content: "missing script" });
		const texts = blocks.filter((b) => b.type === "text").map((b) => String(b.text));
		expect(texts.some((t) => t.includes("TodoWrite"))).toBe(false);
		const assistants = entries.filter((e) => e.type === "assistant");
		expect(assistants.every((e) => (e.message as Json).model !== "<synthetic>")).toBe(true);
		expect(assistants.at(-1)?.message).toMatchObject({ stop_reason: "end_turn" });
	});

	it("writes another agent's tools Claude Code lacks as text", () => {
		const conversation = { ...sample(), source: { ...sample().source, runtime: "codex" } };
		const blocks = claudeTranscript(conversation, { sessionId: "s", windows: false }).flatMap((e) => {
			const content = (e.message as Json).content;
			return Array.isArray(content) ? (content as Json[]) : [];
		});
		expect(blocks.some((b) => b.type === "tool_use" && b.name === "TodoWrite")).toBe(false);
		expect(blocks.some((b) => b.type === "text" && String(b.text).includes("`TodoWrite`"))).toBe(true);
	});

	it("names Claude Code's project directories as it does", () => {
		expect(claudeProjectDirName("/home/u/my project")).toBe("-home-u-my-project");
		const long = `/${"a".repeat(250)}`;
		expect(claudeProjectDirName(long)).toMatch(/^-a{199}-[0-9a-z]+$/);
	});

	it("writes a paginated Codex rollout", () => {
		const threadId = uuidv7(Date.UTC(2026, 0, 2, 3, 4, 5));
		expect(threadId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		const lines = codexRollout(sample(), {
			threadId,
			cliVersion: "0.177.0",
			modelProvider: "openai",
			windows: false,
			now: 0,
		}).map((line) => JSON.parse(line) as { ordinal: number; type: string; payload: Json });
		expect(lines.map((l) => l.ordinal)).toEqual(lines.map((_, i) => i));
		expect(lines[0]).toMatchObject({
			type: "session_meta",
			payload: { id: threadId, cwd: CWD, history_mode: "paginated", model_provider: "openai", originator: "pier" },
		});
		const events = lines.filter((l) => l.type === "event_msg").map((l) => l.payload);
		expect(events.filter((e) => e.type === "task_started")).toHaveLength(2);
		expect(events.filter((e) => e.type === "task_complete")).toHaveLength(2);
		const items = events.filter((e) => e.type === "item_completed").map((e) => e.item as Json);
		expect(items.map((i) => i.type)).toEqual([
			"UserMessage",
			"AgentMessage",
			"CommandExecution",
			"FileChange",
			"CommandExecution",
			"AgentMessage",
			"AgentMessage",
			"UserMessage",
			"CommandExecution",
			"AgentMessage",
		]);
		expect(items[2]).toMatchObject({ command: ["/bin/bash", "-lc", "cat greeting.txt"], cwd: `file://${CWD}` });
		expect(items[3]).toMatchObject({
			changes: {
				[`${CWD}/greeting.txt`]: { type: "update", unified_diff: "@@ -1,1 +1,1 @@\n-hello world\n+hi world\n" },
			},
		});
		const responses = lines.filter((l) => l.type === "response_item").map((l) => l.payload);
		expect(responses.filter((r) => r.type === "function_call").map((r) => JSON.parse(String(r.arguments)).cmd)).toEqual(
			["cat greeting.txt", "npm test", "rg -n -- hello ."],
		);
		const patch = responses.find((r) => r.type === "custom_tool_call");
		expect(patch).toMatchObject({
			name: "apply_patch",
			input: expect.stringContaining("*** Update File: greeting.txt"),
		});
		const outputs = responses.filter((r) => r.type === "function_call_output" || r.type === "custom_tool_call_output");
		expect(outputs.map((o) => o.call_id)).toEqual(
			responses.filter((r) => r.type === "function_call" || r.type === "custom_tool_call").map((r) => r.call_id),
		);
		expect(rolloutName(threadId, new Date(2026, 0, 2, 3, 4, 5))).toEqual({
			dir: ["2026", "01", "02"],
			file: `rollout-2026-01-02T03-04-05-${threadId}.jsonl`,
		});
	});

	it("writes pi messages with pi's tools", () => {
		const messages = piMessages(sample());
		const roles = messages.map((m) => m.role);
		expect(roles[0]).toBe("user");
		const toolCalls = messages.flatMap((m) =>
			m.role === "assistant" ? (m.content as Json[]).filter((p) => p.type === "toolCall") : [],
		);
		expect(toolCalls.map((c) => c.name)).toEqual(["read", "edit", "bash", "grep"]);
		const results = messages.filter((m) => m.role === "toolResult");
		expect(results.map((r) => r.toolCallId)).toEqual(toolCalls.map((c) => c.id));
		expect(results[1]?.details).toEqual({ diff: "-1 hello world\n+1 hi world" });
		const replies = messages.filter((m) => m.role === "assistant");
		expect(replies.every((m) => m.api === "pier-handoff" && m.provider === "claude-code")).toBe(true);
		expect(replies[0]?.model).toBe("claude-x");
	});

	it("writes an OpenCode export with ascending ids", () => {
		const ids = new OpenCodeIds(1_000);
		const a = ids.next("msg");
		const b = ids.next("msg");
		expect(a < b).toBe(true);
		expect(a).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
		const exported = opencodeExport(sample(), {
			session: { id: "ses_1", title: "t" },
			model: { providerID: "p", modelID: "m" },
			agent: "build",
			root: CWD,
			windows: false,
			now: 1_000,
		});
		expect(exported.info).toEqual({ id: "ses_1", title: "t" });
		const messageIds = exported.messages.map((m) => String(m.info.id));
		expect([...messageIds].sort()).toEqual(messageIds);
		const userMessages = exported.messages.filter((m) => m.info.role === "user");
		expect(userMessages[0]?.info).toMatchObject({ agent: "build", model: { providerID: "p", modelID: "m" } });
		const tools = exported.messages.flatMap((m) => m.parts.filter((p) => p.type === "tool"));
		expect(tools.map((t) => t.tool)).toEqual(["read", "edit", "bash", "grep"]);
		expect(tools[1]?.state).toMatchObject({
			status: "completed",
			input: { filePath: `${CWD}/greeting.txt`, oldString: "hello", newString: "hi" },
		});
		expect(tools[2]?.state).toMatchObject({ status: "error", error: "missing script" });
		for (const message of exported.messages.filter((m) => m.info.role === "assistant")) {
			expect(message.parts[0]?.type).toBe("step-start");
			expect(message.parts.at(-1)?.type).toBe("step-finish");
			expect(message.info.parentID).toMatch(/^msg_/);
			for (const part of message.parts) expect(part).toMatchObject({ sessionID: "ses_1", messageID: message.info.id });
		}
	});
});
