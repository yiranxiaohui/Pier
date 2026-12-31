import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	applySnapshot,
	buildTranscript,
	ChatController,
	type ChatState,
	initialChatState,
	isWaitingForModel,
	reduceChat,
	resolveSlash,
	runBuiltin,
	type SlashActions,
	sessionUsage,
	subagentList,
	waitingForModelLabel,
} from "@pier/chat-state";
import type { PierClient } from "@pier/client";
import type { AccountLine, SessionSummary, WorkspaceInfo } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexRuntime } from "../src/codex/codex-runtime.ts";
import { SessionArchiveStore } from "../src/session-archive.ts";
import { messageText, samplePiSession } from "./handoff-fixtures.ts";
import { deferred, fauxAssistantMessage, Recorder, startTestHost, type TestHost } from "./helpers.ts";

const FAKE_SERVER = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-codex-app-server.mjs");

describe("Codex runtime", () => {
	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;
	let codexDir: string;
	let accountLines: AccountLine[];

	beforeEach(async () => {
		codexDir = mkdtempSync(join(tmpdir(), "pier-codex-"));
		accountLines = [{ id: "test", name: "test", url: "http://127.0.0.1" }];
		t = await startTestHost({
			accountLines,
			agents: {
				claudeCode: false,
				codex: {
					executable: process.execPath,
					args: [FAKE_SERVER],
					env: { ...process.env, FAKE_CODEX_DIR: codexDir, CODEX_HOME: codexDir },
				},
			},
		});
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir })).workspace;
	});
	afterEach(async () => {
		await t.close();
		rmSync(codexDir, { recursive: true, force: true });
	});

	function runtime(): CodexRuntime {
		return t.host.pool.runtime("codex") as CodexRuntime;
	}

	it("changes Fast mode through slash commands without a model turn and persists it across reopen", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const errors: string[] = [];
		const controller = new ChatController(client, session, {
			onChange() {},
			onReplaced() {},
			onSettled() {},
			onError: (message) => errors.push(message),
		});
		await controller.start();
		const list = await controller.loadCommands();
		expect(controller.chat.speed).toBe("standard");
		const notices: string[] = [];
		const actions: SlashActions = {
			newSession: () => false,
			fork: () => false,
			notify: (_level, message) => notices.push(message),
		};
		const command = resolveSlash("/fast", list.commands, list.known, "codex");
		expect(command).toEqual({ kind: "builtin", name: "fast", args: "" });
		expect(await runBuiltin(controller, "fast", "", actions)).toEqual({ kind: "done" });
		expect(controller.chat.speed).toBe("fast");
		expect(controller.chat.thinkingLevel).toBe("medium");
		expect(controller.chat.messages).toEqual([]);
		expect(await runtime().server().request("fake/lastTurn", { threadId: session.id })).toBeNull();
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(applySnapshot(initialChatState(session.id), snapshot).speed).toBe("fast");
		await controller.dispose();
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "hello" });
		await rec.waitForType("agent_settled");
		expect(await runtime().server().request("fake/lastTurn", { threadId: session.id })).toMatchObject({
			serviceTier: "priority",
			effort: "medium",
		});
		const { points } = await client.request("session.forkPoints", { sessionId: session.id });
		const forked = await client.request("session.fork", {
			sessionId: session.id,
			entryId: points[0]?.entryId ?? "",
			position: "at",
		});
		expect((await client.request("session.snapshot", { sessionId: forked.session.id })).fastMode).toBe(true);
		await client.request("fast.set", { sessionId: session.id, enabled: false });
		await expect.poll(() => state().speed).toBe("standard");
		const from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "standard speed" });
		await rec.waitForType("agent_settled", from);
		expect(await runtime().server().request("fake/lastTurn", { threadId: session.id })).toMatchObject({
			serviceTier: null,
		});
		await client.request("fast.set", { sessionId: session.id, enabled: true });
		await client.request("session.close", { sessionId: session.id });
		await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		expect((await client.request("session.snapshot", { sessionId: session.id })).fastMode).toBe(true);
		expect(errors).toEqual([]);
		expect(notices).toEqual(["当前速度：Fast"]);
		await client.request("fast.set", { sessionId: session.id, enabled: false });
		await client.request("session.close", { sessionId: session.id });
		await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		expect((await client.request("session.snapshot", { sessionId: session.id })).fastMode).toBe(false);
	});

	it("persists Ultrafast distinctly from Fast and clears it when switching to an unsupported model", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const sessionId = session.id;
		const { rec, state } = await open(session);
		expect(state().model?.supportsUltrafast).toBe(true);
		await client.request("speed.set", { sessionId, speed: "ultrafast" });
		await expect.poll(() => state().speed).toBe("ultrafast");
		expect(await runtime().server().request("fake/lastTurn", { threadId: sessionId })).toBeNull();
		await client.request("session.prompt", { sessionId, text: "hello" });
		await rec.waitForType("agent_settled");
		expect(await runtime().server().request("fake/lastTurn", { threadId: sessionId })).toMatchObject({
			serviceTier: "ultrafast",
			effort: "medium",
		});
		const { points } = await client.request("session.forkPoints", { sessionId });
		const fork = await client.request("session.fork", { sessionId, entryId: points[0]?.entryId ?? "", position: "at" });
		expect(await client.request("session.snapshot", { sessionId: fork.session.id })).toMatchObject({
			speed: "ultrafast",
			fastMode: true,
		});
		await client.request("session.close", { sessionId });
		await client.request("session.open", { workspaceId: workspace.id, sessionId });
		expect((await client.request("session.snapshot", { sessionId })).speed).toBe("ultrafast");

		await runtime().server().request("fake/rejectSettings", { threadId: sessionId });
		const mini = { sessionId, provider: "codex", modelId: "gpt-mini" };
		await expect(client.request("model.set", mini)).rejects.toThrow("Fast mode unavailable");
		expect(await client.request("session.snapshot", { sessionId })).toMatchObject({
			speed: "ultrafast",
			model: { id: "gpt-test" },
		});
		await client.request("model.set", mini);
		await expect(client.request("speed.set", { sessionId, speed: "ultrafast" })).rejects.toMatchObject({
			code: "UNSUPPORTED",
		});
		expect(await client.request("session.snapshot", { sessionId })).toMatchObject({
			speed: "standard",
			fastMode: false,
		});
	});

	it("applies Fast changes to the next queued turn and preserves state when Codex rejects the change", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "wait here" });
		await rec.waitForType("agent_start");
		await client.request("session.followUp", { sessionId: session.id, text: "next at Fast" });
		expect(await client.request("fast.set", { sessionId: session.id })).toEqual({ enabled: true });
		expect(
			await runtime().server().request<Record<string, unknown>>("fake/lastTurn", { threadId: session.id }),
		).not.toHaveProperty("serviceTier", "priority");
		await runtime().server().request("fake/rejectSettings", { threadId: session.id });
		await expect(client.request("fast.set", { sessionId: session.id, enabled: false })).rejects.toThrow(
			"Fast mode unavailable",
		);
		expect((await client.request("session.snapshot", { sessionId: session.id })).fastMode).toBe(true);
		await client.request("session.steer", { sessionId: session.id, text: "continue" });
		await rec.waitFor(
			(frame) =>
				frame.event.type === "message_end" && JSON.stringify(frame.event.message).includes("Reply to next at Fast"),
		);
		await expect.poll(() => state().runState).toBe("idle");
		expect(await runtime().server().request("fake/lastTurn", { threadId: session.id })).toMatchObject({
			serviceTier: "priority",
		});
		expect(await client.request("fast.set", { sessionId: session.id })).toEqual({ enabled: false });
	});

	it("predicts the next prompt on an ephemeral prediction fork (1.76)", async () => {
		await client.request("suggestions.set", { enabled: true });
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const rec = new Recorder();
		await client.subscribe(session.id, rec.handler, { workspaceId: workspace.id });
		await rec.waitForType("session.snapshot");
		await client.request("session.prompt", { sessionId: session.id, text: "fix the bug" });
		const frame = await rec.waitFor((f) => f.event.type === "session.suggestion" && f.event.text !== undefined);
		expect(frame.event.text).toBe("Next after fix the bug");
		// The fork ran read-only without approvals, thinking less, and was unloaded afterwards.
		const forks = (await runtime().server().request("fake/predictions", {})) as Array<{
			threadId: string;
			loaded: boolean;
			turn: Record<string, unknown>;
		}>;
		expect(forks).toHaveLength(1);
		expect(forks[0]?.turn).toMatchObject({
			effort: "low",
			approvalPolicy: "never",
			sandboxPolicy: { type: "readOnly", networkAccess: false },
		});
		expect(JSON.stringify(forks[0]?.turn.input)).toContain("Pier prompt suggestion");
		await expect
			.poll(async () => ((await runtime().server().request("fake/predictions", {})) as typeof forks)[0]?.loaded)
			.toBe(false);
		// Neither the transcript nor the thread list show the fork.
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(snapshot.suggestion).toBe("Next after fix the bug");
		expect(JSON.stringify(snapshot.messages)).not.toContain("Pier prompt suggestion");
		const { sessions } = await client.request("session.list", { workspaceId: workspace.id });
		expect(sessions.map((s) => s.id)).toEqual([session.id]);

		// The next prompt clears it.
		const from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "Next after fix the bug" });
		expect((await rec.waitForType("session.suggestion", from)).event).toEqual({ type: "session.suggestion" });
	});

	it("rejects Fast mode for other runtimes", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id });
		await expect(client.request("fast.set", { sessionId: session.id })).rejects.toMatchObject({ code: "UNSUPPORTED" });
	});

	it("hands sessions off between pi and Codex (1.81)", async () => {
		const piTexts: string[] = [];
		const userText = (context: { messages: unknown[] }) => {
			const message = (context.messages as Array<{ role: string; content: unknown }>)
				.filter((m) => m.role === "user")
				.at(-1);
			return typeof message?.content === "string"
				? message.content
				: ((message?.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? "").join("");
		};
		t.faux.setResponses([
			fauxAssistantMessage("The parser draft is in src/parse.ts."),
			(context) => {
				piTexts.push(userText(context));
				return fauxAssistantMessage("back on pi");
			},
		]);
		const { session: piSession } = await client.request("session.create", { workspaceId: workspace.id });
		const piOpen = await open(piSession);
		await client.request("session.prompt", { sessionId: piSession.id, text: "draft the parser" });
		await piOpen.rec.waitForType("agent_settled");

		// pi → Codex: Codex gets the record in front of the first message.
		const toCodex = await client.request("session.handoff", {
			workspaceId: workspace.id,
			sessionId: piSession.id,
			runtime: "codex",
			mode: "record",
		});
		expect(toCodex.session).toMatchObject({ runtime: "codex", name: "接续：draft the parser" });
		const codexOpen = await open(toCodex.session);
		await client.request("session.prompt", { sessionId: toCodex.session.id, text: "finish it" });
		await codexOpen.rec.waitForType("agent_settled");
		const turn = (await runtime().server().request("fake/lastTurn", { threadId: toCodex.session.id })) as {
			input: Array<{ type: string; text?: string }>;
		};
		const sent = turn.input.find((i) => i.type === "text")?.text ?? "";
		expect(sent).toMatch(/^<pier-handoff from="pi" session="[^"]+" title="draft the parser">\n/);
		expect(sent).toContain("你将接手 pi 在这个工作区中的工作");
		expect(sent).toContain("**pi**：The parser draft is in src/parse.ts.");
		expect(sent.endsWith("\n\nfinish it")).toBe(true);
		// Clients show what the user wrote, with the record folded.
		const items = buildTranscript(codexOpen.state());
		const first = items.find((item) => item.kind === "user");
		expect(first).toMatchObject({
			kind: "user",
			text: "finish it",
			handoff: { runtime: "pi", title: "draft the parser" },
		});
		const listed = (await client.request("session.list", { workspaceId: workspace.id })).sessions;
		expect(listed.find((s) => s.id === toCodex.session.id)).toMatchObject({ name: "接续：draft the parser" });
		expect(listed.find((s) => s.id === toCodex.session.id)?.firstMessage).not.toContain("pier-handoff");

		// Codex → pi: the earlier record comes along.
		const toPi = await client.request("session.handoff", {
			workspaceId: workspace.id,
			sessionId: toCodex.session.id,
			runtime: "pi",
			mode: "record",
		});
		expect(toPi.session.name).toBe("接续：draft the parser");
		const back = await open(toPi.session);
		await client.request("session.prompt", { sessionId: toPi.session.id, text: "wrap up" });
		await back.rec.waitForType("agent_settled");
		const piText = piTexts[0] ?? "";
		expect(piText).toMatch(/^<pier-handoff from="codex"/);
		expect(piText).toContain("你将接手 Codex 在这个工作区中的工作");
		expect(piText).toContain("更早一次交接的记录（来自 PI 的会话「draft the parser」）");
		expect(piText).toContain("**用户**：finish it");
		expect(piText.endsWith("\n\nwrap up")).toBe(true);
	});

	// Codex runs commands in PowerShell on Windows, so the converted commands differ there.
	it.skipIf(process.platform === "win32")(
		"hands sessions to Codex and back in each agent's own format (1.87)",
		async () => {
			writeFileSync(join(t.workspaceDir, "greeting.txt"), "hi world\n");
			const source = await samplePiSession(t, workspace);
			const toCodex = await client.request("session.handoff", {
				workspaceId: workspace.id,
				sessionId: source.id,
				runtime: "codex",
			});
			expect(toCodex.handoff).toMatchObject({ mode: "native", turns: 2, nativeTurns: 2 });
			expect(toCodex.session).toMatchObject({
				runtime: "codex",
				name: "接续：Fix greeting",
				pendingHandoff: { sessionId: source.id, runtime: "pi", mode: "native" },
			});
			// Codex stores the conversation in its own rollout and shows it as its own turns.
			const rollouts = readdirSync(join(codexDir, "sessions"), { recursive: true }).map(String);
			expect(rollouts.some((file) => file.endsWith(`-${toCodex.session.id}.jsonl`))).toBe(true);
			const codexOpen = await open(toCodex.session);
			const blocks = buildTranscript(codexOpen.state()).flatMap((item) =>
				item.kind === "assistant" ? item.blocks : [],
			);
			const tools = blocks.flatMap((block) => (block.kind === "tool" ? [block.call] : []));
			expect(tools.map((call) => call.name)).toEqual(["bash", "edit", "bash", "bash"]);
			expect(tools[0]?.arguments.command).toBe("/bin/bash -lc 'cat greeting.txt'");
			expect(blocks.some((block) => block.kind === "text" && block.text.includes("`TodoWrite`"))).toBe(true);
			const history = (await runtime().server().request("fake/history", { threadId: toCodex.session.id })) as Array<{
				type: string;
				name?: string;
				arguments?: string;
				input?: string;
			}>;
			expect(
				history.filter((item) => item.type === "function_call").map((item) => JSON.parse(item.arguments ?? "{}").cmd),
			).toEqual(["cat greeting.txt", "npm test", "rg -n -- hello ."]);
			expect(history.find((item) => item.type === "custom_tool_call")).toMatchObject({
				name: "apply_patch",
				input: "*** Begin Patch\n*** Update File: greeting.txt\n@@\n-hello world\n+hi world\n*** End Patch\n",
			});

			await client.request("session.prompt", { sessionId: toCodex.session.id, text: "finish it" });
			await codexOpen.rec.waitForType("agent_settled");
			const turn = (await runtime().server().request("fake/lastTurn", { threadId: toCodex.session.id })) as {
				input: Array<{ type: string; text?: string }>;
			};
			const sent = turn.input.find((i) => i.type === "text")?.text ?? "";
			expect(sent).toMatch(/^<pier-handoff from="pi" session="[^"]+" title="Fix greeting" mode="native">\n/);
			expect(sent).toContain("上面的对话来自 pi 在这个工作区中的会话");
			expect(sent.endsWith("\n\nfinish it")).toBe(true);

			// Codex → pi: pi's own tools replace Codex's commands and patches.
			const contexts: Array<Array<{ role: string; content?: unknown }>> = [];
			t.faux.setResponses([
				(context) => {
					contexts.push(context.messages as Array<{ role: string; content?: unknown }>);
					return fauxAssistantMessage("back on pi");
				},
			]);
			const toPi = await client.request("session.handoff", {
				workspaceId: workspace.id,
				sessionId: toCodex.session.id,
				runtime: "pi",
			});
			expect(toPi.handoff).toMatchObject({ mode: "native", turns: 3, nativeTurns: 3 });
			const back = await open(toPi.session);
			await client.request("session.prompt", { sessionId: toPi.session.id, text: "wrap up" });
			await back.rec.waitForType("agent_settled");
			const seen = (contexts[0] ?? []).filter((m) => m.role !== "system");
			const piCalls = seen.flatMap((m) =>
				m.role === "assistant"
					? ((m.content ?? []) as Array<{ type: string; name?: string; arguments?: Record<string, unknown> }>).filter(
							(p) => p.type === "toolCall",
						)
					: [],
			);
			expect(piCalls.map((c) => [c.name, c.arguments?.command ?? c.arguments?.path])).toEqual([
				["bash", "cat greeting.txt"],
				["edit", join(t.workspaceDir, "greeting.txt")],
				["bash", "npm test"],
				["bash", "rg -n -- hello ."],
			]);
			expect(piCalls[1]?.arguments?.edits).toEqual([{ oldText: "hello world", newText: "hi world" }]);
			// The note of the first handoff stays with the message it went with.
			const prompts = seen.filter((m) => m.role === "user").map(messageText);
			expect(prompts[2]).toMatch(/^<pier-handoff from="pi"[^>]*mode="native">[\s\S]*finish it$/);
			expect(prompts.at(-1)).toMatch(/^<pier-handoff from="codex"[^>]*mode="native">[\s\S]*wrap up$/);
		},
	);

	it("hands off with a record when Codex cannot take the conversation (1.87)", async () => {
		const source = await samplePiSession(t, workspace);
		await runtime().server().request("fake/rejectRollouts", {});
		const { session, handoff } = await client.request("session.handoff", {
			workspaceId: workspace.id,
			sessionId: source.id,
			runtime: "codex",
		});
		expect(handoff).toMatchObject({ mode: "record", turns: 2 });
		expect(handoff.fallbackReason).toContain("no rollout found");
		expect(session.pendingHandoff).toMatchObject({ sessionId: source.id, runtime: "pi" });
		expect(session.pendingHandoff?.mode).toBeUndefined();
		// Nothing of the conversion is left in Codex's sessions.
		const sessions = join(codexDir, "sessions");
		const rollouts = existsSync(sessions) ? readdirSync(sessions, { recursive: true }).map(String) : [];
		expect(rollouts.filter((file) => file.endsWith(".jsonl"))).toEqual([]);
	});

	it("serializes Fast toggles from multiple clients", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		expect(
			await Promise.all([
				client.request("fast.set", { sessionId: session.id }),
				client.request("fast.set", { sessionId: session.id }),
			]),
		).toEqual([{ enabled: true }, { enabled: false }]);
		expect((await client.request("session.snapshot", { sessionId: session.id })).fastMode).toBe(false);
	});

	async function open(session: SessionSummary) {
		let state: ChatState = initialChatState(session.id, session);
		const rec = new Recorder();
		await client.subscribe(
			session.id,
			(frame) => {
				state = reduceChat(state, frame);
				rec.handler(frame);
			},
			{ workspaceId: workspace.id },
		);
		await rec.waitForType("session.snapshot");
		return { rec, state: () => state };
	}

	async function storedThread(turns = 1) {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec } = await open(session);
		for (let i = 1; i <= turns; i++) {
			const from = rec.mark();
			await client.request("session.prompt", {
				sessionId: session.id,
				text: `question ${i}`,
				images: [{ type: "image", mimeType: "image/png", data: "YWJj" }],
			});
			await rec.waitForType("agent_settled", from);
		}
		await client.request("session.close", { sessionId: session.id });
		return session;
	}

	it("opens a Codex Desktop thread read-only and protects the original even from older clients", async () => {
		const session = await storedThread(2);
		const sessionId = session.id;
		const ref = { workspaceId: workspace.id, sessionId };
		writeFileSync(join(codexDir, "config.json"), JSON.stringify({ activeWriter: sessionId }));
		const calls = vi.spyOn(runtime().server(), "request");
		const { state } = await open(session);
		expect(state()).toMatchObject({
			loaded: true,
			session: { id: sessionId, externalWriter: true, messageCount: 4 },
			capabilities: { reload: true, compact: false, rename: false, setModel: false, thinking: false },
		});
		expect(state().session?.archived).toBeUndefined();
		expect(JSON.stringify(state().messages)).toContain("Reply to question 2");
		expect(JSON.stringify(state().messages)).toContain("YWJj");
		expect((await client.request("session.list", { workspaceId: workspace.id })).sessions[0]).toMatchObject({
			id: sessionId,
			externalWriter: true,
		});
		for (const method of ["session.prompt", "session.steer", "session.followUp"] as const) {
			await expect(client.request(method, { sessionId, text: "blocked" })).rejects.toThrow("只读");
		}
		await expect(client.request("session.rename", { sessionId, name: "blocked" })).rejects.toThrow("只读");
		await expect(client.request("session.abort", { sessionId })).rejects.toThrow("只读");
		await expect(client.request("session.compact", { sessionId })).rejects.toThrow("只读");
		await expect(client.request("thinking.set", { sessionId, level: "high" })).rejects.toThrow("只读");
		await expect(client.request("model.set", { sessionId, provider: "codex", modelId: "gpt-mini" })).rejects.toThrow(
			"只读",
		);
		await expect(client.request("speed.set", { sessionId, speed: "fast" })).rejects.toThrow("只读");
		await expect(client.request("contextLimit.set", { sessionId, limit: 90_000 })).rejects.toMatchObject({
			code: "UNSUPPORTED",
		});
		await expect(client.request("session.rewind", { sessionId, entryId: "turn" })).rejects.toMatchObject({
			code: "UNSUPPORTED",
		});
		await expect(client.request("session.archive", { ...ref, archived: true })).rejects.toThrow("只读");
		await expect(client.request("session.delete", { ...ref, force: true })).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await client.request("session.cleanup", { workspaceId: workspace.id, action: "archive" })).toMatchObject({
			sessionIds: [],
			skipped: [{ sessionId, reason: "locked" }],
		});
		expect((await loadedConfig(sessionId)).loaded).toBe(false);
		expect((await client.request("session.snapshot", { sessionId })).messages).toEqual(state().messages);
		await client.request("session.close", { sessionId });
		expect(calls.mock.calls.map(([method]) => method).filter((m) => /^(thread|turn)\//.test(m))).toEqual(
			expect.arrayContaining(["thread/resume", "thread/read", "thread/turns/list"]),
		);
		expect(
			calls.mock.calls.some(([m]) => /^(turn\/|thread\/(unsubscribe|name|archive|revert|compact|settings))/.test(m)),
		).toBe(false);
	});

	it("follows saved turns without retrying the writer, then retries in place for all subscribers", async () => {
		const session = await storedThread(2);
		const sessionId = session.id;
		const config = join(codexDir, "config.json");
		writeFileSync(config, JSON.stringify({ activeWriter: sessionId }));
		const server = runtime().server();
		const calls = vi.spyOn(server, "request");
		const desktop = new ChatController(
			await t.connect(),
			session,
			{
				onChange() {},
				onReplaced() {},
				onSettled() {},
				onError: (message) => {
					throw new Error(message);
				},
			},
			undefined,
			{ preview: true, tail: 2 },
		);
		await desktop.start();
		await expect.poll(() => desktop.chat.loaded).toBe(true);
		expect(desktop.chat.omittedMessages).toBe(2);
		expect(await desktop.loadEarlier()).toBe(true);
		const { rec, state } = await open(session);
		const before = state().epoch;
		const from = rec.mark();
		await server.request("fake/externalTurn", { threadId: sessionId, text: "from Desktop" });
		await rec.waitForType("session.snapshot", from, 8000);
		expect(state().epoch).not.toBe(before);
		expect(state().messages).toHaveLength(6);
		expect(JSON.stringify(state().messages)).toContain("External reply to from Desktop");
		await expect.poll(() => desktop.chat.messages).toEqual(state().messages);
		expect(desktop.hasEarlier).toBe(false);
		expect(calls.mock.calls.filter(([m]) => m === "thread/resume")).toHaveLength(1);
		await desktop.reload();
		expect(desktop.chat.session?.externalWriter).toBe(true);
		expect((await loadedConfig(sessionId)).loaded).toBe(false);
		await server.request("fake/externalTurn", { threadId: sessionId, text: "before release" });
		writeFileSync(config, "{}");
		await desktop.reload();
		expect(desktop.chat.session?.externalWriter).toBeUndefined();
		expect(desktop.chat.capabilities).toMatchObject({ compact: true, reload: false, setModel: true });
		expect(JSON.stringify(desktop.chat.messages)).toContain("External reply to before release");
		await expect.poll(() => state().session?.externalWriter).toBeUndefined();
		expect(state().messages).toHaveLength(8);
		expect(desktop.chat.messages).toEqual(state().messages);
		expect(state().contextInfo?.contextTokens).toBe(30);
		expect((await loadedConfig(sessionId)).loaded).toBe(true);
		await client.request("session.prompt", { sessionId, text: "back in Pier" });
		await rec.waitForType("agent_settled");
		expect(rec.text()).toContain("Reply to back in Pier");
		desktop.dispose();
	});

	it("switches a read-only view to native archive controls when Desktop archives the thread", async () => {
		const session = await storedThread();
		const sessionId = session.id;
		const config = join(codexDir, "config.json");
		writeFileSync(config, JSON.stringify({ activeWriter: sessionId }));
		const { state, rec } = await open(session);
		expect(state().session?.externalWriter).toBe(true);
		writeFileSync(config, "{}");
		await runtime().server().request("thread/archive", { threadId: sessionId });
		const workspaceId = workspace.id;
		await client.request("session.list", { workspaceId });
		await expect.poll(() => state().session?.archived).toBe(true);
		expect(state().session?.externalWriter).toBeUndefined();
		await expect(client.request("session.prompt", { sessionId, text: "blocked" })).rejects.toThrow("已归档");
		await client.request("session.archive", { workspaceId, sessionId, archived: false });
		await client.request("session.prompt", { sessionId, text: "restored" });
		await rec.waitForType("agent_settled");
		expect(rec.text()).toContain("Reply to restored");
	});

	it("keeps the read-only view and releases a newly obtained writer when the retry cannot read history", async () => {
		const session = await storedThread();
		const sessionId = session.id;
		const config = join(codexDir, "config.json");
		writeFileSync(config, JSON.stringify({ activeWriter: sessionId }));
		const { state } = await open(session);
		const server = runtime().server();
		const request = server.request.bind(server);
		let fail = true;
		vi.spyOn(server, "request").mockImplementation(async (method, params) => {
			if (method === "thread/turns/list" && fail) throw new Error("history unavailable");
			return request(method, params);
		});
		writeFileSync(config, "{}");
		await expect(client.request("session.reload", { sessionId })).rejects.toThrow("history unavailable");
		expect((await loadedConfig(sessionId)).loaded).toBe(false);
		expect(state().session?.externalWriter).toBe(true);
		expect(state().messages).toHaveLength(2);
		fail = false;
		await client.request("session.reload", { sessionId });
		await expect.poll(() => state().session?.externalWriter).toBeUndefined();
	});

	it("preserves unrelated resume failures instead of opening read-only", async () => {
		const { id: sessionId } = await storedThread();
		const server = runtime().server();
		const request = server.request.bind(server);
		const calls = vi.spyOn(server, "request").mockImplementation(async (method, params) => {
			if (method === "thread/resume") throw new Error("provider unavailable");
			return request(method, params);
		});
		await expect(client.request("session.open", { workspaceId: workspace.id, sessionId })).rejects.toThrow(
			"provider unavailable",
		);
		expect(calls.mock.calls.some(([method]) => method === "thread/read")).toBe(false);
	});

	it("follows native archive changes on refresh, even for open chats with legacy Pier markers", async () => {
		const { id: sessionId, path } = await storedThread();
		const ref = { workspaceId: workspace.id, sessionId };
		const server = runtime().server();
		const listed = async () => (await client.request("session.list", { workspaceId: workspace.id })).sessions[0];
		const marker = vi.spyOn(SessionArchiveStore.prototype, "has").mockImplementation((id) => id === sessionId);
		try {
			expect((await listed())?.archived).toBeUndefined();
			await server.request("thread/archive", { threadId: sessionId });
			const archived = await listed();
			expect(archived).toMatchObject({ id: sessionId, archived: true, active: false });
			expect(archived?.path).toContain("archived_sessions");
			expect((await client.request("session.open", ref)).session.archived).toBe(true);
			expect((await loadedConfig(sessionId)).loaded).toBe(false);
			const snapshot = await client.request("session.snapshot", { sessionId });
			expect(snapshot.session.archived).toBe(true);
			expect(snapshot.messages).toHaveLength(2);
			await expect(client.request("session.prompt", { sessionId, text: "blocked" })).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await server.request("thread/unarchive", { threadId: sessionId });
			expect((await listed())?.archived).toBeUndefined();
			const restored = await client.request("session.snapshot", { sessionId });
			expect(restored.session.archived).toBeUndefined();
			expect(restored.session.path).toBe(path);
			expect(restored.messages).toEqual(snapshot.messages);
			await server.request("thread/archive", { threadId: sessionId });
			expect(await listed()).toMatchObject({ archived: true, active: true, path: archived?.path });
			expect((await client.request("session.snapshot", { sessionId })).session.archived).toBe(true);
		} finally {
			marker.mockRestore();
		}
	});

	it("moves Codex threads both ways in the native store and resumes a restored chat on its next prompt", async () => {
		const session = await storedThread();
		const sessionId = session.id;
		const ref = { workspaceId: workspace.id, sessionId };
		const change = async (archived: boolean) => (await client.request("session.archive", { ...ref, archived })).session;
		const archived = await change(true);
		expect(archived).toMatchObject({ archived: true, active: false });
		expect(archived.path).toContain("archived_sessions");
		expect((await change(true)).path).toBe(archived.path);
		const { rec } = await open(archived);
		expect((await loadedConfig(sessionId)).loaded).toBe(false);
		const restored = await change(false);
		expect(restored.archived).toBeUndefined();
		expect(restored.path).toBe(session.path);
		await client.request("session.prompt", { sessionId, text: "after restore" });
		await rec.waitForType("agent_settled");
		expect(rec.text()).toContain("Reply to after restore");
		expect(await change(true)).toMatchObject({ archived: true, active: true, path: archived.path });
		expect((await loadedConfig(sessionId)).loaded).toBe(false);
		await client.request("session.close", { sessionId });
		expect((await change(false)).archived).toBeUndefined();
		expect((await change(false)).path).toBe(session.path);
		expect(existsSync(join(t.root, "pier", "archived-sessions.json"))).toBe(false);
	});

	it("paginates each native list and isolates failed and running Codex threads during mixed cleanup", async () => {
		const workspaceId = workspace.id;
		const first = await storedThread();
		const second = await storedThread();
		const accepted = await storedThread();
		const rejected = await storedThread();
		const server = runtime().server();
		for (const thread of [first, second]) await server.request("thread/archive", { threadId: thread.id });
		writeFileSync(join(codexDir, "config.json"), JSON.stringify({ pageSize: 1, rejectArchive: rejected.id }));
		const { session: pi } = await client.request("session.create", { workspaceId, runtime: "pi" });
		const { session: busy } = await client.request("session.create", { workspaceId, runtime: "codex" });
		const { rec, state } = await open(busy);
		await client.request("session.prompt", { sessionId: busy.id, text: "wait" });
		await expect.poll(() => state().runState).toBe("streaming");
		const archive = (sessionId: string) =>
			client.request("session.archive", { workspaceId, sessionId, archived: true });
		await expect(archive(busy.id)).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(archive(rejected.id)).rejects.toThrow("archive rejected");
		const cleanup = (dryRun: boolean) => client.request("session.cleanup", { workspaceId, action: "archive", dryRun });
		const preview = await cleanup(true);
		expect(preview.sessionIds.sort()).toEqual([accepted.id, rejected.id, pi.id].sort());
		expect(preview.skipped).toEqual([{ sessionId: busy.id, reason: "running" }]);
		const archivedIds = async () =>
			(await client.request("session.list", { workspaceId })).sessions
				.filter((s) => s.archived)
				.map((s) => s.id)
				.sort();
		expect(await archivedIds()).toEqual([first.id, second.id].sort());
		const result = await cleanup(false);
		expect(result.sessionIds.sort()).toEqual([accepted.id, pi.id].sort());
		expect(result.skipped).toContainEqual(expect.objectContaining({ sessionId: rejected.id, reason: "error" }));
		expect(await archivedIds()).toEqual([first.id, second.id, accepted.id, pi.id].sort());
		const local = JSON.parse(readFileSync(join(t.root, "pier", "archived-sessions.json"), "utf8"));
		expect(Object.keys(local.sessions)).toEqual([pi.id]);
		await client.request("session.abort", { sessionId: busy.id });
		await rec.waitForType("agent_settled");
	});

	it("previews only recent text before resume, then replaces it with a pageable snapshot", async () => {
		const session = await storedThread(4);
		const server = runtime().server();
		const request = server.request.bind(server);
		const resume = deferred<void>();
		vi.spyOn(server, "request").mockImplementation(async (method, params) => {
			if (method === "thread/resume") await resume.promise;
			return request(method, params);
		});
		const desktop = await t.connect();
		const rec = new Recorder();
		desktop.onEvent(rec.handler);
		const controller = new ChatController(
			desktop,
			session,
			{
				onChange() {},
				onReplaced() {},
				onSettled() {},
				onError() {},
			},
			undefined,
			{ preview: true, tail: 2 },
		);
		const starting = controller.start();
		try {
			const frame = await rec.waitForType("session.preview");
			expect(frame.seq).toBeUndefined();
			expect(controller.getView().preview).toMatchObject(
				[2, 3, 4].flatMap((i) => [
					{ role: "user", content: `question ${i}` },
					{ role: "assistant", content: [{ type: "text", text: `Reply to question ${i}` }] },
				]),
			);
			expect(JSON.stringify(frame)).not.toMatch(/YWJj|Thinking|entryId/);
			expect(controller.chat).toMatchObject({ loaded: false, messages: [], seq: 0 });
			expect(await controller.loadEarlier()).toBe(false);
		} finally {
			resume.resolve();
		}
		await starting;
		await rec.waitForType("session.snapshot");
		expect(controller.getView().preview).toBeUndefined();
		expect(controller.chat).toMatchObject({ loaded: true, omittedMessages: 6 });
		expect(controller.chat.messages).toHaveLength(2);
		expect(await controller.loadEarlier()).toBe(true);
		expect(controller.chat.messages).toHaveLength(8);
		expect(controller.chat.messages).toEqual(
			(await desktop.request("session.snapshot", { sessionId: session.id })).messages,
		);
		expect(JSON.stringify(controller.chat.messages)).toContain("YWJj");
		controller.dispose();
	});

	it("does not wait for a slow summary or deliver it after the snapshot", async () => {
		const session = await storedThread();
		const server = runtime().server();
		const request = server.request.bind(server);
		const summary = deferred<void>();
		vi.spyOn(server, "request").mockImplementation(async (method, params) => {
			if (method === "thread/turns/list" && (params as { itemsView: string }).itemsView === "summary") {
				await summary.promise;
			}
			return request(method, params);
		});
		const desktop = await t.connect();
		const rec = new Recorder();
		await desktop.subscribe(session.id, rec.handler, { workspaceId: workspace.id, preview: true });
		await rec.waitForType("session.snapshot");
		summary.resolve();
		await server.request("thread/read", { threadId: session.id });
		await desktop.request("session.rename", { sessionId: session.id, name: "after" });
		await rec.waitForType("session_info_changed");
		expect(rec.types()).not.toContain("session.preview");
	});

	it("still opens when the CLI cannot read summaries before resume", async () => {
		const session = await storedThread();
		const server = runtime().server();
		const request = server.request.bind(server);
		vi.spyOn(server, "request").mockImplementation(async (method, params) => {
			if (method === "thread/turns/list" && (params as { itemsView: string }).itemsView === "summary") {
				throw new Error("thread not loaded");
			}
			return request(method, params);
		});
		const desktop = await t.connect();
		const rec = new Recorder();
		await desktop.subscribe(session.id, rec.handler, { workspaceId: workspace.id, preview: true });
		const snapshot = await rec.waitForType("session.snapshot");
		expect(rec.types()).not.toContain("session.preview");
		expect(JSON.stringify(snapshot)).toContain("Reply to question 1");
	});

	it("reports the context window returned with token usage", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "hello" });
		await rec.waitForType("agent_settled");
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(snapshot.contextInfo).toMatchObject({
			autoCompaction: "runtime",
			contextWindow: 100_000,
			contextTokens: 30,
			totalUsage: { input: 20, cacheRead: 5, cacheWrite: 0, output: 10 },
		});
	});

	it("pairs non-reasoning output with the text stream while retaining full turn and thread usage", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		const server = runtime().server();
		const turnId = "timed";
		const send = (method: string, params: Record<string, unknown>) =>
			server.request("fake/notify", { method, params: { threadId: session.id, turnId, ...params } });
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		try {
			await send("turn/started", { turn: { id: turnId } });
			await send("item/reasoning/summaryTextDelta", { itemId: "r", delta: "Summary" });
			clock.mockReturnValue(18_000);
			await send("item/agentMessage/delta", { itemId: "m", delta: "First" });
			clock.mockReturnValue(20_000);
			await send("item/agentMessage/delta", { itemId: "m", delta: " batch" });
			await send("item/completed", { item: { type: "agentMessage", id: "m", text: "First batch" } });
			const last = { inputTokens: 1000, outputTokens: 400, reasoningOutputTokens: 360 };
			await send("thread/tokenUsage/updated", { tokenUsage: { last, total: last } });
			await send("turn/completed", { turn: { id: turnId, status: "completed" } });
		} finally {
			clock.mockRestore();
		}
		await rec.waitForType("agent_settled");
		expect(state().messages.at(-1)).toMatchObject({
			usage: { output: 400 },
			textOutput: { tokens: 40, durationMs: 2000 },
		});
		expect(state().contextInfo?.turnOutput).toEqual({ tokens: 400, durationMs: 20_000 });
		expect(sessionUsage(state()).output).toBe(400);
	});

	it("reports the context size of every model request while the turn runs", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "usage then reply" });
		// The request that called the tool: 1200 input tokens (1000 cache reads, 150 cache writes) and 34 output.
		await rec.waitFor(
			(f) =>
				f.event.type === "session.model" &&
				(f.event.contextInfo as { contextTokens?: number } | undefined)?.contextTokens === 1234,
		);
		expect(state().runState).toBe("streaming");
		expect(state().messages.some((m) => (m as { usage?: { totalTokens?: number } }).usage?.totalTokens)).toBe(false);
		expect(sessionUsage(state())).toMatchObject({
			input: 1200,
			output: 34,
			cacheRead: 1000,
			cacheWrite: 150,
			cacheHitRate: 1000 / 1200,
			lastContext: 1234,
		});
		await rec.waitForType("agent_settled");
		expect(sessionUsage(state())).toMatchObject({
			input: 1220,
			output: 44,
			cacheRead: 1005,
			cacheWrite: 150,
			lastContext: 30,
		});
		expect(state().contextInfo?.turnOutput?.tokens).toBe(44);
		const reply = state().messages.at(-1) as { usage?: Record<string, number> };
		expect(reply.usage).toMatchObject({ input: 15, cacheRead: 5, cacheWrite: 0, output: 10, totalTokens: 30 });
	});

	it("counts two equal-sized tool requests once each across a replay, snapshot and interrupted turn", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		const sessionId = session.id;
		await client.request("session.prompt", { sessionId, text: "first" });
		await rec.waitForType("agent_settled");
		const from = rec.mark();
		await client.request("session.prompt", { sessionId, text: "repeat usage wait" });
		const totals = { input: 2420, output: 78, cacheRead: 2005, cacheWrite: 300, lastContext: 1234 };
		await expect.poll(() => sessionUsage(state())).toMatchObject(totals);
		expect(state().streaming).toBeUndefined();
		expect(isWaitingForModel(state(), buildTranscript(state()))).toBe(true);
		expect(state().contextInfo?.turnOutput?.tokens).toBe(68);
		expect(state().contextInfo?.turnOutput?.durationMs).toBeGreaterThan(0);
		const snapshot = await client.request("session.snapshot", { sessionId });
		expect(snapshot.contextInfo).toEqual(state().contextInfo);
		expect(sessionUsage(applySnapshot(initialChatState(sessionId), snapshot))).toMatchObject(totals);
		await client.request("session.abort", { sessionId });
		await rec.waitForType("agent_settled", from);
		expect(sessionUsage(state())).toMatchObject(totals);
		expect(state().contextInfo?.turnOutput).toBeUndefined();
	});

	const loadedConfig = (threadId: string) =>
		runtime()
			.server()
			.request<{ loaded: boolean; config: Record<string, unknown> | null }>("fake/loadedConfig", { threadId });

	it("loads threads with the context limit and reloads them when it changes (1.64)", async () => {
		const { runtimes } = await client.request("runtime.list", {});
		expect(runtimes.find((r) => r.id === "codex")?.capabilities.contextLimit).toEqual({
			min: 64_000,
			enforcement: "request",
		});
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		expect(await loadedConfig(session.id)).toEqual({ loaded: true, config: { thread_unload_delay_secs: 0 } });

		// Idle: the thread is unloaded and resumed with the limit right away.
		const set = await client.request("contextLimit.set", {
			sessionId: session.id,
			limit: 80_000,
			asDefault: true,
		});
		expect(set).toEqual({
			// Codex reports the window with the first turn's usage.
			contextInfo: { autoCompaction: "configured", contextLimit: 80_000, compactionThreshold: 80_000 },
			defaultLimit: 80_000,
		});
		expect(await loadedConfig(session.id)).toEqual({
			loaded: true,
			config: { thread_unload_delay_secs: 0, model_auto_compact_token_limit: 80_000 },
		});
		await client.request("session.prompt", { sessionId: session.id, text: "hello" });
		await rec.waitForType("agent_settled");

		// Running: the thread keeps its limit until the turn ends; the queued follow-up waits for the reload.
		let from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "wait here" });
		await expect.poll(() => state().runState).toBe("streaming");
		await client.request("contextLimit.set", { sessionId: session.id, limit: 120_000 });
		expect((await loadedConfig(session.id)).config).toEqual({
			thread_unload_delay_secs: 0,
			model_auto_compact_token_limit: 80_000,
		});
		await client.request("session.followUp", { sessionId: session.id, text: "later" });
		await client.request("session.steer", { sessionId: session.id, text: "now" });
		await rec.waitFor(
			(f) => f.event.type === "message_end" && JSON.stringify(f.event.message).includes("Reply to later"),
			from,
		);
		expect(await loadedConfig(session.id)).toEqual({
			loaded: true,
			config: { thread_unload_delay_secs: 0, model_auto_compact_token_limit: 120_000 },
		});
		expect(rec.types(from)).not.toContain("ui.notify");

		// New threads start with the default; reopened ones with their own limit.
		const { session: fresh } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		expect((await loadedConfig(fresh.id)).config).toEqual({
			thread_unload_delay_secs: 0,
			model_auto_compact_token_limit: 80_000,
		});
		await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle", from);
		await client.request("session.close", { sessionId: session.id });
		from = rec.mark();
		await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		expect(await loadedConfig(session.id)).toEqual({
			loaded: true,
			config: { thread_unload_delay_secs: 0, model_auto_compact_token_limit: 120_000 },
		});
		expect((await client.request("session.snapshot", { sessionId: session.id })).contextInfo?.contextLimit).toBe(
			120_000,
		);
	});

	it("changes the native window on the same Codex thread, independently of its effective size and legacy limit", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		const sessionId = session.id;
		await client.request("contextLimit.set", { sessionId, limit: 80_000 });
		const set = await client.request("session.setContextWindow", {
			sessionId,
			contextWindow: 1_000_000,
			asDefault: true,
		});
		expect(set.contextInfo.contextLimit).toBeUndefined();
		expect(set.defaultWindow).toBe(1_000_000);
		await client.request("session.prompt", { sessionId, text: "hello" });
		await rec.waitForType("agent_settled");
		expect(state().contextInfo).toMatchObject({
			requestedContextWindow: 1_000_000,
			contextWindow: 828_400,
			autoCompaction: "runtime",
		});
		const { session: fresh } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		expect(
			(await client.request("session.snapshot", { sessionId: fresh.id })).contextInfo?.requestedContextWindow,
		).toBe(1_000_000);

		const from = rec.mark();
		await client.request("session.prompt", { sessionId, text: "wait here" });
		await expect.poll(() => state().runState).toBe("streaming");
		await client.request("session.setContextWindow", { sessionId, contextWindow: 128_000 });
		expect(state().contextInfo?.contextWindow).toBe(828_400);
		await client.request("session.followUp", { sessionId, text: "later" });
		await client.request("session.steer", { sessionId, text: "now" });
		await rec.waitFor(
			(f) => f.event.type === "message_end" && JSON.stringify(f.event.message).includes("Reply to later"),
			from,
		);
		expect(state().contextInfo?.contextWindow).toBe(121_600);
		await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle", from);
		await client.request("session.close", { sessionId });
		await client.request("session.open", { workspaceId: workspace.id, sessionId });
		expect((await client.request("session.snapshot", { sessionId })).contextInfo?.requestedContextWindow).toBe(128_000);
		const reset = await client.request("session.setContextWindow", { sessionId, contextWindow: null, asDefault: true });
		expect(reset.contextInfo.requestedContextWindow).toBeUndefined();
		expect(reset.defaultWindow).toBeUndefined();
	});
	it("restores the context size when a session is reopened or forked", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "hello" });
		await rec.waitForType("agent_settled");
		await client.request("session.close", { sessionId: session.id });
		await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		const reopened = await client.request("session.snapshot", { sessionId: session.id });
		// The history Codex returns carries no usage; the size comes from the usage Codex replays.
		expect(reopened.messages.some((m) => (m as { usage?: unknown }).usage)).toBe(false);
		expect(reopened.contextInfo).toMatchObject({ contextWindow: 100_000, contextTokens: 30 });
		expect(sessionUsage(applySnapshot(initialChatState(session.id, session), reopened))).toMatchObject({
			input: 20,
			output: 10,
			cacheRead: 5,
			lastContext: 30,
		});
		expect(reopened.contextInfo?.turnOutput).toBeUndefined();

		const { points } = await client.request("session.forkPoints", { sessionId: session.id });
		const forked = await client.request("session.fork", {
			sessionId: session.id,
			entryId: points[0]?.entryId ?? "",
			position: "at",
		});
		const fork = await client.request("session.snapshot", { sessionId: forked.session.id });
		expect(fork.contextInfo).toMatchObject({ contextTokens: 30 });
	});

	it("preserves Ultra in the model catalog and sends it as the native turn effort", async () => {
		const models = await client.request("model.list", { workspaceId: workspace.id, runtime: "codex" });
		expect(models.models.find((m) => m.id === "gpt-test")?.thinkingLevels).toEqual([
			"low",
			"medium",
			"high",
			"max",
			"ultra",
		]);
		expect(models.models.find((m) => m.id === "gpt-mini")?.thinkingLevels).not.toContain("ultra");
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec } = await open(session);
		expect(await client.request("thinking.set", { sessionId: session.id, level: "ultra" })).toEqual({ level: "ultra" });
		await client.request("session.prompt", { sessionId: session.id, text: "hello at Ultra" });
		await rec.waitForType("agent_settled");
		const last = await runtime().server().request<Record<string, unknown>>("fake/lastTurn", { threadId: session.id });
		expect(last).toMatchObject({ effort: "ultra" });
		expect((await client.request("session.snapshot", { sessionId: session.id })).thinkingLevel).toBe("ultra");
		await client.request("model.set", { sessionId: session.id, provider: "codex", modelId: "gpt-mini" });
		expect(await client.request("thinking.set", { sessionId: session.id, level: "ultra" })).toEqual({ level: "low" });
	});

	it("routes native slash commands to session operations and clears into another Codex session", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const controller = new ChatController(client, session, {
			onChange() {},
			onReplaced() {},
			onSettled() {},
			onError(message) {
				throw new Error(message);
			},
		});
		await controller.start();
		const list = await controller.loadCommands();
		let created = session;
		const actions: SlashActions = {
			newSession: async () => {
				created = (
					await client.request("session.create", {
						workspaceId: workspace.id,
						runtime: controller.chat.session?.runtime,
					})
				).session;
				return true;
			},
			fork: () => false,
			notify() {},
		};
		for (const text of ["/rename Codex native", "/reasoning high", "/clear"]) {
			const command = resolveSlash(text, list.commands, list.known);
			expect(command.kind).toBe("builtin");
			if (command.kind !== "builtin") throw new Error("Expected a native command");
			expect(await runBuiltin(controller, command.name, command.args, actions)).toEqual({ kind: "done" });
		}
		expect(created.id).not.toBe(session.id);
		expect(created.runtime).toBe("codex");
		const previous = await client.request("session.snapshot", { sessionId: session.id });
		expect(previous.session.name).toBe("Codex native");
		expect(previous.thinkingLevel).toBe("high");
		expect(previous.messages).toEqual([]);
		await controller.dispose();
	});

	it("keeps existing sessions usable across an installation and switches servers after they close", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const before = runtime().server();
		const { rec } = await open(session);
		runtime().installationChanged();
		expect(runtime().server()).toBe(before);
		await client.request("session.prompt", { sessionId: session.id, text: "hello" });
		await rec.waitForType("agent_settled");
		expect(rec.text()).toBe("Reply to hello");
		await client.request("session.close", { sessionId: session.id });
		expect(runtime().server()).not.toBe(before);
	});

	it("runs a turn with an approval and stores the thread", async () => {
		const { runtimes } = await client.request("runtime.list", {});
		expect(runtimes.find((r) => r.id === "codex")).toMatchObject({ available: true, name: "Codex" });
		const models = await client.request("model.list", { workspaceId: workspace.id, runtime: "codex" });
		expect(models.models.map((m) => m.id)).toEqual(["gpt-test", "gpt-mini"]);
		expect(models).toMatchObject({ current: { id: "gpt-test" }, thinkingLevel: "medium" });

		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		expect(session.runtime).toBe("codex");
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "please run it" });
		const request = await rec.waitForType("ui.request");
		expect(request.event.request).toMatchObject({
			kind: "approval",
			approval: { toolName: "bash", summary: "npm install" },
		});
		await client.request("ui.respond", {
			sessionId: session.id,
			requestId: (request.event.request as { id: string }).id,
			response: { decision: "allow_once" },
		});
		await rec.waitForType("agent_settled");
		await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle");
		expect(rec.text()).toBe("Reply to please run it");

		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(state().messages).toEqual(snapshot.messages);
		const items = buildTranscript(state());
		expect(items.map((i) => i.kind)).toEqual(["user", "assistant", "assistant"]);
		expect(items[1]?.kind === "assistant" && items[1].blocks[0]).toMatchObject({
			kind: "tool",
			status: "done",
			call: { name: "bash", arguments: { command: "npm install" } },
			result: { content: [{ type: "text", text: "hi\n" }] },
		});
		expect(items[2]?.kind === "assistant" && items[2].blocks.map((b) => b.kind)).toEqual(["thinking", "text"]);
		const last = await runtime().server().request<Record<string, unknown>>("fake/lastTurn", { threadId: session.id });
		expect(last).toMatchObject({ approvalPolicy: "on-request", effort: "medium", cwd: workspace.path });

		await client.request("session.close", { sessionId: session.id });
		const { sessions } = await client.request("session.list", { workspaceId: workspace.id });
		expect(sessions.find((s) => s.id === session.id)).toMatchObject({
			runtime: "codex",
			active: false,
			firstMessage: "please run it",
		});
		await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		const reopened = await client.request("session.snapshot", { sessionId: session.id });
		expect(reopened.messages.map((m) => (m as { role: string }).role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);

		// Deleting archives the thread in Codex.
		await client.request("session.close", { sessionId: session.id });
		expect(await client.request("session.delete", { workspaceId: workspace.id, sessionId: session.id })).toEqual({
			deleted: true,
		});
		const after = await client.request("session.list", { workspaceId: workspace.id });
		expect(after.sessions.find((s) => s.id === session.id)).toMatchObject({ archived: true, active: false });
	});

	it("keeps a noisy command's previews small and catches up with one complete result", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec } = await open(session);
		const managed = t.host.pool.require(session.id);
		const since = managed.currentSeq;
		await client.request("session.prompt", { sessionId: session.id, text: "verbose commands" });
		const latest = await rec.waitFor((frame) => {
			if (frame.event.type !== "tool_execution_update") return false;
			const result = frame.event.partialResult as { content: { text: string }[] };
			return result.content[0]?.text.endsWith("\nlast") === true;
		});
		const previews = rec.frames.filter((f) => f.event.type === "tool_execution_update");
		expect(previews.length).toBeGreaterThan(1);
		expect(previews.length).toBeLessThan(66);
		for (const frame of previews) expect(JSON.stringify(frame).length).toBeLessThan(9000);
		const catchUp = () => {
			const resumed = new Recorder();
			const pending = managed.subscribe(
				{ connectionId: "slow", kind: "remote", send: resumed.handler },
				since,
				managed.epoch,
			);
			pending.start();
			managed.unsubscribe("slow");
			return { mode: pending.result.mode, resumed };
		};
		const running = catchUp();
		expect(running.mode).toBe("replay");
		expect(running.resumed.frames.filter((f) => f.event.type === "tool_execution_update")).toEqual([latest]);
		expect(running.resumed.frames.at(-1)?.seq).toBe(managed.currentSeq);

		await client.request("session.steer", { sessionId: session.id, text: "continue" });
		await rec.waitForType("agent_settled");
		const text = `first\n${"x".repeat(64 * 40_000)}\nlast`;
		expect((await rec.waitForType("tool_execution_end")).event.result).toMatchObject({ content: [{ text }] });

		// The complete result alone fits, but the end event and two message events exceed the replay budget.
		const { mode, resumed } = catchUp();
		expect(mode).toBe("snapshot");
		expect(resumed.types()).toEqual(["session.snapshot"]);
		expect(resumed.frames[0]?.event.snapshot).toMatchObject({
			seq: managed.currentSeq,
			messages: expect.arrayContaining([
				expect.objectContaining({ role: "toolResult", content: [{ type: "text", text }] }),
			]),
		});
	});

	it("declines commands the user denies and follows the workspace policy", async () => {
		await client.request("workspace.setPolicy", { workspaceId: workspace.id, policy: "ask" });
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "run" });
		const request = await rec.waitForType("ui.request");
		await client.request("ui.respond", {
			sessionId: session.id,
			requestId: (request.event.request as { id: string }).id,
			response: { decision: "deny" },
		});
		await rec.waitForType("agent_settled");
		const tool = buildTranscript(state())[1];
		expect(tool?.kind === "assistant" && tool.blocks[0]).toMatchObject({ kind: "tool", status: "error" });
		const last = await runtime().server().request<Record<string, unknown>>("fake/lastTurn", { threadId: session.id });
		expect(last).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "workspaceWrite" } });
	});

	it("steers, queues follow-ups, switches models, renames and forks", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		expect(
			await client.request("model.set", { sessionId: session.id, provider: "codex", modelId: "gpt-mini" }),
		).toMatchObject({ model: { id: "gpt-mini", thinkingLevels: ["low"] } });
		expect(await client.request("thinking.set", { sessionId: session.id, level: "high" })).toEqual({ level: "low" });

		await client.request("session.prompt", { sessionId: session.id, text: "wait here" });
		await rec.waitForType("agent_start");
		await expect.poll(() => state().runState).toBe("streaming");
		await client.request("session.followUp", { sessionId: session.id, text: "later" });
		await expect
			.poll(async () => (await client.request("session.snapshot", { sessionId: session.id })).queue.followUp)
			.toEqual(["later"]);
		await client.request("session.steer", { sessionId: session.id, text: "now" });
		await rec.waitFor(
			(f) => f.event.type === "message_end" && JSON.stringify(f.event.message).includes("Reply to later"),
		);
		await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle");
		const users = buildTranscript(state())
			.filter((i) => i.kind === "user")
			.map((i) => (i.kind === "user" ? i.text : ""));
		expect(users).toEqual(["wait here", "now", "later"]);
		expect(rec.text()).toContain("Reply to wait here + 1 steer");
		const last = await runtime().server().request<Record<string, unknown>>("fake/lastTurn", { threadId: session.id });
		expect(last).toMatchObject({ model: "gpt-mini", effort: "low" });

		const renamed = await client.request("session.rename", { sessionId: session.id, name: "Codex chat" });
		expect(renamed.session.name).toBe("Codex chat");

		const { points } = await client.request("session.forkPoints", { sessionId: session.id });
		expect(points.map((p) => p.text)).toEqual(["wait here", "later"]);
		const forked = await client.request("session.fork", { sessionId: session.id, entryId: points[1]?.entryId ?? "" });
		expect(forked.selectedText).toBe("later");
		const snapshot = await client.request("session.snapshot", { sessionId: forked.session.id });
		expect(snapshot.messages.filter((m) => (m as { role: string }).role === "user")).toHaveLength(2);

		const compacted = await client.request("session.compact", { sessionId: session.id });
		expect(compacted).toEqual({ summary: "", tokensBefore: 0 });
	});

	it("rewinds a thread in place with thread/revert (1.72)", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		const users = () =>
			buildTranscript(state())
				.filter((i) => i.kind === "user")
				.map((i) => (i.kind === "user" ? i.text : ""));
		const send = async (text: string) => {
			const mark = rec.mark();
			await client.request("session.prompt", { sessionId: session.id, text });
			await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle", mark);
		};
		await send("one");
		await send("two");
		expect(sessionUsage(state()).output).toBe(20);
		const { points } = await client.request("session.forkPoints", { sessionId: session.id });
		expect(points.map((p) => p.text)).toEqual(["one", "two"]);

		const rewound = await client.request("session.rewind", {
			sessionId: session.id,
			entryId: points[1]?.entryId ?? "",
		});
		expect(rewound.session.id).toBe(session.id);
		await expect.poll(users).toEqual(["one"]);
		expect(sessionUsage(state()).output).toBe(10);
		expect(state().contextInfo?.turnOutput).toBeUndefined();
		const stored = await runtime().server().request<{ data: unknown[] }>("thread/turns/list", { threadId: session.id });
		expect(stored.data).toHaveLength(1);
		await send("two again");
		expect(users()).toEqual(["one", "two again"]);
		expect(rec.text()).toContain("Reply to two again");
		const after = await client.request("session.forkPoints", { sessionId: session.id });
		expect(after.points.map((p) => p.text)).toEqual(["one", "two again"]);

		await client.request("session.rewind", { sessionId: session.id, entryId: after.points[0]?.entryId ?? "" });
		await expect.poll(users).toEqual([]);
		expect(sessionUsage(state())).toMatchObject({ input: 0, output: 0, lastContext: 0 });
		await send("fresh");
		expect(sessionUsage(state()).output).toBe(10);
		expect(users()).toEqual(["fresh"]);
		await expect(
			client.request("session.rewind", { sessionId: session.id, entryId: "turn-missing" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("keeps activity visible after commentary completes, including a fresh snapshot", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "progress then wait" });
		await rec.waitFor(
			(frame) =>
				frame.event.type === "message_update" &&
				(frame.event.assistantMessageEvent as { type: string }).type === "text_end",
		);
		expect(state().runState).toBe("streaming");
		expect(state().streaming?.content[0]).toMatchObject({ text: "Progress reported.", completed: true });
		expect(isWaitingForModel(state(), buildTranscript(state()))).toBe(true);
		expect(waitingForModelLabel(state())).toBe("思考中…");
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		const restored = applySnapshot(initialChatState(session.id), snapshot);
		expect(isWaitingForModel(restored, buildTranscript(restored))).toBe(true);
		await client.request("session.abort", { sessionId: session.id });
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		expect(isWaitingForModel(state(), buildTranscript(state()))).toBe(false);
	});

	it("follows sub-agent threads: card, live conversation, approvals, stop and history", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "delegate reading" });
		await rec.waitForType("agent_settled");
		await expect.poll(() => subagentList(state())[0]?.description).toBe("Volta");
		const [subagent] = subagentList(state());
		expect(subagent).toMatchObject({
			name: "reader",
			model: "gpt-test",
			thinkingLevel: "low",
			status: "completed",
			steps: 1,
			tokens: 42,
			result: "a.txt says hello",
			stoppable: false,
			transcript: true,
		});
		if (!subagent?.toolCallId) throw new Error("missing subagent");
		const items = buildTranscript(state());
		const blocks = items.flatMap((item) => (item.kind === "assistant" ? item.blocks : []));
		const spawn = blocks.find((b) => b.kind === "tool" && b.call.name === "spawn_agent");
		expect(spawn).toMatchObject({ call: { id: subagent.toolCallId }, subagents: [{ id: subagent.id }] });
		expect(blocks.some((b) => b.kind === "tool" && b.call.name === "wait_agent")).toBe(true);
		const transcript = await client.request("session.subagentTranscript", {
			sessionId: session.id,
			subagentId: subagent.id,
		});
		expect(transcript.total).toBe(3);
		expect(transcript.messages).toMatchObject([
			{ role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "cat a.txt" } }] },
			{ role: "toolResult", content: [{ type: "text", text: "hello\n" }] },
			{ role: "assistant", content: [{ type: "text", text: "a.txt says hello" }] },
		]);
		const later = await client.request("session.subagentTranscript", {
			sessionId: session.id,
			subagentId: subagent.id,
			from: 2,
		});
		expect(later).toMatchObject({ from: 2, total: 3, messages: [{ role: "assistant" }] });

		// A sub-agent that asks for approval reaches the session that started it.
		await client.request("workspace.setPolicy", { workspaceId: workspace.id, policy: "ask" });
		let from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "delegate-approve" });
		const asked = await rec.waitForType("ui.request", from);
		const request = asked.event.request as { id: string; approval?: { reason?: string } };
		expect(request.approval?.reason).toContain("[reader]");
		await client.request("ui.respond", {
			sessionId: session.id,
			requestId: request.id,
			response: { decision: "allow_once" },
		});
		await rec.waitForType("agent_settled", from);
		expect(await runtime().server().request("fake/childApproval", {})).toBe("accept");

		// Stopping a running sub-agent interrupts its turn.
		from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "delegate-hold" });
		await expect.poll(() => subagentList(state()).find((s) => s.status === "running" && s.stoppable)?.id).toBeDefined();
		const running = subagentList(state()).find((s) => s.status === "running");
		expect(await client.request("session.subagentStop", { sessionId: session.id })).toEqual({ stopped: 1 });
		await rec.waitForType("agent_settled", from);
		expect(state().subagents[running?.id ?? ""]).toMatchObject({ status: "stopped", stoppable: false });
		await expect(
			client.request("session.subagentStop", { sessionId: session.id, subagentId: "missing" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		// Reopened, the sub-agents come from the stored turns and their own threads.
		await client.request("session.close", { sessionId: session.id });
		await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(snapshot.subagents?.map((s) => s.status)).toEqual(["completed", "completed", "stopped"]);
		expect(snapshot.subagents?.[0]).toMatchObject({ name: "reader", toolCallId: subagent.toolCallId });
		const stored = await client.request("session.subagentTranscript", {
			sessionId: session.id,
			subagentId: subagent.id,
		});
		expect(stored.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ text: "a.txt says hello" }] });
		const sessions = (await client.request("session.list", { workspaceId: workspace.id })).sessions;
		expect(sessions.filter((s) => s.runtime === "codex").map((s) => s.id)).toEqual([session.id]);
	});

	it("drops what a response that broke off streamed before Codex requests it again", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "progress reconnect" });
		await rec.waitForType("agent_settled");
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		expect(rec.types()).toContain("auto_retry_start");
		const reply = state().messages.at(-1);
		expect(reply).toMatchObject({
			role: "assistant",
			content: [
				{ type: "text", text: "Progress reported.", completed: true },
				{ type: "thinking", thinking: "Thinking", completed: true },
				{ type: "text", text: "Reply to progress reconnect", completed: true },
			],
		});
		expect(JSON.stringify(state().messages)).not.toMatch(/Cut off mid|Half a thought/);
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(state().messages).toEqual(snapshot.messages);
		expect(state().errorMessage).toBeUndefined();
	});

	it("aborts a running turn", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "wait forever" });
		await rec.waitForType("agent_start");
		await expect.poll(() => runtime().server().request("fake/lastTurn", { threadId: session.id })).not.toBeNull();
		await client.request("session.abort", { sessionId: session.id });
		await rec.waitForType("agent_settled");
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		expect(state().runState).toBe("idle");
		expect(state().errorMessage).toBeUndefined();
	});

	it("stays idle when a failed turn reports a tool call and an error after it ended", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "stale-tail" });
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		// The late events come right after `turn/completed`; give them time to arrive.
		await new Promise((resolve) => setTimeout(resolve, 200));
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(rec.types().filter((type) => type === "agent_start")).toHaveLength(1);
		expect(state().runState).toBe("idle");
		expect(state().errorMessage).toContain("429");
		expect(JSON.stringify(snapshot.messages)).not.toContain("ping -c 20");
		// The late error does not end the next turn with it.
		const from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "again" });
		await rec.waitForType("agent_settled", from);
		expect(state().errorMessage).toBeUndefined();
		expect(state().messages.at(-1)).toMatchObject({ role: "assistant", content: [{}, { text: "Reply to again" }] });
	});

	it("ends a turn Codex reports idle without completing it", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "vanish report" });
		await rec.waitForType("agent_settled");
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		expect(state().runState).toBe("idle");
		expect(state().errorMessage).toBeUndefined();
	});

	it("stops a turn that already ended in Codex without telling", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "vanish" });
		await expect.poll(() => rec.text()).toContain("Reply to vanish");
		expect(state().runState).not.toBe("idle");
		await client.request("session.abort", { sessionId: session.id });
		await rec.waitForType("agent_settled");
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		expect(state().runState).toBe("idle");
	});

	it("stops a turn that already ended in a Codex that does not answer the interrupt", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "vanish deaf" });
		await expect.poll(() => rec.text()).toContain("Reply to vanish deaf");
		expect(state().runState).not.toBe("idle");
		const started = Date.now();
		await client.request("session.abort", { sessionId: session.id });
		// Answered once the run ended here, long before the unanswered request would time out.
		expect(Date.now() - started).toBeLessThan(10_000);
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		expect(state().runState).toBe("idle");
	});

	it("stops the turn Codex runs when it is not the turn Pier saw start", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "switch wait" });
		await rec.waitForType("agent_start");
		await expect.poll(() => runtime().server().request("fake/lastTurn", { threadId: session.id })).not.toBeNull();
		await client.request("session.abort", { sessionId: session.id });
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		// Codex really stopped, and its run does not show up again afterwards.
		await expect
			.poll(async () => {
				const read = await runtime().server().request<{ thread: { status: { type: string } } }>("thread/read", {
					threadId: session.id,
				});
				return read.thread.status.type;
			})
			.toBe("idle");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(rec.types().filter((type) => type === "agent_start")).toHaveLength(1);
		expect(state().runState).toBe("idle");
	});

	it("stays idle when a background command ends many turns after the turn that started it", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "background" });
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		for (let turn = 0; turn < 40; turn++) {
			const from = rec.mark();
			await client.request("session.prompt", { sessionId: session.id, text: `again ${turn}` });
			await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle", from);
		}
		const from = rec.mark();
		await runtime().server().request("fake/finishBackground", {});
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(rec.types(from)).not.toContain("agent_start");
		expect(state().runState).toBe("idle");
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(JSON.stringify(snapshot.messages)).not.toContain("late output");
	}, 30_000);

	it("ends a run that a late event of a turn Pier never saw began", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "hello" });
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle");
		const from = rec.mark();
		await runtime().server().request("fake/ghostItem", { threadId: session.id });
		await rec.waitForType("agent_start", from);
		await rec.waitFor((frame) => frame.event.type === "session.status" && frame.event.state === "idle", from);
		expect(state().runState).toBe("idle");
	});

	describe("with a custom provider", () => {
		let provider: Server;
		let requests: Array<{ url: string | undefined; authorization: string | undefined }>;
		let baseUrl: string;

		beforeEach(async () => {
			requests = [];
			provider = createServer((req, res) => {
				requests.push({ url: req.url, authorization: req.headers.authorization });
				res.setHeader("Content-Type", "application/json");
				res.end(
					JSON.stringify({
						data: [
							{ id: "deepseek-flash", supported_endpoint_types: ["openai"] },
							{ id: "deepseek-pro", supported_endpoint_types: ["openai"] },
							{ id: "gpt-mini", supported_endpoint_types: ["openai", "openai-response"] },
							{ id: "image-1", supported_endpoint_types: ["image-generation", "openai"] },
						],
					}),
				);
			});
			await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
			baseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
			accountLines[0] = { id: "test", name: "test", url: new URL(baseUrl).origin };
		});
		afterEach(() => new Promise<void>((resolve) => provider.close(() => resolve())));

		/** Point Codex's (fake) configuration at the relay, like `config.toml` would. */
		function configure(settings: Record<string, unknown>, url = baseUrl) {
			writeFileSync(
				join(codexDir, "config.json"),
				JSON.stringify({
					model_provider: "relay",
					model_providers: {
						relay: {
							name: "Relay",
							base_url: url,
							wire_api: "responses",
							experimental_bearer_token: "sk-relay",
							query_params: { "api-version": "1" },
						},
					},
					...settings,
				}),
			);
			runtime().configChanged();
		}

		function group(name: string) {
			return { name, base_url: baseUrl, wire_api: "responses", experimental_bearer_token: `test-${name}` };
		}

		it("can resume and prompt while provider discovery is blocked, but only selects provider models", async () => {
			const { id: sessionId } = await storedThread();
			// Keep the in-memory fake server alive through the configuration change.
			await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
			configure({ model: "gpt-test" });
			const requested = deferred<void>();
			const release = deferred<void>();
			provider.removeAllListeners("request");
			provider.on("request", async (_req, res) => {
				requested.resolve();
				await release.promise;
				res.end(JSON.stringify({ data: [{ id: "deepseek-flash" }] }));
			});
			const desktop = await t.connect();
			const rec = new Recorder();
			const subscribing = desktop.subscribe(sessionId, rec.handler, { workspaceId: workspace.id });
			try {
				await requested.promise;
				await rec.waitForType("session.snapshot");
				expect(rec.types()).not.toContain("session.preview");
				expect(await desktop.request("session.snapshot", { sessionId })).toMatchObject({
					model: { id: "gpt-test", supportsUltrafast: true },
					thinkingLevel: "medium",
					contextInfo: { contextTokens: 30 },
				});
				await desktop.request("thinking.set", { sessionId, level: "high" });
				await desktop.request("session.prompt", { sessionId, text: "another turn" });
				await rec.waitForType("agent_settled");
				expect(await runtime().server().request("fake/lastTurn", { threadId: sessionId })).toMatchObject({
					model: "gpt-test",
					effort: "high",
				});
				const from = rec.mark();
				const changing = desktop.request("model.set", { sessionId, provider: "codex", modelId: "gpt-mini" });
				// A subsequent response proves the host got the selection request before discovery finished.
				await desktop.request("session.snapshot", { sessionId });
				release.resolve();
				await expect(changing).rejects.toThrow("Unknown model");
				const changed = await rec.waitForType("session.model", from);
				expect(changed.event).toMatchObject({ model: { id: "gpt-test" }, thinkingLevel: "high" });
				expect((await desktop.request("model.list", { sessionId })).models.map((m) => m.id)).toEqual([
					"gpt-test",
					"deepseek-flash",
				]);
			} finally {
				release.resolve();
				await subscribing;
			}
		});

		it("follows the active Yunlian group between turns, including when the old group still exists", async () => {
			const old = "yunlian-default";
			const next = "yunlian-vip";
			const providers = { [old]: group(old), [next]: group(next) };
			configure({ model_provider: old, model_providers: providers });
			const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
			const sessionId = session.id;
			const { rec, state } = await open(session);
			await client.request("session.prompt", { sessionId, text: "wait here" });
			await expect.poll(() => state().runState).toBe("streaming");
			configure({ model_provider: next, model_providers: providers });
			expect((await loadedConfig(sessionId)).config).not.toHaveProperty("model_providers");
			await client.request("session.followUp", { sessionId, text: "later" });
			await client.request("session.steer", { sessionId, text: "now" });
			await rec.waitFor(
				(f) => f.event.type === "message_end" && JSON.stringify(f.event.message).includes("Reply to later"),
			);
			expect((await loadedConfig(sessionId)).config?.model_providers).toEqual({ [old]: group(next) });
			await expect.poll(() => state().runState).toBe("idle");
			configure({ model_provider: old, model_providers: providers });
			await client.request("session.prompt", { sessionId, text: "back" });
			expect((await loadedConfig(sessionId)).config).not.toHaveProperty("model_providers");
		});

		it("keeps the original thread and window after removing its group and reopening it", async () => {
			const old = "yunlian-default";
			const next = "yunlian-fast.1";
			configure({ model_provider: old, model_providers: { [old]: group(old) } });
			const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
			const sessionId = session.id;
			await promptModel(session);
			configure({ model_provider: next, model_providers: { [next]: { ...group(next), auth: null } } });
			await client.request("session.setContextWindow", { sessionId, contextWindow: 1_000_000 });
			const expected = {
				thread_unload_delay_secs: 0,
				model_context_window: 1_000_000,
				model_providers: { [old]: group(next) },
			};
			expect((await loadedConfig(sessionId)).config).toEqual(expected);
			await client.request("session.close", { sessionId });
			expect(await runtime().listSessions(workspace)).toContainEqual(
				expect.objectContaining({ id: sessionId, modelProvider: old }),
			);
			await client.request("session.open", { workspaceId: workspace.id, sessionId });
			expect((await loadedConfig(sessionId)).config).toEqual(expected);
			const snapshot = await client.request("session.snapshot", { sessionId });
			expect(snapshot.messages.length).toBeGreaterThanOrEqual(2);
			expect(JSON.stringify(snapshot)).not.toContain(`test-${next}`);
			await client.request("session.setContextWindow", { sessionId, contextWindow: null });
			expect((await loadedConfig(sessionId)).config?.model_providers).toEqual({ [old]: group(next) });
		});

		it("keeps the loaded thread intact when the last group is removed and recovers after binding", async () => {
			const old = "yunlian-default";
			const next = "yunlian-vip";
			configure({ model_provider: old, model_providers: { [old]: group(old) } });
			const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
			const sessionId = session.id;
			configure({ model_provider: "openai", model_providers: {} });
			await expect(client.request("session.setContextWindow", { sessionId, contextWindow: 128_000 })).rejects.toThrow(
				"账号管理",
			);
			expect((await loadedConfig(sessionId)).loaded).toBe(true);
			configure({ model_provider: next, model_providers: { [next]: group(next) } });
			await promptModel(session);
			expect((await loadedConfig(sessionId)).config?.model_providers).toEqual({ [old]: group(next) });
		});

		/** The model a prompt in the session runs with. */
		async function promptModel(session: SessionSummary): Promise<unknown> {
			const { rec } = await open(session);
			await client.request("session.prompt", { sessionId: session.id, text: "hello" });
			await rec.waitForType("agent_settled");
			const last = await runtime().server().request<Record<string, unknown>>("fake/lastTurn", { threadId: session.id });
			return last?.model;
		}

		it("lists the provider's models, the configured model first, and runs turns with it", async () => {
			configure({ model: "deepseek-pro", model_context_window: 500000 });
			const models = await client.request("model.list", { workspaceId: workspace.id, runtime: "codex" });
			expect(models.models.map((m) => m.id)).toEqual(["deepseek-pro", "deepseek-flash", "gpt-mini"]);
			expect(models).toMatchObject({
				current: { id: "deepseek-pro", reasoning: false, thinkingLevels: ["off"], contextWindow: 500000 },
				thinkingLevel: "off",
			});
			// A model of Codex's catalog keeps its description.
			expect(models.models[2]).toMatchObject({
				id: "gpt-mini",
				description: "Small and fast.",
				thinkingLevels: ["low"],
			});
			expect(requests).toEqual([{ url: "/v1/models?api-version=1", authorization: "Bearer sk-relay" }]);

			const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
			expect(await promptModel(session)).toBe("deepseek-pro");
			expect(
				await client.request("model.set", { sessionId: session.id, provider: "codex", modelId: "deepseek-flash" }),
			).toMatchObject({ model: { id: "deepseek-flash" } });
			await expect(
				client.request("model.set", { sessionId: session.id, provider: "codex", modelId: "gpt-test" }),
			).rejects.toThrow(/Unknown model/);
		});

		it("starts threads on the provider's first model when no model is configured", async () => {
			configure({});
			const models = await client.request("model.list", { workspaceId: workspace.id, runtime: "codex" });
			expect(models.current?.id).toBe("deepseek-flash");
			const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
			expect(await promptModel(session)).toBe("deepseek-flash");
		});

		it("falls back to Codex's catalog with the configured model when the provider lists none", async () => {
			const closed = createServer();
			await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
			const port = (closed.address() as AddressInfo).port;
			await new Promise<void>((resolve) => closed.close(() => resolve()));
			configure({ model: "deepseek-pro" }, `http://127.0.0.1:${port}/v1`);
			const models = await client.request("model.list", { workspaceId: workspace.id, runtime: "codex" });
			expect(models.models.map((m) => m.id)).toEqual(["deepseek-pro", "gpt-test", "gpt-mini"]);
			const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" });
			expect(await promptModel(session)).toBe("deepseek-pro");
		});
	});
});
