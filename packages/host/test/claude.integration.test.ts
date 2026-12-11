import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildTranscript,
	ChatController,
	type ChatState,
	initialChatState,
	reduceChat,
	resolveSlash,
	runBuiltin,
	type SlashActions,
} from "@pier/chat-state";
import type { PierClient } from "@pier/client";
import type { SessionSummary, WorkspaceInfo } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeProjectKey } from "../src/claude/claude-runtime.ts";
import { FakeClaude, streamText } from "./fake-claude.ts";
import { messageText, samplePiSession } from "./handoff-fixtures.ts";
import { fauxAssistantMessage, Recorder, startTestHost, type TestHost } from "./helpers.ts";

const MODELS = [
	{
		provider: "claude-code",
		id: "default",
		name: "Default",
		reasoning: true,
		input: ["text", "image"],
		thinkingLevels: ["off" as const, "low" as const, "medium" as const, "high" as const],
	},
	{
		provider: "claude-code",
		id: "haiku",
		name: "Haiku",
		reasoning: true,
		input: ["text", "image"],
		thinkingLevels: ["off" as const, "low" as const, "high" as const],
	},
];

describe("Claude Code runtime", () => {
	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;
	let fake: FakeClaude;
	let configDir: string;

	beforeEach(async () => {
		configDir = mkdtempSync(join(tmpdir(), "pier-claude-"));
		fake = new FakeClaude(configDir);
		t = await startTestHost({
			agents: {
				codex: false,
				claudeCode: {
					executable: "/usr/bin/false",
					configDir,
					sdk: fake.sdk,
					catalog: { models: MODELS, commands: [{ name: "review", source: "prompt" }] },
				},
			},
		});
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir })).workspace;
	});
	afterEach(async () => {
		await t.close();
		rmSync(configDir, { recursive: true, force: true });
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

	it("routes native names to Claude session operations and retains runtime commands", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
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
		expect(resolveSlash("/review", list.commands, list.known)).toEqual({ kind: "host", command: "review" });
		const actions: SlashActions = {
			newSession: () => true,
			fork: () => false,
			notify() {},
		};
		for (const text of ["/rename Claude native", "/effort low"]) {
			const command = resolveSlash(text, list.commands, list.known);
			expect(command.kind).toBe("builtin");
			if (command.kind !== "builtin") throw new Error("Expected a native command");
			expect(await runBuiltin(controller, command.name, command.args, actions)).toEqual({ kind: "done" });
		}
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(snapshot.session.name).toBe("Claude native");
		expect(snapshot.thinkingLevel).toBe("low");
		expect(snapshot.messages).toEqual([]);
		expect(fake.options).toHaveLength(0);
		controller.dispose();
	});

	it("lists the runtime with its capabilities", async () => {
		const { runtimes } = await client.request("runtime.list", {});
		expect(runtimes.map((r) => r.id)).toEqual(["pi", "claude-code"]);
		expect(runtimes[1]).toMatchObject({
			name: "Claude Code",
			available: true,
			capabilities: { steer: true, compact: true, piExtensions: false },
		});
		const models = await client.request("model.list", { workspaceId: workspace.id, runtime: "claude-code" });
		expect(models.models.map((m) => m.id)).toEqual(["default", "haiku"]);
		expect(models.current?.id).toBe("default");
	});

	it("hands sessions off between pi and Claude Code (1.81)", async () => {
		const claudeTexts: string[] = [];
		fake.responder = async function* (ctx) {
			claudeTexts.push(ctx.text);
			yield {
				type: "assistant",
				message: { id: "msg_handoff", content: [{ type: "text", text: "Login form updated; tests left." }] },
			};
		};
		const piTexts: string[] = [];
		t.faux.setResponses([
			fauxAssistantMessage("Started the login form."),
			(context) => {
				const user = (context.messages as Array<{ role: string; content: unknown }>).filter((m) => m.role === "user");
				const content = user.at(-1)?.content;
				piTexts.push(
					typeof content === "string"
						? content
						: ((content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? "").join(""),
				);
				return fauxAssistantMessage("done");
			},
		]);
		const { session: piSession } = await client.request("session.create", { workspaceId: workspace.id });
		const pi = await open(piSession);
		await client.request("session.prompt", { sessionId: piSession.id, text: "build the login form" });
		await pi.rec.waitForType("agent_settled");

		const toClaude = await client.request("session.handoff", {
			workspaceId: workspace.id,
			sessionId: piSession.id,
			runtime: "claude-code",
			mode: "record",
		});
		expect(toClaude.session).toMatchObject({ runtime: "claude-code", name: "接续：build the login form" });
		const claude = await open(toClaude.session);
		await client.request("session.prompt", { sessionId: toClaude.session.id, text: "add the tests" });
		await claude.rec.waitForType("agent_settled");
		expect(claudeTexts[0]).toMatch(/^<pier-handoff from="pi" session="[^"]+" title="build the login form">\n/);
		expect(claudeTexts[0]).toContain("**pi**：Started the login form.");
		expect(claudeTexts[0]?.endsWith("\n\nadd the tests")).toBe(true);
		const first = buildTranscript(claude.state()).find((item) => item.kind === "user");
		expect(first).toMatchObject({ text: "add the tests", handoff: { runtime: "pi" } });

		// Reopened from Claude Code's own file, the record is still there and the title is the name.
		await client.request("session.close", { sessionId: toClaude.session.id });
		const listed = (await client.request("session.list", { workspaceId: workspace.id })).sessions.find(
			(s) => s.id === toClaude.session.id,
		);
		expect(listed?.firstMessage).toBe("add the tests");
		const toPi = await client.request("session.handoff", {
			workspaceId: workspace.id,
			sessionId: toClaude.session.id,
			mode: "record",
		});
		expect(toPi.session.runtime).toBe("pi");
		const back = await open(toPi.session);
		await client.request("session.prompt", { sessionId: toPi.session.id, text: "review it" });
		await back.rec.waitForType("agent_settled");
		expect(piTexts[0]).toMatch(/^<pier-handoff from="claude-code"/);
		expect(piTexts[0]).toContain("**Claude Code**：Login form updated; tests left.");
		expect(piTexts[0]).toContain("更早一次交接的记录（来自 PI 的会话「build the login form」）");
	});

	it("hands sessions to Claude Code and back in each agent's own format (1.87)", async () => {
		const seen: Array<{ text: string; history: Array<{ type: string; message: unknown }> }> = [];
		fake.responder = async function* (ctx) {
			seen.push({ text: ctx.text, history: ctx.history });
			yield {
				type: "assistant",
				message: { id: "msg_native", content: [{ type: "text", text: "Added the test script." }] },
			};
		};
		const source = await samplePiSession(t, workspace);
		const toClaude = await client.request("session.handoff", {
			workspaceId: workspace.id,
			sessionId: source.id,
			runtime: "claude-code",
		});
		expect(toClaude.handoff).toMatchObject({ mode: "native", turns: 2, nativeTurns: 2 });
		expect(toClaude.session).toMatchObject({
			runtime: "claude-code",
			name: "接续：Fix greeting",
			pendingHandoff: { sessionId: source.id, runtime: "pi", mode: "native" },
		});
		// The conversation is a Claude Code session file in Claude Code's project directory.
		const file = join(configDir, "projects", claudeProjectKey(t.workspaceDir), `${toClaude.session.id}.jsonl`);
		expect(existsSync(file)).toBe(true);
		const claude = await open(toClaude.session);
		const tools = buildTranscript(claude.state())
			.flatMap((item) => (item.kind === "assistant" ? item.blocks : []))
			.flatMap((block) => (block.kind === "tool" ? [block.call.name] : []));
		expect(tools).toEqual(["read", "edit", "bash", "grep"]);

		await client.request("session.prompt", { sessionId: toClaude.session.id, text: "add the test script" });
		await claude.rec.waitForType("agent_settled");
		const turn = seen[0];
		expect(turn?.text).toMatch(/^<pier-handoff from="pi" session="[^"]+" title="Fix greeting" mode="native">\n/);
		expect(turn?.text.endsWith("\n\nadd the test script")).toBe(true);
		const blocks = (turn?.history ?? []).flatMap((entry) => {
			const content = (entry.message as { content?: unknown }).content;
			return Array.isArray(content) ? (content as Array<{ type: string; name?: string; input?: unknown }>) : [];
		});
		expect(blocks.filter((b) => b.type === "tool_use").map((b) => b.name)).toEqual(["Read", "Edit", "Bash", "Grep"]);
		expect(blocks.filter((b) => b.type === "tool_result")).toHaveLength(4);
		expect(blocks.find((b) => b.name === "Edit")?.input).toEqual({
			file_path: join(t.workspaceDir, "greeting.txt"),
			old_string: "hello",
			new_string: "hi",
		});

		// Claude Code → pi, reopened from Claude Code's own file.
		await client.request("session.close", { sessionId: toClaude.session.id });
		const contexts: Array<Array<{ role: string; content?: unknown }>> = [];
		t.faux.setResponses([
			(context) => {
				contexts.push(context.messages as Array<{ role: string; content?: unknown }>);
				return fauxAssistantMessage("reviewed");
			},
		]);
		const toPi = await client.request("session.handoff", {
			workspaceId: workspace.id,
			sessionId: toClaude.session.id,
		});
		expect(toPi.handoff).toMatchObject({ mode: "native", turns: 3, nativeTurns: 3 });
		const back = await open(toPi.session);
		await client.request("session.prompt", { sessionId: toPi.session.id, text: "review it" });
		await back.rec.waitForType("agent_settled");
		const messages = (contexts[0] ?? []).filter((m) => m.role !== "system");
		const piTools = messages.flatMap((m) =>
			m.role === "assistant"
				? ((m.content ?? []) as Array<{ type: string; name?: string }>).filter((p) => p.type === "toolCall")
				: [],
		);
		expect(piTools.map((c) => c.name)).toEqual(["read", "edit", "bash", "grep"]);
		expect(messages.filter((m) => m.role === "assistant").map(messageText)).toContain("Added the test script.");
		expect(messageText(messages.at(-1))).toMatch(
			/^<pier-handoff from="claude-code"[^>]*mode="native">[\s\S]*review it$/,
		);
	});

	it("streams a reply, asks for approval, and stores the session", async () => {
		fake.responder = async function* (ctx) {
			if (ctx.text === "make a file") {
				yield {
					type: "stream_event",
					event: { type: "message_start", message: { id: "msg_1", model: "claude-test", usage: { input_tokens: 5 } } },
				};
				yield {
					type: "stream_event",
					event: {
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "tool_1", name: "Bash" },
					},
				};
				yield {
					type: "stream_event",
					event: {
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: '{"command":"touch made.txt"}' },
					},
				};
				yield {
					type: "assistant",
					message: {
						id: "msg_1",
						content: [{ type: "tool_use", id: "tool_1", name: "Bash", input: { command: "touch made.txt" } }],
					},
				};
				yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
				yield { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} } };
				yield { type: "stream_event", event: { type: "message_stop" } };
				const decision = await ctx.canUseTool("Bash", { command: "touch made.txt" }, "tool_1");
				yield {
					type: "user",
					message: {
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "tool_1",
								content: decision.behavior === "allow" ? "" : String(decision.message),
								is_error: decision.behavior !== "allow",
							},
						],
					},
				};
				yield* streamText("msg_2", "All done.");
			}
		};
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		expect(session.runtime).toBe("claude-code");
		const { rec, state } = await open(session);

		await client.request("session.prompt", { sessionId: session.id, text: "make a file" });
		const request = await rec.waitForType("ui.request");
		expect(request.event.request).toMatchObject({
			kind: "approval",
			approval: { toolName: "bash", summary: "touch made.txt", toolCallId: "tool_1" },
		});
		await client.request("ui.respond", {
			sessionId: session.id,
			requestId: (request.event.request as { id: string }).id,
			response: { decision: "allow_once" },
		});
		await rec.waitForType("agent_settled");
		await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle");

		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(state().messages).toEqual(snapshot.messages);
		const items = buildTranscript(state());
		expect(items.map((i) => i.kind)).toEqual(["user", "assistant", "assistant"]);
		expect(items[1]?.kind === "assistant" && items[1].blocks[0]).toMatchObject({
			kind: "tool",
			status: "done",
			call: { name: "bash", arguments: { command: "touch made.txt" } },
		});
		expect(items[2]?.kind === "assistant" && items[2].blocks).toEqual([{ kind: "text", text: "All done." }]);
		expect(rec.text()).toBe("All done.");

		// The stored session shows up in the list and reopens with the same transcript.
		await client.request("session.close", { sessionId: session.id });
		const { sessions } = await client.request("session.list", { workspaceId: workspace.id });
		const listed = sessions.find((s) => s.id === session.id);
		expect(listed).toMatchObject({ runtime: "claude-code", active: false, firstMessage: "make a file" });
		const reopened = await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		const again = await client.request("session.snapshot", { sessionId: reopened.session.id });
		expect(again.messages.map((m) => (m as { role: string }).role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
	});

	it("denies a tool call the user rejects and resumes the stored session", async () => {
		fake.responder = async function* (ctx) {
			const decision = await ctx.canUseTool("Write", { file_path: "/etc/passwd", content: "x" }, "tool_w");
			yield* streamText("msg_w", decision.behavior === "allow" ? "wrote" : `refused: ${decision.message}`);
		};
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "write" });
		const request = await rec.waitForType("ui.request");
		expect(request.event.request).toMatchObject({ approval: { toolName: "write", severity: "high" } });
		await client.request("ui.respond", {
			sessionId: session.id,
			requestId: (request.event.request as { id: string }).id,
			response: { decision: "deny", reason: "no" },
		});
		await rec.waitForType("agent_settled");
		expect(rec.text()).toBe("refused: Denied by the user: no");
		expect(fake.options[0]).toMatchObject({ sessionId: session.id, cwd: workspace.path });

		// A second prompt reuses the running process; a new process resumes the session.
		fake.responder = async function* () {
			yield* streamText("msg_x", "again");
		};
		const mark = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "again" });
		await rec.waitForType("agent_settled", mark);
		expect(fake.options).toHaveLength(1);
		await client.request("session.close", { sessionId: session.id });
		await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		await client.request("session.prompt", { sessionId: session.id, text: "third" });
		await expect.poll(() => fake.options.length).toBe(2);
		expect(fake.options[1]).toMatchObject({ resume: session.id });
	});

	it("drops a streamed reply that broke off when Claude Code requests it again", async () => {
		function* brokenStream(id: string): Generator<Record<string, unknown>> {
			yield {
				type: "stream_event",
				event: { type: "message_start", message: { id, model: "claude-test", usage: {} } },
			};
			yield {
				type: "stream_event",
				event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
			};
			yield {
				type: "stream_event",
				event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Half a thought" } },
			};
			yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
			yield {
				type: "stream_event",
				event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
			};
			yield {
				type: "stream_event",
				event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Cut off mid" } },
			};
		}
		fake.responder = async function* (ctx) {
			yield* brokenStream("msg_broken");
			if (ctx.text === "stream again") {
				yield {
					type: "system",
					subtype: "api_retry",
					attempt: 1,
					max_retries: 10,
					retry_delay_ms: 0,
					error_status: null,
					error: { message: "Connection error." },
				};
				yield* streamText("msg_whole", "Whole answer.");
			} else {
				// Claude Code falls back to a request without streaming.
				yield {
					type: "assistant",
					message: {
						id: "msg_fallback",
						model: "claude-test",
						content: [{ type: "text", text: "Fallback answer." }],
						stop_reason: "end_turn",
					},
				};
			}
		};
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec, state } = await open(session);
		for (const [text, answer] of [
			["stream again", "Whole answer."],
			["fall back", "Fallback answer."],
		] as const) {
			const mark = rec.mark();
			await client.request("session.prompt", { sessionId: session.id, text });
			await rec.waitForType("agent_settled", mark);
			await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle", mark);
			expect(state().messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: answer }],
			});
		}
		expect(JSON.stringify(state().messages)).not.toMatch(/Cut off mid|Half a thought/);
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(state().messages).toEqual(snapshot.messages);
		expect(state().streaming).toBeUndefined();
	});

	it("takes the context window from the result's model usage", async () => {
		fake.responder = async function* () {
			yield* streamText("msg_c", "hi");
		};
		// Another model read more, but the one that answered (`claude-test`) is the one that counts.
		fake.modelUsage = {
			"claude-helper": { inputTokens: 900, contextWindow: 100_000 },
			"claude-test": { inputTokens: 5, contextWindow: 200_000 },
		};
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec, state } = await open(session);
		expect(state().contextInfo?.contextWindow).toBeUndefined();
		await client.request("session.prompt", { sessionId: session.id, text: "hello" });
		await rec.waitForType("agent_settled");
		expect(state().contextInfo?.contextWindow).toBe(200_000);
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(snapshot.contextInfo?.contextWindow).toBe(200_000);
		// Another model starts without a window until it reports one.
		await client.request("model.set", { sessionId: session.id, provider: "claude-code", modelId: "haiku" });
		const switched = await client.request("session.snapshot", { sessionId: session.id });
		expect(switched.contextInfo?.contextWindow).toBeUndefined();
	});

	it("switches models and thinking levels, renames and forks", async () => {
		fake.responder = async function* (ctx) {
			yield* streamText(`msg_${ctx.text}`, `reply to ${ctx.text}`);
		};
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec } = await open(session);
		expect(
			await client.request("model.set", { sessionId: session.id, provider: "claude-code", modelId: "haiku" }),
		).toEqual({
			model: MODELS[1],
		});
		await expect(
			client.request("model.set", { sessionId: session.id, provider: "faux", modelId: "faux-1" }),
		).rejects.toThrow(/Claude Code models/);
		expect(await client.request("thinking.set", { sessionId: session.id, level: "medium" })).toEqual({ level: "high" });

		await client.request("session.prompt", { sessionId: session.id, text: "one" });
		await rec.waitForType("agent_settled");
		expect(fake.options[0]).toMatchObject({ model: "haiku", effort: "high" });
		const mark = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "two" });
		await rec.waitForType("agent_settled", mark);
		await client.request("thinking.set", { sessionId: session.id, level: "off" });
		expect(fake.calls).toContain("thinkingTokens:0");

		const renamed = await client.request("session.rename", { sessionId: session.id, name: "Named" });
		expect(renamed.session.name).toBe("Named");
		expect(fake.sessions.get(session.id)?.title).toBe("Named");

		const { commands } = await client.request("session.commands", { sessionId: session.id });
		expect(commands).toEqual([{ name: "review", description: "Review code", source: "prompt" }]);

		const { points } = await client.request("session.forkPoints", { sessionId: session.id });
		expect(points.map((p) => p.text)).toEqual(["one", "two"]);
		const forked = await client.request("session.fork", { sessionId: session.id, entryId: points[1]?.entryId ?? "" });
		expect(forked.selectedText).toBe("two");
		expect(forked.session.runtime).toBe("claude-code");
		const snapshot = await client.request("session.snapshot", { sessionId: forked.session.id });
		expect(snapshot.messages.map((m) => (m as { role: string }).role)).toEqual(["user", "assistant"]);

		await expect(client.request("session.reload", { sessionId: session.id })).rejects.toThrow(/do not support/);
	});

	it("rewinds in place: resumes at the kept entry, or starts over from the first message (1.72)", async () => {
		fake.responder = async function* (ctx) {
			yield* streamText(`msg_${ctx.text}`, `reply to ${ctx.text}`);
		};
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec, state } = await open(session);
		const users = () =>
			buildTranscript(state())
				.filter((i) => i.kind === "user")
				.map((i) => (i.kind === "user" ? i.text : ""));
		const texts = async () =>
			(await client.request("session.forkPoints", { sessionId: session.id })).points.map((p) => p.text);
		const send = async (text: string) => {
			const mark = rec.mark();
			await client.request("session.prompt", { sessionId: session.id, text });
			await rec.waitForType("agent_settled", mark);
		};
		await send("one");
		await send("two");
		await client.request("session.rename", { sessionId: session.id, name: "Kept title" });
		const entries = fake.sessions.get(session.id)?.entries ?? [];
		const second = entries.findIndex((e) => e.type === "user" && (e.message as { content: unknown }).content === "two");
		const keptEntry = entries[second - 1]?.uuid;
		const { points } = await client.request("session.forkPoints", { sessionId: session.id });

		const closes = fake.closes;
		await client.request("session.rewind", { sessionId: session.id, entryId: points[1]?.entryId ?? "" });
		expect(fake.closes).toBe(closes + 1);
		await expect.poll(users).toEqual(["one"]);
		// Until the next prompt the stored chain is longer; the session already continues the shorter one.
		expect(await texts()).toEqual(["one"]);
		await send("two again");
		expect(fake.options.at(-1)).toMatchObject({ resume: session.id, resumeSessionAt: keptEntry });
		expect(await texts()).toEqual(["one", "two again"]);
		expect(users()).toEqual(["one", "two again"]);
		// A later process (here restarted for a context limit) resumes the new branch as usual.
		const started = fake.options.length;
		await client.request("contextLimit.set", { sessionId: session.id, limit: 150_000 });
		await send("three");
		expect(fake.options).toHaveLength(started + 1);
		expect(fake.options.at(-1)).toMatchObject({ resume: session.id });
		expect(fake.options.at(-1)).not.toHaveProperty("resumeSessionAt");
		expect(await texts()).toEqual(["one", "two again", "three"]);

		// Claude Code cannot resume a session at its start: the file goes to Pier's trash and the
		// session starts over under the same id, with its title written again.
		const file = join(configDir, "projects", claudeProjectKey(t.workspaceDir), `${session.id}.jsonl`);
		const restart = await client.request("session.forkPoints", { sessionId: session.id });
		await client.request("session.rewind", { sessionId: session.id, entryId: restart.points[0]?.entryId ?? "" });
		expect(existsSync(file)).toBe(false);
		expect(readdirSync(join(t.root, "pier", "trash", "sessions"))).toEqual([expect.stringContaining(session.id)]);
		await expect.poll(users).toEqual([]);
		expect(await texts()).toEqual([]);
		await send("fresh");
		expect(fake.options.at(-1)).toMatchObject({ sessionId: session.id });
		expect(fake.options.at(-1)).not.toHaveProperty("resume");
		expect(rec.text()).toContain("reply to fresh");
		expect(await texts()).toEqual(["fresh"]);
		expect(fake.sessions.get(session.id)?.title).toBe("Kept title");
		expect((await client.request("session.snapshot", { sessionId: session.id })).session.name).toBe("Kept title");
	});

	it("limits the context through Claude Code's autoCompactWindow, restarting it once idle (1.64)", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		fake.responder = async function* (ctx) {
			if (ctx.text === "slow") await gate;
			yield* streamText(`msg_${ctx.text}`, `reply to ${ctx.text}`);
		};
		const { runtimes } = await client.request("runtime.list", {});
		expect(runtimes[1]?.capabilities.contextLimit).toEqual({ min: 100_000, enforcement: "request" });
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec, state } = await open(session);
		await expect(client.request("contextLimit.set", { sessionId: session.id, limit: 64_000 })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});

		// Before Claude Code runs, the limit goes into the options it starts with.
		const set = await client.request("contextLimit.set", { sessionId: session.id, limit: 150_000 });
		expect(set.contextInfo).toEqual({ autoCompaction: "runtime", contextLimit: 150_000 });
		await expect.poll(() => state().contextInfo?.contextLimit).toBe(150_000);
		await client.request("session.prompt", { sessionId: session.id, text: "one" });
		await rec.waitForType("agent_settled");
		expect(fake.options).toHaveLength(1);
		expect(fake.options[0]?.settings).toEqual({ autoCompactWindow: 150_000 });

		// Idle: Claude Code stops, and the next prompt resumes it with the new limit.
		await client.request("contextLimit.set", { sessionId: session.id, limit: 300_000 });
		let from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "slow" });
		await expect.poll(() => fake.options.length).toBe(2);
		expect(fake.options[1]).toMatchObject({ resume: session.id, settings: { autoCompactWindow: 300_000 } });

		// Running: the process stays until the turn ends; then the limit applies to the next start.
		await client.request("contextLimit.set", { sessionId: session.id, limit: null });
		release();
		await rec.waitForType("agent_settled", from);
		from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "three" });
		await rec.waitForType("agent_settled", from);
		expect(fake.options).toHaveLength(3);
		expect(fake.options[2]).not.toHaveProperty("settings");
		expect(state().contextInfo).not.toHaveProperty("contextLimit");
	});

	it("resumes the same Claude conversation with its native standard and long context modes", async () => {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec } = await open(session);
		const sessionId = session.id;
		await expect(
			client.request("session.setContextWindow", { sessionId, contextWindow: 350_000 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		for (const window of [200_000, 1_000_000, null]) {
			await client.request("session.setContextWindow", { sessionId, contextWindow: window });
			const from = rec.mark();
			await client.request("session.prompt", { sessionId, text: "hello" });
			await rec.waitForType("agent_settled", from);
			const options = fake.options.at(-1);
			const env = options?.env as NodeJS.ProcessEnv | undefined;
			expect(env?.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe(
				window === null ? process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT : window === 200_000 ? "1" : "0",
			);
			expect(options?.betas).toEqual(window === 1_000_000 ? ["context-1m-2025-08-07"] : undefined);
			expect(options?.settings).toBeUndefined();
			expect(options?.resume ?? options?.sessionId).toBe(sessionId);
		}
	});
	it("lets Claude Code predict the next prompt and restarts it when the setting changes (1.76)", async () => {
		fake.responder = async function* (ctx) {
			yield* streamText(`msg_${ctx.text}`, `reply to ${ctx.text}`);
		};
		await client.request("suggestions.set", { enabled: true });
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "one" });
		await rec.waitForType("agent_settled");
		expect(fake.options[0]?.promptSuggestions).toBe(true);

		// Claude Code sends its prediction after the turn's result.
		fake.emit({ type: "prompt_suggestion", suggestion: "Now add a test" });
		await expect.poll(() => state().suggestion).toBe("Now add a test");
		expect((await client.request("session.snapshot", { sessionId: session.id })).suggestion).toBe("Now add a test");

		// Off: the suggestion goes, and the idle process stops so the next one starts without it.
		const closes = fake.closes;
		await client.request("suggestions.set", { enabled: false });
		await expect.poll(() => state().suggestion).toBeUndefined();
		expect(fake.closes).toBe(closes + 1);
		const from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "two" });
		await rec.waitForType("agent_settled", from);
		expect(fake.options).toHaveLength(2);
		expect(fake.options[1]).not.toHaveProperty("promptSuggestions");
		// A late prediction is not shown while suggestions are off.
		fake.emit({ type: "prompt_suggestion", suggestion: "Ignored" });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(state().suggestion).toBeUndefined();
	});

	it("answers a prompt sent right after the run that changed the limit, while the old process exits", async () => {
		let releaseSlow!: () => void;
		const slow = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		let releaseNext!: () => void;
		const next = new Promise<void>((resolve) => {
			releaseNext = resolve;
		});
		fake.responder = async function* (ctx) {
			if (ctx.text === "slow") await slow;
			if (ctx.text === "next") await next;
			yield* streamText(`msg_${ctx.text}`, `reply to ${ctx.text}`);
		};
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec, state } = await open(session);
		let from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "slow" });
		await expect.poll(() => fake.options.length).toBe(1);
		// Changed while Claude Code works: it restarts with the new limit after this turn.
		await client.request("contextLimit.set", { sessionId: session.id, limit: 200_000 });
		// The stopped process exits only when the test says so, as a real one may take a while.
		let exit!: () => void;
		fake.closeDelay = new Promise<void>((resolve) => {
			exit = resolve;
		});
		releaseSlow();
		await rec.waitForType("agent_settled", from);

		// Sent at once: it must not reach the old process, which still has the old limit.
		from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "next" });
		await expect.poll(() => fake.options.length).toBe(2);
		expect(fake.options[1]).toMatchObject({ resume: session.id, settings: { autoCompactWindow: 200_000 } });
		expect(fake.calls).toEqual(["slow", "next"]);

		// The old process ending while the new one answers leaves the new turn running.
		exit();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(rec.types(from)).not.toContain("agent_settled");
		releaseNext();
		await rec.waitForType("agent_settled", from);
		expect(rec.types(from).filter((type) => type === "agent_settled")).toHaveLength(1);
		expect(state().errorMessage).toBeUndefined();
		const last = state().messages.at(-1);
		expect(last).toMatchObject({ role: "assistant", content: [{ type: "text", text: "reply to next" }] });
		expect(last).not.toHaveProperty("errorMessage");
	});

	it("queues follow-ups while the agent works", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		fake.responder = async function* (ctx) {
			if (ctx.text === "first") await gate;
			yield* streamText(`msg_${ctx.text}`, `reply to ${ctx.text}`);
		};
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "first" });
		await expect(client.request("session.prompt", { sessionId: session.id, text: "x" })).rejects.toThrow(/busy/);
		const { queue } = await client.request("session.followUp", { sessionId: session.id, text: "second" });
		expect(queue.followUp).toEqual(["second"]);
		release();
		await rec.waitFor(
			(f) => f.event.type === "message_end" && JSON.stringify(f.event.message).includes("reply to second"),
		);
		await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle");
		const users = buildTranscript(state()).filter((i) => i.kind === "user");
		expect(users.map((u) => (u.kind === "user" ? u.text : ""))).toEqual(["first", "second"]);
		expect(state().queue).toEqual({ steering: [], followUp: [] });
	});

	it("follows Agent subagents: live conversation, stop and stored transcripts", async () => {
		const agentCall = (id: string, prompt: string) => ({
			type: "assistant",
			message: {
				id: `msg_${id}`,
				model: "claude-test",
				content: [
					{
						type: "tool_use",
						id,
						name: "Agent",
						input: { description: "Read a.txt", subagent_type: "Explore", prompt },
					},
				],
				stop_reason: "tool_use",
			},
		});
		fake.responder = async function* (ctx) {
			const hold = ctx.text === "hold";
			const toolUseId = hold ? "toolu_hold" : "toolu_agent";
			const taskId = hold ? "task_hold" : "task_1";
			const prompt = "Read a.txt and report";
			yield agentCall(toolUseId, prompt);
			yield {
				type: "system",
				subtype: "task_started",
				task_id: taskId,
				tool_use_id: toolUseId,
				description: "Read a.txt",
				subagent_type: "Explore",
				task_type: "local_agent",
				prompt,
			};
			yield { type: "user", parent_tool_use_id: toolUseId, message: { role: "user", content: prompt } };
			yield {
				type: "system",
				subtype: "task_progress",
				task_id: taskId,
				tool_use_id: toolUseId,
				description: "Reading a.txt",
				usage: { total_tokens: 100, tool_uses: 1, duration_ms: 5 },
				last_tool_name: "Read",
			};
			yield {
				type: "assistant",
				parent_tool_use_id: toolUseId,
				message: {
					id: `msg_child_${taskId}`,
					model: "claude-child",
					content: [{ type: "tool_use", id: `toolu_read_${taskId}`, name: "Read", input: { file_path: "a.txt" } }],
				},
			};
			yield {
				type: "user",
				parent_tool_use_id: toolUseId,
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: `toolu_read_${taskId}`, content: "1\thello" }],
				},
			};
			if (hold) {
				while (!fake.stoppedTasks.includes(taskId)) await new Promise((r) => setTimeout(r, 5));
				yield {
					type: "system",
					subtype: "task_notification",
					task_id: taskId,
					tool_use_id: toolUseId,
					status: "stopped",
					summary: "",
				};
				yield {
					type: "user",
					message: {
						role: "user",
						content: [{ type: "tool_result", tool_use_id: toolUseId, content: [{ type: "text", text: "Stopped" }] }],
					},
					tool_use_result: { status: "stopped" },
				};
			} else {
				yield {
					type: "assistant",
					parent_tool_use_id: toolUseId,
					message: {
						id: `msg_child_report_${taskId}`,
						model: "claude-child",
						content: [{ type: "text", text: "a.txt says hello" }],
						stop_reason: "end_turn",
					},
				};
				yield {
					type: "system",
					subtype: "task_notification",
					task_id: taskId,
					tool_use_id: toolUseId,
					status: "completed",
					summary: "a.txt says hello",
					usage: { total_tokens: 120, tool_uses: 1, duration_ms: 9 },
				};
				const report = [
					"  <tools-used-before-summary>Read</tools-used-before-summary>",
					"[Subagent hand-back] The text below is the final report. The report follows:",
					"  a.txt says hello",
					`agentId: ${taskId} (use SendMessage with to: '${taskId}' to continue this agent)`,
					"<usage>subagent_tokens: 120",
					"tool_uses: 1",
					"duration_ms: 9</usage>",
				].join("\n");
				yield {
					type: "user",
					message: {
						role: "user",
						content: [{ type: "tool_result", tool_use_id: toolUseId, content: [{ type: "text", text: report }] }],
					},
					tool_use_result: {
						status: "completed",
						agentId: taskId,
						resolvedModel: "claude-child",
						totalTokens: 120,
						totalToolUseCount: 1,
					},
				};
			}
			yield* streamText(`msg_done_${taskId}`, "Done");
		};
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const { rec, state } = await open(session);
		await client.request("session.prompt", { sessionId: session.id, text: "delegate" });
		await rec.waitForType("agent_settled");
		expect(state().subagents.toolu_agent).toMatchObject({
			toolCallId: "toolu_agent",
			name: "Explore",
			description: "Read a.txt",
			task: "Read a.txt and report",
			model: "claude-child",
			status: "completed",
			steps: 1,
			tokens: 120,
			result: "a.txt says hello",
			stoppable: false,
			transcript: true,
		});
		const blocks = buildTranscript(state()).flatMap((item) => (item.kind === "assistant" ? item.blocks : []));
		expect(blocks.find((b) => b.kind === "tool" && b.call.name === "Agent")).toMatchObject({
			status: "done",
			subagents: [{ id: "toolu_agent" }],
		});
		const live = await client.request("session.subagentTranscript", {
			sessionId: session.id,
			subagentId: "toolu_agent",
		});
		const conversation = [
			{ role: "user", content: "Read a.txt and report" },
			{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a.txt" } }] },
			{ role: "toolResult", content: [{ type: "text", text: "1\thello" }] },
			{ role: "assistant", provider: "claude-code", content: [{ type: "text", text: "a.txt says hello" }] },
		];
		expect(live.messages).toMatchObject(conversation);

		const from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "hold" });
		await expect.poll(() => state().subagents.toolu_hold?.stoppable).toBe(true);
		expect(await client.request("session.subagentStop", { sessionId: session.id, subagentId: "toolu_hold" })).toEqual({
			stopped: 1,
		});
		await rec.waitForType("agent_settled", from);
		expect(fake.stoppedTasks).toEqual(["task_hold"]);
		expect(state().subagents.toolu_hold).toMatchObject({ status: "stopped", stoppable: false });

		await client.request("session.close", { sessionId: session.id });
		await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		const snapshot = await client.request("session.snapshot", { sessionId: session.id });
		expect(snapshot.subagents).toMatchObject([
			{ id: "toolu_agent", name: "Explore", status: "completed", steps: 1, tokens: 120, result: "a.txt says hello" },
			{ id: "toolu_hold", status: "completed" },
		]);
		const stored = await client.request("session.subagentTranscript", {
			sessionId: session.id,
			subagentId: "toolu_agent",
		});
		expect(stored.messages).toMatchObject(conversation);
	});
});

describe("Claude Code background tasks", () => {
	/** How long an idle session keeps Claude Code here (10 minutes in Pier). */
	const IDLE_MS = 80;
	const BASH = { task_id: "bash_1", task_type: "local_bash", description: "wait for CI" };
	const RESULT = { type: "result", subtype: "success", is_error: false, result: "", modelUsage: {} };
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;
	let fake: FakeClaude;
	let configDir: string;

	beforeEach(async () => {
		configDir = mkdtempSync(join(tmpdir(), "pier-claude-"));
		fake = new FakeClaude(configDir);
		t = await startTestHost({
			agents: {
				codex: false,
				claudeCode: {
					executable: "/usr/bin/false",
					configDir,
					sdk: fake.sdk,
					catalog: { models: MODELS, commands: [] },
					processIdleMs: IDLE_MS,
				},
			},
		});
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir })).workspace;
	});
	afterEach(async () => {
		await t.close();
		rmSync(configDir, { recursive: true, force: true });
	});

	async function start(text: string) {
		const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "claude-code" });
		const rec = new Recorder();
		await client.subscribe(session.id, rec.handler, { workspaceId: workspace.id });
		await rec.waitForType("session.snapshot");
		await client.request("session.prompt", { sessionId: session.id, text });
		await rec.waitForType("agent_settled");
		return { session, rec };
	}

	async function transcript(sessionId: string): Promise<string> {
		return JSON.stringify((await client.request("session.snapshot", { sessionId })).messages);
	}

	it("keeps Claude Code and the session while a background task runs, until it reports back", async () => {
		fake.responder = async function* (ctx) {
			yield* streamText(`msg_${ctx.text}`, `waiting on ${ctx.text}`);
			yield { type: "system", subtype: "task_started", task_id: "bash_1", task_type: "local_bash", tool_use_id: "t1" };
			// Watchers are ambient: they do not hold the process.
			yield {
				type: "system",
				subtype: "background_tasks_changed",
				tasks: [BASH, { task_id: "watch_1", task_type: "monitor", description: "watch", ambient: true }],
			};
		};
		const { session } = await start("CI");

		// Long past the idle timeout the process stays, and the pool keeps the session.
		await sleep(IDLE_MS * 4);
		expect(fake.closes).toBe(0);
		await client.request("session.unsubscribe", { sessionId: session.id });
		expect(await t.host.pool.sweep(Date.now() + 60 * 60 * 1000)).toEqual([]);

		// The task ends and Claude Code reports it in a turn of its own.
		fake.emit(
			{ type: "system", subtype: "background_tasks_changed", tasks: [] },
			{ type: "system", subtype: "task_notification", task_id: "bash_1", tool_use_id: "t1", status: "completed" },
			...streamText("msg_report", "CI passed"),
			RESULT,
		);
		await expect.poll(() => transcript(session.id)).toContain("CI passed");
		// Now idle: the process stops, and the session can be unloaded.
		await expect.poll(() => fake.closes).toBe(1);
		expect(await t.host.pool.sweep(Date.now() + 60 * 60 * 1000)).toEqual([session.id]);
	});

	it("applies a context limit set during a background task only after the task reported back", async () => {
		fake.responder = async function* (ctx) {
			yield* streamText(`msg_${ctx.text}`, `reply to ${ctx.text}`);
			if (ctx.text === "watch CI") yield { type: "system", subtype: "background_tasks_changed", tasks: [BASH] };
		};
		const { session, rec } = await start("watch CI");
		await client.request("contextLimit.set", { sessionId: session.id, limit: 200_000 });
		await sleep(IDLE_MS * 4);
		expect(fake.closes).toBe(0);

		let from = rec.mark();
		fake.emit(
			{ type: "system", subtype: "background_tasks_changed", tasks: [] },
			...streamText("msg_report", "CI passed"),
			RESULT,
		);
		await rec.waitForType("agent_settled", from);
		await expect.poll(() => fake.closes).toBe(1);
		from = rec.mark();
		await client.request("session.prompt", { sessionId: session.id, text: "next" });
		await rec.waitForType("agent_settled", from);
		expect(fake.options[1]).toMatchObject({ resume: session.id, settings: { autoCompactWindow: 200_000 } });
	});

	it("follows task starts and ends from Claude Code without background_tasks_changed", async () => {
		fake.responder = async function* (ctx) {
			yield* streamText(`msg_${ctx.text}`, `reply to ${ctx.text}`);
			yield { type: "system", subtype: "task_started", task_id: "bash_1", task_type: "local_bash", tool_use_id: "t1" };
			// Kept out of the transcript: not work to wait for, and it never reports an end.
			yield {
				type: "system",
				subtype: "task_started",
				task_id: "hidden_1",
				task_type: "local_bash",
				skip_transcript: true,
			};
		};
		await start("watch CI");
		await sleep(IDLE_MS * 4);
		expect(fake.closes).toBe(0);

		fake.emit({
			type: "system",
			subtype: "task_notification",
			task_id: "bash_1",
			tool_use_id: "t1",
			status: "completed",
		});
		await expect.poll(() => fake.closes).toBe(1);
	});
});
