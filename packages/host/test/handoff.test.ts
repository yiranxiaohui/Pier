import { formatHandoffPrompt } from "@pier/protocol";
import { describe, expect, it } from "vitest";
import { buildHandoffRecord } from "../src/handoff.ts";

const WORKSPACE = "/home/u/project";

function user(text: string, images = 0) {
	return {
		role: "user",
		content: [
			{ type: "text", text },
			...Array.from({ length: images }, () => ({ type: "image", data: "", mimeType: "image/png" })),
		],
		timestamp: 1,
	};
}

function assistant(content: unknown[], extra: Record<string, unknown> = {}) {
	return { role: "assistant", content, timestamp: 2, ...extra };
}

function call(id: string, name: string, args: Record<string, unknown>) {
	return { type: "toolCall", id, name, arguments: args };
}

function result(id: string, text: string, isError = false) {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "tool",
		content: [{ type: "text", text }],
		isError,
		timestamp: 3,
	};
}

describe("buildHandoffRecord", () => {
	it("records the conversation, the changed files, the end of the session and the workspace", () => {
		const record = buildHandoffRecord({
			agent: "Claude Code",
			sessionId: "s-1",
			title: "记住我",
			workspacePath: WORKSPACE,
			messages: [
				user("给登录页加上记住我功能", 1),
				assistant([
					{ type: "thinking", thinking: "secret reasoning" },
					{ type: "text", text: "<thinking>more reasoning</thinking>\n先看看现有实现。" },
					call("r1", "read", { path: `${WORKSPACE}/src/login.ts` }),
					call("r2", "grep", { pattern: "remember", path: "src" }),
				]),
				result("r1", "file content"),
				result("r2", ""),
				assistant([
					{ type: "text", text: "开始修改。" },
					call("e1", "edit", { path: `${WORKSPACE}/src/login.ts`, edits: [] }),
					call("w1", "write", { path: `${WORKSPACE}/src/remember.ts`, content: "x" }),
					call("b1", "bash", { command: "npm test" }),
					call("b2", "bash", { command: "npm run lint" }),
				]),
				result("e1", "ok"),
				result("w1", "ok"),
				result("b1", "FAIL login.test.ts\nexpected true", true),
				assistant([], { stopReason: "error", errorMessage: "429 quota exceeded" }),
			],
			errorMessage: "429 quota exceeded",
			git: {
				repository: true,
				branch: "feat/remember",
				upstream: "origin/feat/remember",
				ahead: 2,
				files: [
					{ path: "src/login.ts", index: " ", worktree: "M" },
					{ path: "src/remember.ts", index: "?", worktree: "?" },
				],
			},
			commits: [
				{
					hash: "abc",
					shortHash: "abc1234",
					subject: "wip",
					authorName: "a",
					authorEmail: "a@b",
					date: "2026-01-01T00:00:00Z",
					parents: [],
					refs: [],
				} as never,
			],
		});
		const body = record.body;
		expect(record).toMatchObject({ turns: 1, shortenedTurns: 0, omittedTurns: 0 });
		expect(body).toContain("你将接手 Claude Code 在这个工作区中的工作");
		expect(body).toContain("- 会话：「记住我」（`s-1`）");
		expect(body).toContain("**用户**：给登录页加上记住我功能\n\n（附带 1 张图片，交接记录中没有包含）");
		expect(body).toContain("**Claude Code**：先看看现有实现。");
		expect(body).not.toContain("reasoning");
		expect(body).toContain("- 查看 `src/login.ts`、`remember · src`");
		expect(body).toContain(
			"- 修改 `src/login.ts`\n- 写入 `src/remember.ts`\n- 运行命令 `npm test`（失败）\n  ```\n  FAIL login.test.ts\n  expected true\n  ```\n- 运行命令 `npm run lint`（未完成）",
		);
		expect(body).toContain("## 这个会话改动过的文件\n\n- `src/login.ts`\n- `src/remember.ts`");
		expect(body).toContain("- Git：分支 `feat/remember`，跟踪 `origin/feat/remember`，领先 2 个提交");
		expect(body).toContain("  - `·M src/login.ts`\n  - `?? src/remember.ts`");
		expect(body).toContain("  - `abc1234` wip");
		expect(body).toContain("- 会话报告的错误：429 quota exceeded");
		expect(body).toContain("- 没有完成的操作：运行命令 `npm run lint`");
		// The end state comes last.
		expect(body.indexOf("## 会话结束时的状态")).toBeGreaterThan(body.indexOf("## 会话记录"));
	});

	it("keeps the first and the latest turns of a long session within the size limit", () => {
		const messages: unknown[] = [];
		for (let i = 1; i <= 60; i++) {
			messages.push(user(`任务 ${i}：${"内容".repeat(400)}`));
			messages.push(
				assistant([
					{ type: "text", text: `回复 ${i}：${"说明".repeat(1500)}` },
					call(`c${i}`, "bash", { command: `step ${i}` }),
				]),
			);
			messages.push(result(`c${i}`, "out ".repeat(400), i % 2 === 0));
		}
		const record = buildHandoffRecord({
			agent: "Codex",
			sessionId: "s",
			messages,
			workspacePath: WORKSPACE,
			maxChars: 20_000,
		});
		expect(record.body.length).toBeLessThanOrEqual(20_000);
		expect(record.turns).toBe(60);
		expect(record.omittedTurns).toBeGreaterThan(0);
		expect(record.body).toContain("### 第 1 轮（摘要）");
		expect(record.body).toMatch(/（第 2–\d+ 轮已省略，共 \d+ 轮）/);
		expect(record.body).toContain("### 第 60 轮\n");
		expect(record.body).toContain("### 第 59 轮\n");
		expect(record.body).toContain("较早的轮次只保留了摘要或已省略");
	});

	it("includes the conversation of an earlier handoff a message carried", () => {
		const earlier = buildHandoffRecord({
			agent: "Codex",
			sessionId: "old",
			messages: [user("最初的需求"), assistant([{ type: "text", text: "做了一半" }])],
			workspacePath: WORKSPACE,
		});
		const record = buildHandoffRecord({
			agent: "pi",
			sessionId: "new",
			messages: [
				user(formatHandoffPrompt({ runtime: "codex", sessionId: "old", title: "最初", body: earlier.body }, "继续")),
				assistant([{ type: "text", text: "好的，继续。" }]),
			],
			workspacePath: WORKSPACE,
		});
		expect(record.body).toContain("> 这条消息带有更早一次交接的记录（来自 Codex 的会话「最初」）：");
		expect(record.body).toContain("> **用户**：最初的需求");
		expect(record.body).toContain("> #### 会话记录");
		expect(record.body).toContain("**用户**：继续");
		// The earlier record's workspace state is out of date.
		expect(record.body.match(/工作区现状/g)).toHaveLength(1);
	});

	it("describes a session without messages", () => {
		const record = buildHandoffRecord({ agent: "pi", sessionId: "s", messages: [], workspacePath: WORKSPACE });
		expect(record.turns).toBe(0);
		expect(record.body).toContain("（没有对话）");
		expect(record.body).toContain("- 会话中还没有对话");
	});
});
