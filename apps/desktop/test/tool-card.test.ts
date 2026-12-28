import type { ToolBlock } from "@pier/chat-state";
import type { SubagentInfo } from "@pier/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SubagentScopeContext } from "../src/components/SubagentCard.tsx";
import { ToolCard } from "../src/components/ToolCard.tsx";
import { toolErrorLine } from "../src/lib/tool-error.ts";

const call: ToolBlock["call"] = {
	type: "toolCall",
	id: "preview",
	name: "bash",
	arguments: { command: "python preview.py" },
};

describe("tool error summaries", () => {
	it("finds the final exception before the Codex exit status", () => {
		const output = [
			"KeyError: 'RGBA'",
			"Traceback (most recent call last):",
			"    raise OSError(msg) from e",
			"OSError: cannot write mode RGBA as JPEG",
			"",
			"Command exited with code 1",
		].join("\r\n");
		expect(toolErrorLine(output)).toBe("OSError: cannot write mode RGBA as JPEG");
	});

	it("skips stack frames and terminal colors without inventing a message", () => {
		expect(toolErrorLine("\x1b[31mTypeError: invalid argument\x1b[0m\n    at run (demo.js:4:5)")).toBe(
			"TypeError: invalid argument",
		);
		expect(toolErrorLine("找不到文件\n\nCommand exited with code 2")).toBe("找不到文件");
		expect(toolErrorLine("Command exited with code 1\n")).toBe("Command exited with code 1");
		expect(toolErrorLine(" \n\t")).toBe("");
	});
});

describe("desktop tool cards", () => {
	it("shows the same compact failure for live and reloaded tools", () => {
		const content = [{ type: "text" as const, text: "context line\nError: missing file\n" }];
		const tool = { toolCallId: call.id, toolName: call.name };
		const blocks: ToolBlock[] = [
			{ kind: "tool", call, status: "error", execution: { ...tool, status: "error", result: { content } } },
			{
				kind: "tool",
				call,
				status: "error",
				result: { ...tool, role: "toolResult", content, timestamp: 0, isError: true },
			},
		];
		for (const block of blocks) {
			const html = renderToStaticMarkup(createElement(ToolCard, { block }));
			expect(html).toContain('aria-expanded="false"');
			expect(html).toContain("Error: missing file");
			expect(html).toContain("复制错误信息");
			expect(html).not.toContain("context line");
			expect(html).not.toContain("tool-body");
		}
	});

	it("collapses successful edits but keeps commands visible while running or awaiting approval", () => {
		const edit: ToolBlock = {
			kind: "tool",
			call: { ...call, name: "edit", arguments: { path: "art.py" } },
			status: "done",
		};
		const done = renderToStaticMarkup(createElement(ToolCard, { block: edit }));
		expect(done).toContain("art.py");
		expect(done).toContain('aria-expanded="false"');
		const block: ToolBlock = { kind: "tool", call, status: "running" };
		const running = renderToStaticMarkup(createElement(ToolCard, { block }));
		expect(running).toContain('aria-expanded="true"');
		expect(running).toContain("tool-command");
		const approval = { id: "ask", kind: "approval" as const, sessionId: "chat", title: "确认执行", createdAt: "" };
		const pending = renderToStaticMarkup(createElement(ToolCard, { block: { ...block, status: "pending" }, approval }));
		expect(pending).toContain("等待审批");
		expect(pending).toContain("tool-command");
	});

	it("shows child conversations from a wait_agent card", () => {
		const subagent: SubagentInfo = {
			id: "child",
			name: "reader",
			status: "running",
			steps: 1,
			stoppable: true,
			transcript: true,
			revision: 1,
		};
		const block: ToolBlock = {
			kind: "tool",
			call: { ...call, name: "wait_agent", arguments: {} },
			status: "running",
		};
		const html = renderToStaticMarkup(
			createElement(
				SubagentScopeContext.Provider,
				{ value: { sessionId: "session", subagents: [subagent], openSubagent: () => {} } },
				createElement(ToolCard, { block }),
			),
		);
		expect(html).toContain("1 个 Subagent");
		expect(html).toContain("相关 Subagent");
		expect(html).toContain("reader");
		expect(html).toContain('title="查看 Subagent 的对话"');
	});
});
