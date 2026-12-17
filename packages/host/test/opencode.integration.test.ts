import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import type { PierClient } from "@pier/client";
import type { WorkspaceInfo } from "@pier/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenCodeRuntime } from "../src/opencode/opencode-runtime.ts";
import { OpenCodeServer } from "../src/opencode/server.ts";
import { samplePiSession } from "./handoff-fixtures.ts";
import { Recorder, startTestHost, type TestHost } from "./helpers.ts";

let host: TestHost;
let makeSdk: (window?: number) => ReturnType<typeof createOpencodeClient>;
let client: PierClient;
let workspace: WorkspaceInfo;
let controller: ReadableStreamDefaultController<Uint8Array>;
let reply: string | undefined;
let aborts: number;
let rules: unknown[];
let prompt: Record<string, unknown>;
let configDir: string;
/** Where the fake `opencode import` leaves the file it was given. */
let imported: string;
/** Input tokens of the reply in `reply` mode; `approval` asks for a bash command instead. */
let flow: { mode: "approval" } | { mode: "reply"; input: number };
let summaries: Array<Record<string, unknown>>;
let replies = 0;
/** OpenCode's effective config (`GET /config`). */
let configBody: Record<string, unknown>;
/** Throwaway sessions created for prompt suggestions, their prompts, and how many were deleted. */
let scratch: {
	created: Array<{ directory: string | null; body: Record<string, unknown> }>;
	prompts: Array<Record<string, unknown>>;
	deleted: number;
};
const id = "ses_pier";
function event(type: string, properties: unknown) {
	controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, properties })}\n\n`));
}

beforeEach(async () => {
	configDir = mkdtempSync(join(tmpdir(), "pier-opencode-config-"));
	imported = join(configDir, "imported.json");
	host = await startTestHost({
		agents: { opencode: { executable: process.execPath } },
		agentConfigDirs: { opencode: configDir },
	});
	client = await host.connect();
	workspace = (await client.request("workspace.add", { path: host.workspaceDir, policy: "ask" })).workspace;
	const session = { id, directory: workspace.path, title: "OpenCode test", time: { created: 1, updated: 2 } };
	reply = undefined;
	aborts = 0;
	rules = [];
	flow = { mode: "approval" };
	summaries = [];
	configBody = {};
	scratch = { created: [], prompts: [], deleted: 0 };
	const sdkOptions = {
		baseUrl: "http://opencode.test",
		fetch: async (input: RequestInfo | URL) => {
			const request = input instanceof Request ? input : new Request(input);
			const path = new URL(request.url).pathname;
			if (path === "/event") {
				return new Response(
					new ReadableStream({
						start(c) {
							controller = c;
							event("server.connected", {});
						},
					}),
				);
			}
			if (path === "/session" && request.method === "POST") {
				const raw = await request.text();
				const body = raw ? JSON.parse(raw) : {};
				if (body.title !== "Pier prompt suggestion") return Response.json({ ...session, permission: rules });
				scratch.created.push({ directory: new URL(request.url).searchParams.get("directory"), body });
				return Response.json({
					id: "ses_scratch",
					directory: tmpdir(),
					title: body.title,
					time: { created: 3, updated: 3 },
				});
			}
			if (path === "/session/ses_scratch/message") {
				scratch.prompts.push(await request.json());
				const time = Date.now();
				return Response.json({
					info: {
						id: "msg_s",
						sessionID: "ses_scratch",
						role: "assistant",
						time: { created: time, completed: time },
					},
					parts: [{ id: "prt_s", sessionID: "ses_scratch", messageID: "msg_s", type: "text", text: "Run the tests" }],
				});
			}
			if (path === "/session/ses_scratch" && request.method === "DELETE") {
				scratch.deleted++;
				return Response.json(true);
			}
			if (path === "/session" && request.method === "GET")
				return Response.json([
					session,
					{ ...session, id: "ses_other", directory: join(workspace.path, "other") },
					{ ...session, id: "ses_child", parentID: id },
				]);
			if (path === "/session" || (path === `/session/${id}` && request.method === "GET"))
				return Response.json({ ...session, permission: rules });
			if (path === `/session/${id}` && request.method === "PATCH") {
				rules = (await request.json()).permission;
				return Response.json(session);
			}
			if (path === "/agent")
				return Response.json([
					{ name: "build", permission: [{ permission: "read", pattern: ".env", action: "deny" }] },
				]);
			if (path === "/config") return Response.json(configBody);
			if (path === "/path")
				return Response.json({
					home: tmpdir(),
					state: "",
					config: "",
					worktree: workspace.path,
					directory: workspace.path,
				});
			if (path === `/session/${id}/message` && request.method === "GET")
				return Response.json(existsSync(imported) ? JSON.parse(readFileSync(imported, "utf8")).messages : []);
			if (path === "/config/providers")
				return Response.json({
					providers: [
						{
							id: "prov",
							models: {
								"model-a": {
									name: "Local",
									capabilities: { reasoning: false, input: { image: false } },
									limit: { context: Number(request.headers.get("x-test-model-window")), output: 4096 },
								},
							},
						},
					],
					default: { prov: "model-a" },
				});
			if (path === `/session/${id}/summarize`) {
				summaries.push(await request.json());
				return Response.json(true);
			}
			if (path === `/session/${id}/prompt_async` && flow.mode === "reply") {
				prompt = await request.json();
				const messageID = `msg_${++replies}`;
				const time = Date.now();
				event("message.part.updated", {
					part: {
						id: `prt_${replies}`,
						sessionID: id,
						messageID,
						type: "text",
						text: "done",
						time: { start: time, end: time },
					},
				});
				event("message.updated", {
					info: {
						id: messageID,
						sessionID: id,
						role: "assistant",
						time: { created: time, completed: time },
						parentID: "msg_user",
						providerID: "prov",
						modelID: "model-a",
						mode: "build",
						agent: "build",
						path: { cwd: workspace.path, root: workspace.path },
						cost: 0,
						tokens: { input: flow.input, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
					},
				});
				event("session.idle", { sessionID: id });
				return new Response(null, { status: 204 });
			}
			if (path === `/session/${id}/prompt_async`) {
				prompt = await request.json();
				event("permission.asked", {
					id: "req1",
					sessionID: id,
					permission: "bash",
					metadata: { command: "pwd" },
					patterns: ["pwd"],
				});
				return new Response(null, { status: 204 });
			}
			if (path === "/permission/req1/reply") {
				reply = (await request.json()).reply;
				event("session.idle", { sessionID: id });
				return Response.json(true);
			}
			if (path === `/session/${id}/abort`) {
				aborts++;
				return Response.json(true);
			}
			throw new Error(`Unexpected OpenCode request: ${request.method} ${path}`);
		},
	};
	makeSdk = (window = 128_000) =>
		createOpencodeClient({
			...sdkOptions,
			headers: { "x-test-model-window": String(window) },
		});
	const runtime = host.host.pool.runtime("opencode") as OpenCodeRuntime;
	vi.spyOn(runtime.server, "client").mockResolvedValue(makeSdk());
});
afterEach(async () => {
	await host.close();
	rmSync(configDir, { recursive: true, force: true });
});

it("discovers OpenCode and isolates sessions by their native workspace directory", async () => {
	const { runtimes } = await client.request("runtime.list", {});
	expect(runtimes.find((r) => r.id === "opencode")).toMatchObject({ name: "OpenCode", available: true });
	const { sessions } = await client.request("session.list", { workspaceId: workspace.id });
	expect(sessions.map((s) => s.id)).toEqual([id]);
	await expect(
		client.request("session.open", { workspaceId: workspace.id, sessionId: "ses_other" }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it.each(["deny", "abort"])("handles %s while OpenCode waits for approval", async (action) => {
	const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "opencode" });
	const rec = new Recorder();
	await client.subscribe(session.id, rec.handler);
	await client.request("session.prompt", {
		sessionId: id,
		text: "Check directory",
		images: [{ type: "image", mimeType: "image/png", data: "YWJj" }],
	});
	const frame = await rec.waitForType("ui.request");
	expect(frame.event.request).toMatchObject({ kind: "approval", approval: { toolName: "bash" } });
	expect(rules).toContainEqual({ permission: "read", pattern: ".env", action: "deny" });
	expect(prompt.parts).toContainEqual({ type: "file", mime: "image/png", url: "data:image/png;base64,YWJj" });
	await expect(client.request("session.prompt", { sessionId: id, text: "busy" })).rejects.toMatchObject({
		code: "CONFLICT",
	});
	if (action === "abort") {
		await client.request("session.abort", { sessionId: id });
		expect(aborts).toBe(1);
		expect(reply).toBeUndefined();
	} else {
		await client.request("ui.respond", {
			sessionId: id,
			requestId: (frame.event.request as { id: string }).id,
			response: { decision: "deny" },
		});
		await rec.waitForType("agent_settled");
		expect(reply).toBe("reject");
	}
	expect(rules).toEqual([]);
	expect((await client.request("session.snapshot", { sessionId: id })).session.state).toBe("idle");
});

it("predicts the next prompt in a throwaway session outside the workspace with every tool denied (1.76)", async () => {
	await client.request("suggestions.set", { enabled: true });
	configBody = { small_model: "prov/small" };
	flow = { mode: "reply", input: 1000 };
	const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "opencode" });
	const rec = new Recorder();
	await client.subscribe(session.id, rec.handler);
	await client.request("session.prompt", { sessionId: id, text: "Fix the bug" });
	const frame = await rec.waitFor((f) => f.event.type === "session.suggestion" && f.event.text !== undefined);
	expect(frame.event.text).toBe("Run the tests");
	expect(scratch.created).toEqual([
		{
			directory: tmpdir(),
			body: { title: "Pier prompt suggestion", permission: [{ permission: "*", pattern: "*", action: "deny" }] },
		},
	]);
	expect(scratch.prompts).toHaveLength(1);
	expect(scratch.prompts[0]).toMatchObject({ model: { providerID: "prov", modelID: "small" }, tools: { "*": false } });
	const text = JSON.stringify(scratch.prompts[0]?.parts);
	expect(text).toContain("User: Fix the bug");
	expect(text).toContain("Assistant: done");
	await expect.poll(() => scratch.deleted).toBe(1);
	expect((await client.request("session.snapshot", { sessionId: id })).suggestion).toBe("Run the tests");

	// Without a small model the session's model predicts.
	configBody = {};
	const from = rec.mark();
	await client.request("session.prompt", { sessionId: id, text: "Run the tests" });
	await rec.waitFor((f) => f.event.type === "session.suggestion" && f.event.text !== undefined, from);
	expect(scratch.prompts[1]).toMatchObject({ model: { providerID: "prov", modelID: "model-a" } });
});

it("restarts the OpenCode server after its configuration changes, once no turn runs", async () => {
	const runtime = host.host.pool.runtime("opencode") as OpenCodeRuntime;
	const restart = vi.spyOn(runtime.server, "restart").mockResolvedValue();
	const change = (model: string) =>
		client.request("agentConfig.update", {
			runtime: "opencode",
			scope: "user",
			changes: [{ path: ["model"], value: model }],
		});
	const get = await client.request("agentConfig.get", { runtime: "opencode" });
	expect(get).toMatchObject({ format: "jsonc", configDir, available: true });

	await change("a/one");
	expect(restart).toHaveBeenCalledTimes(1);

	const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "opencode" });
	const rec = new Recorder();
	await client.subscribe(session.id, rec.handler);
	await client.request("session.prompt", { sessionId: id, text: "Check directory" });
	const frame = await rec.waitForType("ui.request");
	await change("a/two");
	expect(restart).toHaveBeenCalledTimes(1);
	await client.request("ui.respond", {
		sessionId: id,
		requestId: (frame.event.request as { id: string }).id,
		response: { decision: "deny" },
	});
	await rec.waitForType("agent_settled");
	await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(2));
});

it("uses the session window for prompts and compaction and restores the shared OpenCode server on reset", async () => {
	const runtime = host.host.pool.runtime("opencode") as OpenCodeRuntime;
	const scoped = vi.spyOn(runtime.server, "withModelWindows").mockImplementation((_targets, size) => {
		const server = new OpenCodeServer(() => undefined);
		vi.spyOn(server, "client").mockResolvedValue(makeSdk(size));
		return server;
	});
	await client.request("session.create", { workspaceId: workspace.id, runtime: "opencode" });
	await client.request("model.set", { sessionId: id, provider: "prov", modelId: "model-a" });
	const rec = new Recorder();
	await client.subscribe(id, rec.handler);
	flow = { mode: "reply", input: 1000 };
	for (const size of [1_000_000, 80_000, null]) {
		await client.request("session.setContextWindow", { sessionId: id, contextWindow: size });
		const from = rec.mark();
		await client.request("session.prompt", { sessionId: id, text: "hello" });
		await rec.waitForType("agent_settled", from);
		expect((await client.request("session.snapshot", { sessionId: id })).contextInfo?.contextWindow).toBe(
			size ?? 128_000,
		);
		if (size !== null) {
			expect(scoped).toHaveBeenLastCalledWith(
				[{ provider: "prov", id: "model-a", limit: { context: 128_000, output: 4096 } }],
				size,
			);
			await client.request("session.compact", { sessionId: id });
		}
	}
	expect(scoped).toHaveBeenCalledTimes(4);
	expect(summaries).toHaveLength(2);
	expect((await runtime.listModels(workspace.path))[0]?.contextWindow).toBe(128_000);
});

it("compacts with OpenCode's summary once a turn ends past the context limit (1.64)", async () => {
	const { runtimes } = await client.request("runtime.list", {});
	expect(runtimes.find((r) => r.id === "opencode")?.capabilities).toMatchObject({
		compact: true,
		contextLimit: { min: 64_000, enforcement: "turn" },
	});
	const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime: "opencode" });
	const rec = new Recorder();
	await client.subscribe(session.id, rec.handler);
	const { contextInfo } = await client.request("contextLimit.set", { sessionId: id, limit: 64_000 });
	expect(contextInfo).toEqual({ autoCompaction: "configured", contextLimit: 64_000, compactionThreshold: 64_000 });

	// Below the limit: nothing happens.
	flow = { mode: "reply", input: 30_000 };
	await client.request("session.prompt", { sessionId: id, text: "small" });
	await rec.waitForType("agent_settled");
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect(summaries).toEqual([]);

	// Past it: OpenCode summarizes with the reply's model and does not continue on its own.
	flow = { mode: "reply", input: 70_000 };
	let from = rec.mark();
	await client.request("session.prompt", { sessionId: id, text: "large" });
	const end = await rec.waitForType("compaction_end", from);
	expect(end.event).toMatchObject({ reason: "threshold", aborted: false, result: { tokensBefore: 70_100 } });
	expect(summaries).toEqual([{ providerID: "prov", modelID: "model-a", auto: false }]);
	await vi.waitFor(async () =>
		expect((await client.request("session.snapshot", { sessionId: id })).session.state).toBe("idle"),
	);
	const snapshot = await client.request("session.snapshot", { sessionId: id });
	expect(snapshot.messages.at(-1)).toMatchObject({ role: "compactionSummary", tokensBefore: 70_100 });

	// Manual compaction works too, also without a limit.
	await client.request("contextLimit.set", { sessionId: id, limit: null });
	from = rec.mark();
	expect(await client.request("session.compact", { sessionId: id })).toEqual({ summary: "", tokensBefore: 0 });
	expect(rec.frames.slice(from).find((f) => f.event.type === "compaction_start")?.event).toMatchObject({
		reason: "manual",
	});
	expect(summaries).toHaveLength(2);

	// Lowering the limit below the current context compacts at once.
	from = rec.mark();
	await client.request("session.prompt", { sessionId: id, text: "large again" });
	await rec.waitForType("agent_settled", from);
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect(summaries).toHaveLength(2);
	from = rec.mark();
	await client.request("contextLimit.set", { sessionId: id, limit: 64_000 });
	await rec.waitForType("compaction_end", from);
	expect(summaries).toHaveLength(3);
});

it("shows OpenCode's stored compactions as compaction markers", async () => {
	const { OpenCodeTranscript } = await import("../src/opencode/transcript.ts");
	const { LiveTranscript } = await import("../src/runtimes/live-transcript.ts");
	const transcript = new LiveTranscript(
		() => {},
		() => ({ provider: "opencode" }),
	);
	const base = { sessionID: id, time: { created: 5 } };
	const assistant = {
		...base,
		role: "assistant",
		parentID: "u2",
		providerID: "p",
		modelID: "m",
		mode: "compaction",
		agent: "compaction",
		path: { cwd: "/", root: "/" },
		cost: 0,
		tokens: { input: 9000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
	};
	new OpenCodeTranscript(transcript).history([
		{
			info: { ...base, id: "u1", role: "user", agent: "build", model: { providerID: "p", modelID: "m" } },
			parts: [{ id: "t1", sessionID: id, messageID: "u1", type: "text", text: "hello" }],
		},
		{
			info: { ...base, id: "u2", role: "user", agent: "build", model: { providerID: "p", modelID: "m" } },
			parts: [{ id: "c1", sessionID: id, messageID: "u2", type: "compaction", auto: true }],
		},
		{
			info: { ...assistant, id: "a1", summary: true, time: { created: 6, completed: 7 } },
			parts: [{ id: "t2", sessionID: id, messageID: "a1", type: "text", text: "## Summary" }],
		},
		{
			info: { ...assistant, id: "a2", time: { created: 10, completed: 2010 } },
			parts: [{ id: "t3", sessionID: id, messageID: "a2", type: "text", text: "done" }],
		},
	] as never);
	expect(transcript.messages.map((m) => m.role)).toEqual(["user", "compactionSummary", "assistant"]);
	expect(transcript.messages[2]).toMatchObject({ durationMs: 2000, usage: { output: 50 } });
	expect(transcript.messages[1]).toMatchObject({ summary: "## Summary", timestamp: 6 });
});

it.skipIf(process.platform === "win32")(
	"takes a conversation in OpenCode's own format through `opencode import` (1.87)",
	async () => {
		configBody = { model: "prov/model-a" };
		const runtime = host.host.pool.runtime("opencode") as OpenCodeRuntime;
		const script = join(configDir, "opencode");
		writeFileSync(
			script,
			`#!${process.execPath}\nconst fs = require("node:fs");\nif (process.argv[2] !== "import") process.exit(2);\nfs.copyFileSync(process.argv[3], ${JSON.stringify(imported)});\nconsole.log("Imported session: ses_pier");\n`,
		);
		chmodSync(script, 0o755);
		vi.spyOn(runtime, "executable").mockReturnValue(script);
		const source = await samplePiSession(host, workspace);
		const { session, handoff } = await client.request("session.handoff", {
			workspaceId: workspace.id,
			sessionId: source.id,
			runtime: "opencode",
		});
		expect(handoff).toMatchObject({ mode: "native", turns: 2, nativeTurns: 2 });
		expect(session).toMatchObject({ id, runtime: "opencode", pendingHandoff: { mode: "native", runtime: "pi" } });
		const file = JSON.parse(readFileSync(imported, "utf8")) as {
			info: { id: string };
			messages: Array<{ info: { role: string; model?: unknown }; parts: Array<Record<string, unknown>> }>;
		};
		expect(file.info.id).toBe(id);
		expect(file.messages.filter((m) => m.info.role === "user").map((m) => m.info.model)).toEqual([
			{ providerID: "prov", modelID: "model-a" },
			{ providerID: "prov", modelID: "model-a" },
		]);
		const tools = file.messages.flatMap((m) => m.parts.filter((p) => p.type === "tool").map((p) => p.tool));
		expect(tools).toEqual(["read", "edit", "bash", "grep"]);
		const snapshot = await client.request("session.snapshot", { sessionId: id });
		const calls = snapshot.messages.flatMap((m) => {
			const message = m as { role: string; content?: Array<{ type: string; name?: string }> };
			return message.role === "assistant" ? (message.content ?? []).filter((p) => p.type === "toolCall") : [];
		});
		expect(calls.map((c) => c.name)).toEqual(["read", "edit", "bash", "grep"]);
	},
);
