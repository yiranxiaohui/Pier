/* biome-ignore-all lint/complexity/useLiteralKeys: Seed store clients and chats without changing the public API. */
import type { ChatController } from "@pier/chat-state";
import type { PierClient } from "@pier/client";
import type { SessionSummary } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../src/lib/bridge.ts";
import { HANDOFF_PROMPT, LOCAL_NODE, PierStore } from "../src/lib/store.tsx";

function summary(id: string, runtime: string, extra: Partial<SessionSummary> = {}): SessionSummary {
	return {
		id,
		workspaceId: "workspace",
		cwd: "/workspace",
		createdAt: "",
		modifiedAt: "",
		messageCount: 2,
		firstMessage: "fix the login page",
		active: true,
		state: "idle",
		runtime,
		...extra,
	};
}

const source = summary("source", "claude-code", { name: "Login" });
const pendingSession = summary("pending", "codex", {
	name: "接续：Login",
	firstMessage: "",
	messageCount: 0,
	pendingHandoff: { sessionId: "source", runtime: "claude-code", title: "Login" },
});
const blank = summary("blank", "pi", { firstMessage: "", messageCount: 0 });
const nativeSession = summary("native", "codex", {
	name: "接续：Login",
	pendingHandoff: { sessionId: "source", runtime: "claude-code", title: "Login", mode: "native" },
});

function setup() {
	const store = new PierStore({ kind: "browser" } as Bridge);
	const request = vi.fn(async (method: string, params: { sessionId?: string; runtime?: string }): Promise<unknown> => {
		if (method === "session.list") return { sessions: [] };
		if (method === "session.delete") return { deleted: true };
		if (method === "session.open") return { session: source };
		if (method === "session.create") return { session: summary("created", params.runtime ?? "pi") };
		return {
			session: summary("continued", params.runtime ?? "pi", {
				pendingHandoff: { sessionId: "source", runtime: "claude-code" },
			}),
		};
	});
	store["clients"].set(LOCAL_NODE, { request } as unknown as PierClient);
	store["set"]({
		workspaceNodes: { workspace: LOCAL_NODE },
		sessions: { workspace: [source, pendingSession, blank, nativeSession] },
	});
	const chat = (session: SessionSummary, messages: unknown[]) =>
		store["chats"].set(session.id, {
			chat: { loaded: true, messages, session },
			dispose: vi.fn(),
		} as unknown as ChatController);
	chat(source, [{ role: "user" }, { role: "assistant" }]);
	chat(pendingSession, []);
	chat(blank, []);
	chat(nativeSession, [{ role: "user" }, { role: "assistant" }]);
	return { store, request };
}

const calls = (request: ReturnType<typeof setup>["request"]) =>
	request.mock.calls.filter(([method]) => method !== "session.list");

beforeEach(() => {
	vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
	vi.useFakeTimers();
});
afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("switching the agent of a session (1.81)", () => {
	it("hands a conversation to the agent in a new session, with the draft", async () => {
		const { store, request } = setup();
		const draft = { text: "only fix the tests", images: [] };
		store.saveDraft("source", draft);
		expect(await store.switchAgent(source, "codex", draft)).toBe(true);
		expect(calls(request)).toEqual([
			["session.handoff", { workspaceId: "workspace", sessionId: "source", runtime: "codex" }],
		]);
		expect(store.getState().selectedSessionId).toBe("continued");
		expect(store.draft("continued")).toEqual(draft);
		expect(store.draft("source").text).toBe("");
		// The conversation it continues stays.
		expect(store.getState().sessions.workspace?.some((s) => s.id === "source")).toBe(true);
	});

	it("starts the first message of a handoff without a draft", async () => {
		const { store } = setup();
		await store.switchAgent(source, "pi", { text: "", images: [] });
		expect(store.draft("continued").text).toBe(HANDOFF_PROMPT);
	});

	it("replaces a session with nothing in it by one of the other agent", async () => {
		const { store, request } = setup();
		await store.switchAgent(blank, "codex", { text: "hello", images: [] });
		await vi.runAllTimersAsync();
		expect(calls(request)).toEqual([
			["session.create", { workspaceId: "workspace", runtime: "codex" }],
			["session.delete", { workspaceId: "workspace", sessionId: "blank" }],
		]);
		expect(store.getState().selectedSessionId).toBe("created");
		expect(store.draft("created").text).toBe("hello");
		expect(store.getState().sessions.workspace?.some((s) => s.id === "blank")).toBe(false);
	});

	it("switches a handoff that has not started back to its source, or hands the source to another agent", async () => {
		let { store, request } = setup();
		await store.switchAgent(pendingSession, "claude-code", { text: HANDOFF_PROMPT, images: [] });
		await vi.runAllTimersAsync();
		expect(calls(request)).toEqual([
			["session.open", { workspaceId: "workspace", sessionId: "source" }],
			["session.delete", { workspaceId: "workspace", sessionId: "pending" }],
		]);
		expect(store.getState().selectedSessionId).toBe("source");
		// The prepared first message is not taken back.
		expect(store.draft("source").text).toBe("");

		({ store, request } = setup());
		await store.switchAgent(pendingSession, "pi", { text: HANDOFF_PROMPT, images: [] });
		await vi.runAllTimersAsync();
		expect(calls(request)).toEqual([
			["session.handoff", { workspaceId: "workspace", sessionId: "source" }],
			["session.delete", { workspaceId: "workspace", sessionId: "pending" }],
		]);
		expect(store.getState().selectedSessionId).toBe("continued");
		expect(store.draft("continued").text).toBe(HANDOFF_PROMPT);
	});

	it("treats a converted conversation that has not continued like a pending handoff (1.87)", async () => {
		let { store, request } = setup();
		await store.switchAgent(nativeSession, "claude-code", { text: HANDOFF_PROMPT, images: [] });
		await vi.runAllTimersAsync();
		expect(calls(request)).toEqual([
			["session.open", { workspaceId: "workspace", sessionId: "source" }],
			["session.delete", { workspaceId: "workspace", sessionId: "native" }],
		]);
		expect(store.getState().selectedSessionId).toBe("source");

		({ store, request } = setup());
		await store.switchAgent(nativeSession, "pi", { text: "only the tests", images: [] });
		await vi.runAllTimersAsync();
		expect(calls(request)).toEqual([
			["session.handoff", { workspaceId: "workspace", sessionId: "source" }],
			["session.delete", { workspaceId: "workspace", sessionId: "native" }],
		]);
		expect(store.draft("continued").text).toBe("only the tests");

		// Once it continued (no pending handoff), it is handed on as a conversation of its own.
		({ store, request } = setup());
		const continued = summary("native", "codex", { name: "接续：Login" });
		store["set"]({ sessions: { workspace: [source, continued] } });
		store["chats"].set("native", {
			chat: { loaded: true, messages: [{ role: "user" }, { role: "assistant" }], session: continued },
			dispose: vi.fn(),
		} as unknown as ChatController);
		await store.switchAgent(continued, "pi", { text: "", images: [] });
		await vi.runAllTimersAsync();
		expect(calls(request)).toEqual([["session.handoff", { workspaceId: "workspace", sessionId: "native" }]]);
	});

	it("opens a session's agent menu once", () => {
		const { store } = setup();
		store.openAgentMenu("source");
		expect(store.takeAgentMenu("other")).toBe(false);
		expect(store.takeAgentMenu("source")).toBe(true);
		expect(store.takeAgentMenu("source")).toBe(false);
	});
});
