/* biome-ignore-all lint/complexity/useLiteralKeys: Seed store clients and nodes without changing the public API. */
import type { PierClient } from "@pier/client";
import type { SessionSummary } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../src/lib/bridge.ts";
import { HANDOFF_DRAFT, HANDOFF_PROMPT, LOCAL_NODE, NEW_CHAT_DRAFT, PierStore } from "../src/lib/store.tsx";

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
const created = summary("continued", "codex", {
	name: "接续：Login",
	firstMessage: "",
	messageCount: 0,
	pendingHandoff: { sessionId: "source", runtime: "claude-code", title: "Login" },
});

function setup() {
	const store = new PierStore({ kind: "browser" } as Bridge);
	const request = vi.fn(
		async (_method: string, _params: unknown): Promise<unknown> => ({
			session: created,
			handoff: { source: created.pendingHandoff, turns: 1, shortenedTurns: 0, omittedTurns: 0, characters: 900 },
		}),
	);
	store["clients"].set(LOCAL_NODE, { request } as unknown as PierClient);
	store["set"]({ workspaceNodes: { workspace: LOCAL_NODE }, sessions: { workspace: [source] } });
	store.saveDraft(NEW_CHAT_DRAFT, { text: "an unrelated new chat", images: [] });
	return { store, request };
}

beforeEach(() => {
	vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
	vi.useFakeTimers();
});
afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("continuing a session with another agent (1.81)", () => {
	it("opens the new-chat screen for the session with its own draft", () => {
		const { store } = setup();
		store.startHandoff(source);
		expect(store.getState().newChat).toEqual({
			workspaceId: "workspace",
			handoff: { sessionId: "source", runtime: "claude-code", title: "Login" },
		});
		expect(store.getState().selectedSessionId).toBeUndefined();
		expect(store.draft(HANDOFF_DRAFT).text).toBe(HANDOFF_PROMPT);
		// The other new chat keeps its draft.
		expect(store.draft(NEW_CHAT_DRAFT).text).toBe("an unrelated new chat");
		// Picking another workspace is not possible: the record belongs to this one.
		store.setNewChatWorkspace("elsewhere");
		expect(store.getState().newChat?.workspaceId).toBe("workspace");
	});

	it("creates the session with session.handoff and sends the first message there", async () => {
		const { store, request } = setup();
		store.startHandoff(source);
		store.setNewChatRuntime("workspace", "codex");
		const draft = { text: "only fix the tests", images: [] };
		expect(await store.sendNewChat(draft)).toBe(true);
		expect(request.mock.calls).toEqual([
			["session.handoff", { workspaceId: "workspace", sessionId: "source", runtime: "codex" }],
		]);
		expect(store.getState().selectedSessionId).toBe("continued");
		expect(store.draft("continued")).toEqual(draft);
		expect(store.takeAutoSend("continued")).toBe(true);
		expect(store.draft(HANDOFF_DRAFT).text).toBe("");
		expect(store.draft(NEW_CHAT_DRAFT).text).toBe("an unrelated new chat");
	});

	it("goes back to the session when cancelled", () => {
		const { store } = setup();
		store.startHandoff(source);
		store.cancelHandoff();
		expect(store.getState().newChat).toBeUndefined();
		expect(store.getState().selectedSessionId).toBe("source");
		expect(store.draft(HANDOFF_DRAFT).text).toBe("");
	});
});
