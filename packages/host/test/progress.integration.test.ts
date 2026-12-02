import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PierClient } from "@pier/client";
import type { EventFrame, ProgressEntry, SessionProgressState, WorkspaceInfo } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodexRuntime } from "../src/codex/codex-runtime.ts";
import { FakeClaude, streamText } from "./fake-claude.ts";
import { fauxAssistantMessage, Recorder, startTestHost, type TestHost } from "./helpers.ts";

const FAKE_CODEX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-codex-app-server.mjs");

function progressOf(frame: EventFrame): SessionProgressState | undefined {
	return frame.event.type === "session.progress" ? (frame.event.progress as SessionProgressState) : undefined;
}

function entryOf(frame: EventFrame): ProgressEntry | undefined {
	return frame.event.type === "session.progress" ? (frame.event.entry as ProgressEntry | undefined) : undefined;
}

/** Subscribe to a new session of `runtime`. */
async function newSession(client: PierClient, workspace: WorkspaceInfo, runtime?: "claude-code" | "codex") {
	const { session } = await client.request("session.create", {
		workspaceId: workspace.id,
		...(runtime ? { runtime } : {}),
	});
	const rec = new Recorder();
	await client.subscribe(session.id, rec.handler, { workspaceId: workspace.id });
	await rec.waitForType("session.snapshot");
	return { session, rec };
}

/** Send prompts one after another, each once the previous run ended. */
async function promptEach(client: PierClient, sessionId: string, rec: Recorder, texts: string[]): Promise<void> {
	for (const text of texts) {
		const from = rec.mark();
		await client.request("session.prompt", { sessionId, text });
		await rec.waitForType("agent_settled", from);
	}
}

describe("progress updates (pi)", () => {
	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;

	beforeEach(async () => {
		t = await startTestHost();
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir })).workspace;
	});
	afterEach(() => t.close());

	it("are off by default and saved in Pier's config", async () => {
		expect(await client.request("progress.get", {})).toEqual({ enabled: false, everySteps: 10 });
		expect(await client.request("progress.set", { enabled: true })).toEqual({ enabled: true, everySteps: 10 });
		expect(await client.request("progress.set", { everySteps: 4 })).toEqual({ enabled: true, everySteps: 4 });
		expect(await client.request("progress.get", {})).toEqual({ enabled: true, everySteps: 4 });
		const config = JSON.parse(readFileSync(join(t.root, "pier", "config.json"), "utf8"));
		expect(config.progressUpdates).toEqual({ enabled: true, everySteps: 4 });
		await expect(client.request("progress.set", { everySteps: 2 })).rejects.toThrow();
		await expect(client.request("progress.set", { everySteps: 101 })).rejects.toThrow();
	});

	it("make no extra request while off", async () => {
		t.faux.setResponses(["One.", "Two.", "Three.", "Unused"].map((text) => fauxAssistantMessage(text)));
		const { session, rec } = await newSession(client, workspace);
		await promptEach(client, session.id, rec, ["a", "b", "c"]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(t.faux.getPendingResponseCount()).toBe(1);
		expect(rec.types()).not.toContain("session.progress");
		expect((await client.request("session.snapshot", { sessionId: session.id })).progress).toBeUndefined();
	});

	it("write an update every few agent steps, apart from the session", async () => {
		await client.request("progress.set", { enabled: true, everySteps: 3 });
		const seen: Array<{ messages: unknown[] }> = [];
		t.faux.setResponses([
			fauxAssistantMessage("Looked at the build."),
			fauxAssistantMessage("Found the broken import."),
			fauxAssistantMessage("Fixed it; the tests pass."),
			(context) => {
				seen.push(context);
				return fauxAssistantMessage("修好了构建\n\n- 找到并修好了坏掉的导入\n- 测试全部通过");
			},
		]);
		const { session, rec } = await newSession(client, workspace);
		await promptEach(client, session.id, rec, ["check the build", "find the cause", "fix it"]);
		const written = await rec.waitFor((f) => entryOf(f) !== undefined);
		expect(progressOf(written)).toEqual({ count: 1 });
		expect(entryOf(written)).toMatchObject({
			title: "修好了构建",
			body: "- 找到并修好了坏掉的导入\n- 测试全部通过",
			steps: 3,
		});
		// The host said it was writing one first.
		const before = rec.frames.slice(0, rec.frames.indexOf(written));
		expect(before.some((f) => progressOf(f)?.writing === true)).toBe(true);

		// One request with the instructions and the excerpt, without the session's context or tools.
		expect(seen).toHaveLength(1);
		const [system, ask] = (seen[0]?.messages ?? []) as Array<{ role: string; content: unknown }>;
		expect(seen[0]?.messages).toHaveLength(2);
		expect(system?.role).toBe("system");
		expect(JSON.stringify(system?.content)).toContain("progress updates");
		expect(ask?.role).toBe("user");
		const request = JSON.stringify(ask?.content);
		expect(request).toContain("[User] check the build");
		expect(request).toContain("[Agent] Fixed it; the tests pass.");

		// The session did not record it; the snapshot and the list have it.
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(snapshot.progress).toEqual({ count: 1 });
		expect(JSON.stringify(snapshot.messages)).not.toContain("修好了构建");
		const list = await client.request("progress.list", { sessionId: session.id });
		expect(list).toMatchObject({ count: 1, entries: [{ title: "修好了构建", steps: 3 }] });

		// The next update starts after the conversation the first one covered.
		const next: typeof seen = [];
		t.faux.setResponses([
			fauxAssistantMessage("Added a test."),
			fauxAssistantMessage("Pushed the branch."),
			fauxAssistantMessage("Opened the PR."),
			(context) => {
				next.push(context);
				return fauxAssistantMessage("PR 已开\n\n加了测试并推送了分支。");
			},
		]);
		const from = rec.mark();
		await promptEach(client, session.id, rec, ["add a test", "push", "open a PR"]);
		await rec.waitFor((f) => entryOf(f) !== undefined, from);
		const second = JSON.stringify(next[0]?.messages[1]);
		expect(second).toContain("<previous_update>\\n修好了构建");
		expect(second).toContain("[User] add a test");
		expect(second).not.toContain("[User] check the build");
		expect((await client.request("progress.list", { sessionId: session.id })).entries.map((e) => e.title)).toEqual([
			"修好了构建",
			"PR 已开",
		]);
	});

	it("report a failed update and try again after as many steps", async () => {
		await client.request("progress.set", { enabled: true, everySteps: 3 });
		t.faux.setResponses([
			...["1", "2", "3"].map((text) => fauxAssistantMessage(text)),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "rate limited" }),
		]);
		const { session, rec } = await newSession(client, workspace);
		await promptEach(client, session.id, rec, ["a", "b", "c"]);
		const failed = await rec.waitFor((f) => progressOf(f)?.error !== undefined);
		expect(progressOf(failed)).toEqual({ count: 0, error: "rate limited" });
		expect((await client.request("session.snapshot", { sessionId: session.id })).progress).toEqual({
			count: 0,
			error: "rate limited",
		});

		// Not at the next step: after three more.
		t.faux.setResponses([
			...["4", "5", "6"].map((text) => fauxAssistantMessage(text)),
			fauxAssistantMessage("Back on track\n\nSix steps done."),
		]);
		const from = rec.mark();
		await promptEach(client, session.id, rec, ["d"]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(t.faux.getPendingResponseCount()).toBe(3);
		await promptEach(client, session.id, rec, ["e", "f"]);
		const written = await rec.waitFor((f) => entryOf(f) !== undefined, from);
		expect(entryOf(written)?.title).toBe("Back on track");
		expect(progressOf(written)).toEqual({ count: 1 });
	});

	it("write one at the end of a run that took a few steps", async () => {
		await client.request("progress.set", { enabled: true, everySteps: 10 });
		t.faux.setResponses([
			...["1", "2"].map((text) => fauxAssistantMessage(text)),
			fauxAssistantMessage("Never written"),
		]);
		const { session, rec } = await newSession(client, workspace);
		await promptEach(client, session.id, rec, ["a", "b"]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		// Two short replies wait for more.
		expect(t.faux.getPendingResponseCount()).toBe(1);
		t.faux.setResponses([fauxAssistantMessage("3"), fauxAssistantMessage("Three replies\n\nAll short.")]);
		await promptEach(client, session.id, rec, ["c"]);
		const written = await rec.waitFor((f) => entryOf(f) !== undefined);
		expect(entryOf(written)).toMatchObject({ title: "Three replies", steps: 3 });
	});

	it("forget a deleted session's updates", async () => {
		await client.request("progress.set", { enabled: true, everySteps: 3 });
		t.faux.setResponses([
			...["1", "2", "3"].map((text) => fauxAssistantMessage(text)),
			fauxAssistantMessage("Done\n\nThree steps."),
		]);
		const { session, rec } = await newSession(client, workspace);
		await promptEach(client, session.id, rec, ["a", "b", "c"]);
		await rec.waitFor((f) => entryOf(f) !== undefined);
		const dir = join(t.root, "pier", "progress");
		expect(readdirSync(dir)).toEqual([`${session.id}.json`]);
		await client.request("session.delete", { workspaceId: workspace.id, sessionId: session.id, force: true });
		expect(existsSync(join(dir, `${session.id}.json`))).toBe(false);
		expect(await client.request("progress.list", { sessionId: session.id })).toEqual({ count: 0, entries: [] });
	});
});

describe("progress updates (Claude Code)", () => {
	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;
	let fake: FakeClaude;
	let configDir: string;

	beforeEach(async () => {
		configDir = mkdtempSync(join(tmpdir(), "pier-claude-"));
		fake = new FakeClaude(configDir);
		fake.responder = async function* (ctx) {
			yield* streamText(`msg_${ctx.text}`, `reply to ${ctx.text}`);
		};
		t = await startTestHost({
			agents: {
				codex: false,
				claudeCode: {
					executable: "/usr/bin/false",
					configDir,
					sdk: fake.sdk,
					// No process to read the models from.
					catalog: {
						models: [{ provider: "claude-code", id: "default", name: "Default", reasoning: true, input: ["text"] }],
						commands: [],
					},
				},
			},
		});
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir })).workspace;
		await client.request("progress.set", { enabled: true, everySteps: 3 });
	});
	afterEach(async () => {
		await t.close();
		rmSync(configDir, { recursive: true, force: true });
	});

	it("are written by a one-off Claude Code process with its fast model", async () => {
		writeFileSync(
			join(configDir, "settings.json"),
			JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.test" }, hooks: { Stop: [] } }),
		);
		fake.oneShotResponder = () => "Claude progress\n\nDid three things.";
		const { session, rec } = await newSession(client, workspace, "claude-code");
		await promptEach(client, session.id, rec, ["one", "two", "three"]);
		const written = await rec.waitFor((f) => entryOf(f) !== undefined);
		expect(entryOf(written)).toMatchObject({ title: "Claude progress", body: "Did three things.", steps: 3 });

		expect(fake.oneShots).toHaveLength(1);
		const { prompt, options } = fake.oneShots[0] ?? { prompt: "", options: {} };
		expect(options).toMatchObject({
			persistSession: false,
			settingSources: [],
			strictMcpConfig: true,
			tools: [],
			maxTurns: 1,
			model: "haiku",
			thinking: { type: "disabled" },
			settings: { disableAllHooks: true },
		});
		expect(String(options.systemPrompt)).toContain("progress updates");
		// The user's endpoint comes along; their hooks do not (no setting sources).
		expect((options.env as Record<string, string>).ANTHROPIC_BASE_URL).toBe("https://example.test");
		expect(prompt).toContain("[User] one");
		expect(prompt).toContain("[Agent] reply to three");
		// The session's own process only answered the prompts.
		expect(fake.calls).toEqual(["one", "two", "three"]);
		expect(fake.options).toHaveLength(1);
	});

	it("use the session's model once the fast model fails where it works", async () => {
		fake.oneShotResponder = (_prompt, options) => {
			if (options.model === "haiku") throw new Error("model haiku is not available");
			return "Fallback\n\nWritten with the session's model.";
		};
		const { session, rec } = await newSession(client, workspace, "claude-code");
		await promptEach(client, session.id, rec, ["one", "two", "three"]);
		const first = await rec.waitFor((f) => entryOf(f) !== undefined);
		expect(entryOf(first)?.title).toBe("Fallback");
		expect(fake.oneShots.map((o) => o.options.model)).toEqual(["haiku", "claude-test"]);

		const from = rec.mark();
		await promptEach(client, session.id, rec, ["four", "five", "six"]);
		await rec.waitFor((f) => entryOf(f) !== undefined, from);
		expect(fake.oneShots.map((o) => o.options.model)).toEqual(["haiku", "claude-test", "claude-test"]);
	});

	it("report Claude Code's error", async () => {
		fake.oneShotResponder = () => {
			throw new Error("Not logged in");
		};
		const { session, rec } = await newSession(client, workspace, "claude-code");
		await promptEach(client, session.id, rec, ["one", "two", "three"]);
		const failed = await rec.waitFor((f) => progressOf(f)?.error !== undefined);
		expect(progressOf(failed)).toEqual({ count: 0, error: "Not logged in" });
		// Both models were tried.
		expect(fake.oneShots).toHaveLength(2);
	});
});

describe("progress updates (Codex)", () => {
	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;
	let codexDir: string;

	beforeEach(async () => {
		codexDir = mkdtempSync(join(tmpdir(), "pier-codex-"));
		t = await startTestHost({
			agents: {
				claudeCode: false,
				codex: { executable: process.execPath, args: [FAKE_CODEX], env: { ...process.env, FAKE_CODEX_DIR: codexDir } },
			},
		});
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir })).workspace;
		await client.request("progress.set", { enabled: true, everySteps: 3 });
	});
	afterEach(async () => {
		await t.close();
		rmSync(codexDir, { recursive: true, force: true });
	});

	it("are written in an ephemeral, read-only thread of their own", async () => {
		const { session, rec } = await newSession(client, workspace, "codex");
		await promptEach(client, session.id, rec, ["one", "two", "three"]);
		const written = await rec.waitFor((f) => entryOf(f) !== undefined);
		expect(entryOf(written)).toMatchObject({ title: "Fake progress title", body: "Did the fake work.", steps: 3 });

		const server = (t.host.pool.runtime("codex") as CodexRuntime).server();
		type Start = {
			threadId: string;
			ephemeral: boolean;
			start: Record<string, unknown>;
			loaded: boolean;
			turn: unknown;
		};
		const starts = async () => (await server.request("fake/threadStarts", {})) as Start[];
		const side = (await starts()).find((s) => s.ephemeral);
		expect(side?.start).toMatchObject({
			ephemeral: true,
			approvalPolicy: "never",
			sandbox: "read-only",
			model: "gpt-test",
		});
		expect(String(side?.start.developerInstructions)).toContain("progress updates");
		expect(side?.start).not.toHaveProperty("baseInstructions");
		expect(side?.turn).toMatchObject({
			effort: "low",
			approvalPolicy: "never",
			sandboxPolicy: { type: "readOnly", networkAccess: false },
		});
		expect(JSON.stringify(side?.turn)).toContain("[User] one");
		// Dropped afterwards, and never among the workspace's sessions.
		await expect.poll(async () => (await starts()).find((s) => s.ephemeral)?.loaded).toBe(false);
		const { sessions } = await client.request("session.list", { workspaceId: workspace.id });
		expect(sessions.map((s) => s.id)).toEqual([session.id]);
	});
});
