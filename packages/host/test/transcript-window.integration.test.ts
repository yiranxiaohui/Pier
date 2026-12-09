import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	buildTranscript,
	ChatController,
	type ChatHooks,
	type ChatState,
	cacheableChatState,
	sessionUsage,
} from "@pier/chat-state";
import type { PierClient } from "@pier/client";
import type { SessionSnapshot, SessionSummary, WorkspaceInfo } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall, noisePng, startTestHost, type TestHost } from "./helpers.ts";

function hooks(): ChatHooks {
	return { onReplaced: () => {}, onSettled: () => {}, onChange: () => {}, onError: () => {} };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("Timed out");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function snapshotsOf(c: PierClient): SessionSnapshot[] {
	const snapshots: SessionSnapshot[] = [];
	c.onEvent((frame) => {
		if (frame.event.type === "session.snapshot") snapshots.push(frame.event.snapshot as SessionSnapshot);
	});
	return snapshots;
}

describe("long transcripts (1.85)", () => {
	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;

	beforeEach(async () => {
		t = await startTestHost({ tokensPerSecond: 5000 });
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir })).workspace;
	});
	afterEach(() => t.close());

	/** A session of `turns` turns, each a question, a tool call, its result and an answer (4 messages). */
	async function longSession(turns: number): Promise<SessionSummary> {
		writeFileSync(join(t.workspaceDir, "notes.txt"), "hello\n");
		const { session } = await client.request("session.create", { workspaceId: workspace.id });
		for (let i = 0; i < turns; i++) {
			t.faux.setResponses([
				fauxAssistantMessage([fauxText(`Reading ${i}.`), fauxToolCall("read", { path: "notes.txt" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(`Answer ${i}.`),
			]);
			await client.request("session.prompt", { sessionId: session.id, text: `question ${i}` });
			await until(async () => {
				const s = await client.request("session.snapshot", { sessionId: session.id });
				return s.session.state === "idle" && JSON.stringify(s.messages.at(-1)).includes(`Answer ${i}.`);
			});
		}
		return session;
	}

	it("opens a long session with its last messages and reads the earlier ones as wanted", async () => {
		const session = await longSession(12);
		const full = await client.request("session.snapshot", { sessionId: session.id });
		const total = full.messages.length;
		expect(total).toBeGreaterThanOrEqual(48);
		expect(full.omittedMessages).toBeUndefined();

		const desktop = await t.connect();
		const snapshots = snapshotsOf(desktop);
		const chat = new ChatController(desktop, session, hooks(), undefined, { tail: 10, page: 10 });
		await chat.start();
		await until(() => chat.chat.loaded);
		const omitted = snapshots[0]?.omittedMessages ?? 0;
		expect(omitted).toBeGreaterThan(0);
		expect(snapshots[0]?.messages.length).toBeGreaterThanOrEqual(10);
		expect(snapshots[0]?.messages.length).toBe(total - omitted);
		// The cut never separates a tool result from its call.
		expect(chat.chat.messages[0]?.role).not.toBe("toolResult");
		expect(chat.chat.omittedMessages).toBe(omitted);
		expect(chat.hasEarlier).toBe(true);

		// The whole session's usage shows, and transcript keys count from its start.
		const whole: ChatState = { ...chat.chat, messages: full.messages as ChatState["messages"] };
		delete whole.omittedMessages;
		delete whole.omittedUsage;
		expect(sessionUsage(chat.chat)).toEqual(sessionUsage(whole));
		const wholeKeys = buildTranscript(whole).map((item) => item.key);
		expect(wholeKeys).toEqual(expect.arrayContaining(buildTranscript(chat.chat).map((item) => item.key)));

		let pages = 0;
		while (chat.hasEarlier) {
			expect(await chat.loadEarlier()).toBe(true);
			expect(chat.chat.messages[0]?.role).not.toBe("toolResult");
			expect(sessionUsage(chat.chat)).toEqual(sessionUsage(whole));
			if (++pages > 10) throw new Error("too many pages");
		}
		expect(pages).toBeGreaterThan(1);
		expect(chat.chat.messages).toEqual(full.messages);
		expect(chat.chat.omittedMessages).toBeUndefined();
		expect(buildTranscript(chat.chat).map((item) => item.key)).toEqual(wholeKeys);
		chat.dispose();
	});

	it("resumes a cached window with only the new messages, or the tail when it is far behind", async () => {
		const session = await longSession(8);
		const total = (await client.request("session.snapshot", { sessionId: session.id })).messages.length;
		const desktop = await t.connect();
		const chat = new ChatController(desktop, session, hooks(), undefined, { tail: 8, page: 8 });
		await chat.start();
		await until(() => chat.chat.loaded);
		const cached = JSON.parse(JSON.stringify(cacheableChatState(chat.chat))) as ChatState;
		const held = cached.messages.length;
		expect(cached.omittedMessages).toBe(total - held);
		chat.dispose();

		// One more turn while the session is reloaded: the cached window plus the new messages.
		await client.request("session.close", { sessionId: session.id });
		await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
		t.faux.setResponses([fauxAssistantMessage("Later answer.")]);
		await client.request("session.prompt", { sessionId: session.id, text: "later" });
		await until(
			async () => (await client.request("session.snapshot", { sessionId: session.id })).messages.length === total + 2,
		);

		const phone = await t.connect();
		const snapshots = snapshotsOf(phone);
		const again = new ChatController(phone, session, hooks(), cached, { tail: 8 });
		await again.start();
		await until(() => snapshots.length === 1 && again.chat.messages.length === held + 2);
		expect(snapshots[0]?.messagesFrom).toBe(total);
		expect(snapshots[0]?.messages).toHaveLength(2);
		expect(again.chat.omittedMessages).toBe(total - held);
		const full = await client.request("session.snapshot", { sessionId: session.id });
		expect(again.chat.messages).toEqual(full.messages.slice(total - held));
		again.dispose();

		// A cache from long ago (its prefix still matches) gets the tail instead of everything since.
		const { omittedMessages: _o, omittedUsage: _u, ...rest } = cached;
		const old: ChatState = { ...rest, epoch: "old", messages: full.messages.slice(0, 2) as ChatState["messages"] };
		const laptop = await t.connect();
		const laptopSnapshots = snapshotsOf(laptop);
		const third = new ChatController(laptop, session, hooks(), old, { tail: 8 });
		await third.start();
		await until(() => laptopSnapshots.length === 1);
		expect(laptopSnapshots[0]?.messagesFrom).toBeUndefined();
		expect(laptopSnapshots[0]?.omittedMessages).toBeGreaterThan(0);
		expect(third.chat.messages).toEqual(full.messages.slice(laptopSnapshots[0]?.omittedMessages));
		third.dispose();
	});

	it("says the transcript changed when the page a client asks for no longer fits", async () => {
		const session = await longSession(6);
		const total = (await client.request("session.snapshot", { sessionId: session.id })).messages.length;
		const desktop = await t.connect();
		await expect(
			desktop.request("session.messages", { sessionId: session.id, before: 12, fingerprint: "0000000000000000" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			desktop.request("session.messages", { sessionId: session.id, before: total + 50 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const page = await desktop.request("session.messages", { sessionId: session.id, before: total, limit: 100 });
		expect(page.start).toBe(0);
		expect(page.messages).toHaveLength(total);
		expect(page.omittedUsage).toBeUndefined();
	});

	it("sends larger images as references to clients that take them, and their data on request", async () => {
		const big = noisePng(64, 48);
		const small = noisePng(4, 4, 2);
		expect(big.length).toBeGreaterThan(8 * 1024);
		expect(small.length).toBeLessThan(8 * 1024);
		t.faux.setResponses([fauxAssistantMessage("Nice picture.")]);
		const { session } = await client.request("session.create", { workspaceId: workspace.id });

		const desktop = await t.connect({ imageRefs: true });
		const frames: Array<{ type: string; event: Record<string, unknown> }> = [];
		desktop.onEvent((frame) => frames.push({ type: frame.event.type, event: frame.event }));
		const chat = new ChatController(desktop, session, hooks());
		await chat.start();
		await until(() => chat.chat.loaded);
		await client.request("session.prompt", {
			sessionId: session.id,
			text: "look",
			images: [
				{ type: "image", data: big, mimeType: "image/png" },
				{ type: "image", data: small, mimeType: "image/png" },
			],
		});
		await until(() => chat.chat.messages.at(-1)?.role === "assistant" && chat.chat.runState === "idle");

		const sent = frames.find((f) => f.type === "message_end" && (f.event.message as { role?: string }).role === "user");
		const parts = (sent?.event.message as { content?: Array<Record<string, unknown>> } | undefined)?.content ?? [];
		const [bigPart, smallPart] = parts.filter((p) => p.type === "image");
		expect(bigPart).toMatchObject({ type: "image", mimeType: "image/png", data: "", width: 64, height: 48 });
		expect(bigPart?.ref).toEqual(expect.any(String));
		expect(bigPart?.size).toBe(Buffer.from(big, "base64").length);
		expect(smallPart).toMatchObject({ data: small });
		expect(JSON.stringify(frames)).not.toContain(big.slice(0, 200));

		// The snapshot carries the same reference; the data comes on request.
		const snapshot = await desktop.request("session.snapshot", { sessionId: session.id });
		expect(snapshot.messages).toEqual(chat.chat.messages);
		expect(await chat.image(String(bigPart?.ref))).toEqual({ mimeType: "image/png", data: big });
		await expect(desktop.request("session.image", { sessionId: session.id, ref: "unknown" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});

		// Clients that did not ask still get the data inline.
		const plain = await client.request("session.snapshot", { sessionId: session.id });
		expect(JSON.stringify(plain.messages)).toContain(big);

		// A reloaded session (new host process state) still finds the image, and a cached transcript
		// with references matches the host's.
		const cached = cacheableChatState(chat.chat);
		chat.dispose();
		await client.request("session.close", { sessionId: session.id });
		const phone = await t.connect({ imageRefs: true });
		const snapshots = snapshotsOf(phone);
		const again = new ChatController(phone, session, hooks(), cached);
		await again.start();
		await until(() => snapshots.length === 1);
		expect(snapshots[0]?.messagesFrom).toBe(cached?.messages.length);
		expect(await phone.request("session.image", { sessionId: session.id, ref: String(bigPart?.ref) })).toEqual({
			mimeType: "image/png",
			data: big,
		});
		again.dispose();
	});
});
