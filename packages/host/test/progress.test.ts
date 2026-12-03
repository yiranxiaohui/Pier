import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProgressEntry } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readClaudeUserSettings } from "../src/claude/one-shot.ts";
import { MAX_PROGRESS_ENTRIES, ProgressStore } from "../src/progress-store.ts";
import { PROGRESS_SYSTEM_PROMPT, parseProgress, progressRequest } from "../src/runtimes/progress.ts";

const user = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp });
const reply = (text: string, timestamp: number, calls: Array<{ name: string; arguments: object }> = []) => ({
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "secret thoughts" },
		{ type: "text", text },
		...calls.map((call, i) => ({ type: "toolCall", id: `call_${timestamp}_${i}`, ...call })),
	],
	stopReason: calls.length ? "toolUse" : "stop",
	timestamp,
});
const result = (toolName: string, text: string, timestamp: number, isError = false) => ({
	role: "toolResult",
	toolCallId: `call_${timestamp}`,
	toolName,
	content: [{ type: "text", text }],
	isError,
	timestamp,
});

describe("progress requests", () => {
	it("needs a reply of the agent since the last update", () => {
		expect(progressRequest([], undefined)).toBeUndefined();
		expect(progressRequest([user("Fix the build", 1)], undefined)).toBeUndefined();
		expect(progressRequest([user("Fix the build", 1), reply("On it.", 2)], 2)).toBeUndefined();
	});

	it("quotes the work since the last update, with the task and the previous update", () => {
		const messages = [
			user("Make the regression suite pass on the new core", 1),
			reply("Starting with the unit tests.", 2),
			user("Also check the TB timing", 3),
			reply("Running the tests.", 4, [{ name: "bash", arguments: { command: "make test" } }]),
			result("bash", "9 passed, 1 failed: f2b", 5),
			result("bash", "Error: timeout after 2 ms", 6, true),
			{ role: "custom", content: "ignored", timestamp: 7 },
		];
		const request = progressRequest(messages, 2, { title: "Unit tests started", body: "Ran the first two." });
		expect(request?.system).toBe(PROGRESS_SYSTEM_PROMPT);
		expect(request?.until).toBe(7);
		const prompt = request?.prompt ?? "";
		// The request the conversation started with, which the excerpt no longer covers.
		expect(prompt).toContain("<task>\nThe conversation started with this request:\nMake the regression suite pass");
		expect(prompt).toContain("<previous_update>\nUnit tests started\n\nRan the first two.\n</previous_update>");
		expect(prompt).toContain("[User] Also check the TB timing");
		expect(prompt).toContain('[Agent calls bash] {"command":"make test"}');
		expect(prompt).toContain("[Tool result bash] 9 passed, 1 failed: f2b");
		expect(prompt).toContain("[Tool error bash] Error: timeout after 2 ms");
		// Older messages, thinking and other message kinds stay out.
		expect(prompt).not.toContain("Starting with the unit tests.");
		expect(prompt).not.toContain("secret thoughts");
		expect(prompt).not.toContain("ignored");
	});

	it("says when it is the first update and leaves the task in the excerpt", () => {
		const prompt = progressRequest([user("Fix the build", 1), reply("Fixed it.", 2)], undefined)?.prompt ?? "";
		expect(prompt).toContain("This is the first progress update of the conversation.");
		expect(prompt).not.toContain("<task>");
		expect(prompt).toContain("[User] Fix the build\n\n[Agent] Fixed it.");
	});

	it("keeps the newest steps within its budget", () => {
		const messages: object[] = [user("First request", 1)];
		for (let i = 0; i < 40; i++) messages.push(reply(`Step ${i} ${"x".repeat(2500)}`, 10 + i));
		const prompt = progressRequest(messages, undefined)?.prompt ?? "";
		expect(prompt).toContain("[… earlier steps left out …]");
		expect(prompt).toContain("Step 39");
		expect(prompt).not.toContain("Step 0 ");
		// The request it started with is kept apart from the excerpt.
		expect(prompt).toContain("<task>\nThe conversation started with this request:\nFirst request");
		// Long parts are shortened.
		expect(prompt).toContain("x…");
		expect(prompt.length).toBeLessThan(20_000);
	});

	it("reports a reply that failed", () => {
		const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: "rate limited", timestamp: 2 };
		const prompt = progressRequest([user("Go", 1), failed], undefined)?.prompt ?? "";
		expect(prompt).toContain("[Agent stopped with an error] rate limited");
	});
});

describe("progress answers", () => {
	it("splits the title from the body", () => {
		expect(parseProgress("单元测试 9/9 全过\n\n- F2b 已修好\n- 下一步：全量回归")).toEqual({
			title: "单元测试 9/9 全过",
			body: "- F2b 已修好\n- 下一步：全量回归",
		});
	});

	it("drops labels, Markdown marks, quotes, thinking and a wrapping code fence", () => {
		expect(parseProgress("## 标题：「F2b 是 TB 的问题」。\n\nTB 判据有缺陷。")).toEqual({
			title: "F2b 是 TB 的问题",
			body: "TB 判据有缺陷。",
		});
		expect(parseProgress("<thinking>hmm</thinking>**Tests pass**\nAll 685 unit tests pass.")).toEqual({
			title: "Tests pass",
			body: "All 685 unit tests pass.",
		});
		expect(parseProgress("```markdown\nRegression running\n\n3 of 128 done.\n```")).toEqual({
			title: "Regression running",
			body: "3 of 128 done.",
		});
		expect(parseProgress("Title: Done\nBody: Shipped it.")).toEqual({ title: "Done", body: "Shipped it." });
	});

	it("keeps a title on its own and ignores empty answers", () => {
		expect(parseProgress("Only a title")).toEqual({ title: "Only a title", body: "" });
		expect(parseProgress("  \n ")).toBeUndefined();
		expect(parseProgress(undefined)).toBeUndefined();
		expect(parseProgress(`${"长".repeat(200)}\nbody`)?.title).toHaveLength(80);
	});
});

describe("progress store", () => {
	let dir: string;
	const entry = (id: string): ProgressEntry => ({
		id,
		createdAt: "2026-12-01T13:20:00.000Z",
		title: `Title ${id}`,
		body: `Body ${id}`,
		steps: 10,
	});

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pier-progress-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("keeps each session's updates and where the next one starts", () => {
		const store = new ProgressStore(dir);
		expect(store.state("a")).toEqual({ count: 0 });
		expect(store.list("a")).toEqual([]);
		store.append("a", entry("1"), 100);
		store.append("a", entry("2"), 200);
		store.append("b", entry("3"), 50);
		expect(store.state("a")).toEqual({ count: 2, latest: entry("2"), until: 200 });
		// Read back from the files by another store.
		const again = new ProgressStore(dir);
		expect(again.list("a").map((e) => e.id)).toEqual(["1", "2"]);
		expect(again.state("b")).toEqual({ count: 1, latest: entry("3"), until: 50 });
		again.delete("a");
		expect(again.list("a")).toEqual([]);
		expect(existsSync(join(dir, "a.json"))).toBe(false);
	});

	it("stores ids that are not file names under a hash, and keeps the newest updates", () => {
		const store = new ProgressStore(dir);
		store.append("../../etc/passwd", entry("1"), 1);
		const files = readdirSync(dir);
		expect(files).toHaveLength(1);
		expect(files[0]).toMatch(/^[0-9a-f]{64}\.json$/);
		expect(store.list("../../etc/passwd")).toHaveLength(1);
		for (let i = 0; i < MAX_PROGRESS_ENTRIES + 5; i++) store.append("long", entry(String(i)), i);
		const kept = store.list("long");
		expect(kept).toHaveLength(MAX_PROGRESS_ENTRIES);
		expect(kept[0]?.id).toBe("5");
	});

	it("ignores a damaged file", () => {
		writeFileSync(join(dir, "a.json"), "{ not json");
		const logged: string[] = [];
		const store = new ProgressStore(dir, (message) => logged.push(message));
		expect(store.list("a")).toEqual([]);
		expect(logged[0]).toContain("ignoring unreadable");
	});
});

describe("Claude Code user settings for one-off requests", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pier-claude-settings-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("takes the string values of `env` and the API key helper", () => {
		expect(readClaudeUserSettings(dir)).toEqual({});
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				env: { ANTHROPIC_BASE_URL: "https://example.test", ANTHROPIC_DEFAULT_HAIKU_MODEL: "fast-1", BAD: 1 },
				apiKeyHelper: "~/bin/key",
				hooks: { Stop: [] },
			}),
		);
		expect(readClaudeUserSettings(dir)).toEqual({
			env: { ANTHROPIC_BASE_URL: "https://example.test", ANTHROPIC_DEFAULT_HAIKU_MODEL: "fast-1" },
			apiKeyHelper: "~/bin/key",
		});
	});
});
