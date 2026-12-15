import {
	type AssistantBlock,
	buildTranscript,
	initialChatState,
	type ToolBlock,
	type TranscriptItem,
} from "@pier/chat-state";
import { describe, expect, it } from "vitest";
import { commandPreview, transcriptRows } from "../src/transcript-rows.ts";

function tool(id: string, status: ToolBlock["status"] = "done", name = "bash"): ToolBlock {
	return { kind: "tool", call: { type: "toolCall", id, name, arguments: { command: "pwd" } }, status };
}

function assistant(key: string, ...blocks: AssistantBlock[]): TranscriptItem {
	return {
		kind: "assistant",
		key,
		message: { role: "assistant", content: [], timestamp: 0 },
		blocks,
		streaming: false,
	};
}

describe("mobile command groups", () => {
	it("collects calls within and across messages, keeping their order, original arguments and results", () => {
		const chat = initialChatState("s");
		const calls = [tool("one").call, tool("two").call, tool("three", "done", "powershell").call];
		const result = (id: string) => ({
			role: "toolResult" as const,
			toolName: "bash",
			toolCallId: id,
			timestamp: 0,
			isError: false,
			content: [{ type: "text" as const, text: id }],
		});
		chat.messages = [
			{ role: "assistant", content: calls.slice(0, 2), timestamp: 0 },
			result("two"),
			result("one"),
			{ role: "assistant", content: calls.slice(2), timestamp: 0 },
			result("three"),
		];
		const rows = transcriptRows(buildTranscript(chat));
		expect(rows).toHaveLength(1);
		const group = rows[0];
		expect(group?.kind).toBe("commands");
		if (group?.kind !== "commands") throw new Error("missing group");
		expect(group.commands.map((block) => block.call)).toEqual(calls);
		expect(group.commands.map((block) => block.result?.content)).toEqual(calls.map(({ id }) => result(id).content));
	});

	it.each(["generating", "pending", "running", "interrupted", "error"] as const)(
		"keeps a %s call visible between completed calls",
		(status) => {
			const active = tool("active", status);
			const rows = transcriptRows([assistant("m1", tool("a"), active, tool("b"))]);
			expect(rows).toMatchObject([
				{ kind: "commands", commands: [tool("a")] },
				{ kind: "assistant", block: active },
				{ kind: "commands", commands: [tool("b")] },
			]);
		},
	);

	it("preserves text, thought, file changes, subagents and user messages between commands", () => {
		const blocks: AssistantBlock[] = [
			{ kind: "text", text: "正文" },
			{ kind: "thinking", text: "", live: false, redacted: true },
			tool("file", "done", "edit"),
			{ ...tool("worker"), subagents: [{ id: "a", name: "worker", status: "running", steps: 1 }] },
		];
		const user: TranscriptItem = { kind: "user", key: "m2", timestamp: 0, text: "继续", images: [] };
		const items = [
			assistant("m1", tool("0"), ...blocks.flatMap((block, i) => [block, tool(String(i + 1))])),
			user,
			assistant("m3", tool("5")),
		];
		const rows = transcriptRows(items);
		expect(rows.flatMap((r) => (r.kind === "assistant" ? [r.block] : []))).toEqual(blocks);
		expect(rows.filter((r) => r.kind === "commands")).toHaveLength(6);
		expect(rows.at(-2)).toBe(user);
		expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
	});

	it("keeps the first key as calls finish without modifying previously displayed groups", () => {
		const first = assistant("m4", tool("a"));
		const initial = transcriptRows([first]);
		const updated = transcriptRows([first, assistant("m6", tool("b"))]);
		expect(updated[0]?.key).toBe(initial[0]?.key);
		expect(initial[0]).toMatchObject({ commands: [tool("a")] });
	});
});

describe("commandPreview", () => {
	it("reveals the first line inside a quoted shell command", () => {
		expect(commandPreview('/bin/bash -lc "sed -n 1,5p file"')).toBe("sed -n 1,5p file");
		expect(commandPreview(String.raw`/usr/bin/zsh -c "rg \"file name\" src"`)).toBe('rg "file name" src');
		expect(commandPreview("sh -c 'cat <<EOF\nline\nEOF'")).toBe("cat <<EOF");
	});
	it("leaves bare commands, partial or compound shell invocations and unrelated tools alone", () => {
		for (const command of [
			"",
			"pwd",
			"Get-Item README",
			"bash -lc 'pwd",
			'bash -c "ls" && echo "ok"',
			'bash -c "pwd" extra',
		]) {
			expect(commandPreview(command)).toBe(command);
		}
	});
});
