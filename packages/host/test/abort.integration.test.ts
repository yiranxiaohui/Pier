import { ChatController, type ChatHooks } from "@pier/chat-state";
import type { PierClient } from "@pier/client";
import { PierProtocolError, type SessionRunState, type WorkspaceInfo } from "@pier/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { PiManagedSession } from "../src/pi/pi-session.ts";
import { deferred, fauxAssistantMessage, Recorder, startTestHost, type TestHost } from "./helpers.ts";

/** Stopping a run: the host answers in time, and clients end up showing what the host has. */
describe("stopping a run", () => {
	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;

	async function start(options: Parameters<typeof startTestHost>[0] = {}) {
		t = await startTestHost(options);
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir })).workspace;
	}
	afterEach(() => t?.close());

	/** A reply that waits for `gate` and, like a provider that hangs, ignores the abort signal. */
	function stuckReply() {
		const gate = deferred<void>();
		t.faux.setResponses([
			async () => {
				await gate.promise;
				return fauxAssistantMessage("finally");
			},
		]);
		return gate;
	}

	it("fails with TIMEOUT when the agent does not stop in time, and reports the run once it ends", async () => {
		await start({ abortWaitMs: 200 });
		const gate = stuckReply();
		const { session } = await client.request("session.create", { workspaceId: workspace.id });
		const rec = new Recorder();
		await client.subscribe(session.id, rec.handler, { workspaceId: workspace.id });
		await client.request("session.prompt", { sessionId: session.id, text: "wait" });
		await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "streaming");

		const started = Date.now();
		const error = await client.request("session.abort", { sessionId: session.id }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PierProtocolError);
		expect((error as PierProtocolError).code).toBe("TIMEOUT");
		expect((error as PierProtocolError).message).toContain("0.2 秒内没有停下");
		expect(Date.now() - started).toBeLessThan(5000);
		expect((await client.request("host.logs")).lines.some((l) => l.includes("still streaming 0.2 s after"))).toBe(true);

		// The stop goes on: once the reply comes, the run ends as stopped.
		gate.resolve();
		await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle");
		await until(async () => (await client.request("host.logs")).lines.some((l) => l.includes("stopped late")));
	});

	it("reports a pi run that went idle without an event as idle once it is stopped", async () => {
		await start();
		const { session } = await client.request("session.create", { workspaceId: workspace.id });
		const managed = t.host.pool.get(session.id);
		if (!(managed instanceof PiManagedSession)) throw new Error("Expected a pi session");
		const rec = new Recorder();
		await client.subscribe(session.id, rec.handler, { workspaceId: workspace.id });
		await rec.waitForType("session.snapshot");
		// What Pier was left with when a run pi had started failed before it ran: pi idle, no event.
		(managed as unknown as { setRunState(state: SessionRunState): void }).setRunState("streaming");
		expect(managed.session.isIdle).toBe(true);
		const from = rec.mark();

		expect(await client.request("session.abort", { sessionId: session.id })).toEqual({ aborted: true });
		await rec.waitFor((f) => f.event.type === "session.status" && f.event.state === "idle", from);
		expect((await client.request("session.snapshot", { sessionId: session.id })).session.state).toBe("idle");
	});

	it("shows what the host has when a stop answers while the view missed the end of the run", async () => {
		await start();
		const gate = stuckReply();
		const errors: string[] = [];
		const { session } = await client.request("session.create", { workspaceId: workspace.id });
		const chat = new ChatController(client, session, hooks(errors));
		await chat.start();
		await until(() => chat.chat.loaded);
		await client.request("session.prompt", { sessionId: session.id, text: "wait" });
		await until(() => chat.chat.runState === "streaming");
		// The host stops sending this view the session's events (as frames lost on the way would).
		await client.request("session.unsubscribe", { sessionId: session.id });
		gate.resolve();
		const driver = await t.connect();
		await until(
			async () => (await driver.request("session.snapshot", { sessionId: session.id })).session.state === "idle",
		);
		expect(chat.chat.runState).toBe("streaming");

		await chat.abort();
		expect(errors).toEqual([]);
		const snapshot = await driver.request("session.snapshot", { sessionId: session.id });
		await until(() => chat.chat.seq === snapshot.seq);
		expect(chat.chat.runState).toBe("idle");
		expect(chat.chat.messages).toEqual(snapshot.messages);
		chat.dispose();
	});

	it("says the agent did not stop, and keeps the view in step with the host", async () => {
		await start({ abortWaitMs: 200 });
		const gate = stuckReply();
		const errors: string[] = [];
		const { session } = await client.request("session.create", { workspaceId: workspace.id });
		const chat = new ChatController(client, session, hooks(errors));
		await chat.start();
		await until(() => chat.chat.loaded);
		await client.request("session.prompt", { sessionId: session.id, text: "wait" });
		await until(() => chat.chat.runState === "streaming");

		await chat.abort();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatch(/^中止失败：已请求停止，但 Agent 在 0\.2 秒内没有停下/);
		expect(chat.chat.runState).toBe("streaming");

		gate.resolve();
		await until(() => chat.chat.runState === "idle");
		chat.dispose();
	});
});

function hooks(errors: string[]): ChatHooks {
	return { onReplaced() {}, onSettled() {}, onChange() {}, onError: (m) => errors.push(m) };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
