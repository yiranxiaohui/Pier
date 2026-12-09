import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, InMemoryCredentialStore, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { PiEnvironment } from "../src/pi/environment.ts";
import {
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	idleTimeoutStream,
	StreamIdleTimeoutError,
	setStreamIdleTimeoutLog,
	streamIdleTimeoutFor,
	withIdleTimeoutBody,
} from "../src/pi/stream-idle-timeout.ts";
import { testPiLoader } from "./helpers.ts";

const encoder = new TextEncoder();

function chunk(delta: Record<string, unknown>, finish: string | null = null): string {
	const body = {
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 0,
		model: "idle-model",
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
	return `data: ${JSON.stringify(body)}\n\n`;
}

/** How the fake OpenAI-compatible server answers the n-th request (0-based). */
type Reply = "stall" | "complete";

interface FakeServer {
	baseUrl: string;
	requests: number;
	close(): Promise<void>;
}

/** An OpenAI-compatible `/chat/completions` that streams one delta and then stops sending, or completes. */
function startServer(replies: Reply[]): Promise<FakeServer> {
	const open = new Set<ServerResponse>();
	const state = { requests: 0 };
	const server: Server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			const reply = replies[state.requests] ?? "complete";
			state.requests++;
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			res.write(chunk({ role: "assistant", content: "Hel" }));
			if (reply === "stall") {
				// Headers and a first delta, then nothing: the connection stays open.
				open.add(res);
				res.on("close", () => open.delete(res));
				return;
			}
			res.write(chunk({ content: "lo" }));
			res.write(chunk({}, "stop"));
			res.end("data: [DONE]\n\n");
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve({
				baseUrl: `http://127.0.0.1:${port}/v1`,
				get requests() {
					return state.requests;
				},
				close: () =>
					new Promise<void>((done) => {
						for (const res of open) res.destroy();
						server.closeAllConnections();
						server.close(() => done());
					}),
			});
		});
	});
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(replies: Reply[], settings: Parameters<typeof SettingsManager.inMemory>[0] = {}) {
	const server = await startServer(replies);
	cleanups.push(() => server.close());
	const root = mkdtempSync(join(tmpdir(), "pier-idle-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const modelsPath = join(agentDir, "models.json");
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				idle: {
					api: "openai-completions",
					baseUrl: server.baseUrl,
					apiKey: "test-key",
					models: [{ id: "idle-model", contextWindow: 128_000, maxTokens: 1024 }],
				},
			},
		}),
	);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath,
		refreshOnCreate: false,
	});
	const settingsManager = SettingsManager.inMemory({
		defaultProvider: "idle",
		defaultModel: "idle-model",
		...settings,
	});
	const env = await PiEnvironment.create({
		loader: testPiLoader(),
		agentDir,
		modelsPath,
		modelRuntime,
		settingsManager: () => settingsManager,
		sessionDir: join(root, "sessions"),
		isolated: true,
	});
	const model = env.modelRuntime.getModel("idle", "idle-model");
	if (!model) throw new Error("test model missing");
	return { server, env, model, root };
}

const context = { messages: [{ role: "user" as const, content: "hi", timestamp: Date.now() }] };

describe("the idle timeout of a model call", () => {
	it("follows the request timeout pi passes, and is off when pi disables it", () => {
		expect(streamIdleTimeoutFor(undefined)).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
		expect(streamIdleTimeoutFor({})).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
		expect(streamIdleTimeoutFor({ timeoutMs: 120_000 })).toBe(120_000);
		expect(streamIdleTimeoutFor({ timeoutMs: 0 })).toBeUndefined();
		// pi passes the largest timer delay when `httpIdleTimeoutMs` is 0 ("disabled").
		expect(streamIdleTimeoutFor({ timeoutMs: 2_147_483_647 })).toBeUndefined();
		expect(streamIdleTimeoutFor({ timeoutMs: Number.NaN })).toBeUndefined();
	});
});

describe("idleTimeoutStream", () => {
	it("fails a body that stops sending and cancels it", async () => {
		let cancelled: unknown;
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode("first"));
			},
			cancel(reason) {
				cancelled = reason;
			},
		});
		const timedOut: StreamIdleTimeoutError[] = [];
		const reader = idleTimeoutStream(source, 50, (error) => timedOut.push(error)).getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
		const started = Date.now();
		const error = await reader.read().then(
			() => undefined,
			(reason: unknown) => reason,
		);
		expect(error).toBeInstanceOf(StreamIdleTimeoutError);
		expect(Date.now() - started).toBeGreaterThanOrEqual(40);
		expect(cancelled).toBe(error);
		expect(timedOut).toEqual([error]);
	});

	it("does not count the time a slow reader takes", async () => {
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode("a"));
				controller.enqueue(encoder.encode("b"));
				controller.close();
			},
		});
		const reader = idleTimeoutStream(source, 30).getReader();
		const parts: string[] = [];
		for (;;) {
			await new Promise((resolve) => setTimeout(resolve, 60));
			const { done, value } = await reader.read();
			if (done) break;
			parts.push(new TextDecoder().decode(value));
		}
		expect(parts).toEqual(["a", "b"]);
	});

	it("passes errors of the original through", async () => {
		const failure = new Error("socket hang up");
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(failure);
			},
		});
		await expect(idleTimeoutStream(source, 1000).getReader().read()).rejects.toBe(failure);
	});

	it("keeps the response's status, headers and URL", async () => {
		const original = new Response("hello", { status: 201, statusText: "Created", headers: { "x-test": "1" } });
		Object.defineProperty(original, "url", { value: "https://example.test/v1/chat" });
		const guarded = withIdleTimeoutBody(original, 1000);
		expect(guarded).not.toBe(original);
		expect(guarded.status).toBe(201);
		expect(guarded.statusText).toBe("Created");
		expect(guarded.headers.get("x-test")).toBe("1");
		expect(guarded.url).toBe("https://example.test/v1/chat");
		expect(await guarded.text()).toBe("hello");
		// Nothing to guard without a body.
		const empty = new Response(null, { status: 204 });
		expect(withIdleTimeoutBody(empty, 1000)).toBe(empty);
	});
});

describe("pi's model calls in the Host", () => {
	it("fail with a retryable error when the response stops sending", async () => {
		const { env, model, server } = await setup(["stall"]);
		const logged: string[] = [];
		cleanups.push(setStreamIdleTimeoutLog((message) => logged.push(message)));
		const started = Date.now();
		const reply: AssistantMessage = await env.modelRuntime.completeSimple(model, context, { timeoutMs: 300 });
		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toMatch(/timed out after 0.3s of inactivity/);
		expect(isRetryableAssistantError(reply)).toBe(true);
		expect(Date.now() - started).toBeLessThan(5000);
		expect(logged).toEqual([
			`model response from ${new URL(server.baseUrl).origin} sent no data for 300 ms; failing it so pi retries`,
		]);
	});

	it("still report a stop by the user as aborted", async () => {
		const { env, model } = await setup(["stall"]);
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 100);
		const reply = await env.modelRuntime.completeSimple(model, context, {
			timeoutMs: 60_000,
			signal: controller.signal,
		});
		expect(reply.stopReason).toBe("aborted");
	});

	it("leave other requests of the Host alone", async () => {
		const { server } = await setup(["stall"]);
		const controller = new AbortController();
		const response = await fetch(`${server.baseUrl}/chat/completions`, {
			method: "POST",
			body: "{}",
			signal: controller.signal,
		});
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		await reader.read();
		const next = reader.read().then(
			() => "data",
			() => "error",
		);
		const outcome = await Promise.race([next, new Promise((resolve) => setTimeout(() => resolve("waiting"), 400))]);
		expect(outcome).toBe("waiting");
		controller.abort();
		await next;
	});

	it("are retried by pi's session after the timeout", async () => {
		const { env, server, root } = await setup(["stall", "complete"], {
			httpIdleTimeoutMs: 300,
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 },
		});
		const runtime = await env.createRuntime({
			cwd: root,
			sessionManager: SessionManager.inMemory(root),
			extensions: () => [],
		});
		cleanups.push(() => runtime.dispose());
		const events: string[] = [];
		const unsubscribe = runtime.session.subscribe((event) => {
			if (event.type === "auto_retry_start") events.push(`retry: ${event.errorMessage}`);
		});
		cleanups.push(unsubscribe);
		await runtime.session.prompt("hi");
		const last = runtime.session.messages.at(-1) as AssistantMessage;
		expect(last.role).toBe("assistant");
		expect(last.stopReason).toBe("stop");
		expect(last.content).toEqual([expect.objectContaining({ type: "text", text: "Hello" })]);
		expect(server.requests).toBe(2);
		expect(events).toEqual([expect.stringMatching(/timed out after 0.3s of inactivity/)]);
	});
});
