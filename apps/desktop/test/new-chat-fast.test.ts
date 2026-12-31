/* biome-ignore-all lint/complexity/useLiteralKeys: Seed store clients and nodes without changing the public API. */
import type { PierClient } from "@pier/client";
import type { AgentRuntimeId, SessionSummary } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autoSession, policyKey, savePolicy } from "../src/lib/account-routing.ts";
import type { Bridge } from "../src/lib/bridge.ts";
import { LOCAL_NODE, NEW_CHAT_DRAFT, PierStore } from "../src/lib/store.tsx";

const draft = { text: "First message", images: [] };
const session: SessionSummary = {
	id: "session",
	workspaceId: "workspace",
	cwd: "/workspace",
	createdAt: "",
	modifiedAt: "",
	messageCount: 0,
	firstMessage: "",
	active: true,
	state: "idle",
	runtime: "codex",
};

function setup(owner = LOCAL_NODE, runtime: AgentRuntimeId = "codex") {
	const store = new PierStore({ kind: "browser" } as Bridge);
	const request = vi.fn(async (_method: string, _params: unknown): Promise<unknown> => ({ session }));
	const otherRequest = vi.fn();
	store["clients"].set(owner, { request } as unknown as PierClient);
	store["clients"].set("other", { request: otherRequest } as unknown as PierClient);
	store["set"]({ workspaceNodes: { workspace: owner }, newChat: { workspaceId: "workspace" } });
	store.setNewChatRuntime("workspace", runtime);
	store.saveDraft(NEW_CHAT_DRAFT, draft);
	return { store, request, otherRequest };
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

describe("new-chat subscription selection", () => {
	it("uses the same available profile for the model list and the session and remembers the higher priority", async () => {
		const values = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
			removeItem: (key: string) => values.delete(key),
		});
		const { store, request, otherRequest } = setup("peer");
		store["clients"].set("peer", {
			request,
			host: { hostId: "peer", protocolVersion: "1.102" },
		} as unknown as PierClient);
		const key = policyKey("peer", "codex");
		savePolicy(key, { autoRecover: true, order: ["a", "b"], retryMinutes: 0 });
		request.mockImplementation(async (method, params) => {
			if (method === "runtime.list") return { runtimes: [{ id: "codex", accounts: [{ id: "a" }, { id: "b" }] }] };
			if (method === "runtime.accountStatus") return { status: "official" };
			if (method === "runtime.accountQuota")
				return { windows: [{ remainingPercent: (params as { id: string }).id === "a" ? 0 : 80 }] };
			if (method === "model.list") return { models: [] };
			if (method === "session.create") return { session: { ...session, accountId: "b" } };
			throw new Error(method);
		});
		await store.listModels("workspace", "codex", true);
		expect(request).toHaveBeenCalledWith("model.list", expect.objectContaining({ accountId: "b" }));
		// Reopening the new-chat screen should only need the two initial probes, even on 1.102.
		await store.listModels("workspace", "codex", true);
		expect(request.mock.calls.filter(([method]) => method === "runtime.accountQuota")).toHaveLength(2);
		expect(await store.sendNewChat(draft)).toBe(true);
		expect(request.mock.calls.filter(([method]) => method === "runtime.accountQuota")).toHaveLength(3);
		expect(request).toHaveBeenCalledWith("session.create", {
			workspaceId: "workspace",
			runtime: "codex",
			accountId: "b",
		});
		expect(autoSession(key, session.id)?.cooldown.a).toBeGreaterThan(Date.now());
		expect(otherRequest).not.toHaveBeenCalled();
	});
});

describe("new-chat Fast mode", () => {
	it.each([LOCAL_NODE, "peer"])(
		"applies explicit on and off choices on the workspace's computer (%s)",
		async (owner) => {
			for (const enabled of [true, false]) {
				const { store, request, otherRequest } = setup(owner);
				store.setNewChatModel("workspace", { speed: enabled ? "fast" : "standard" });
				expect(await store.sendNewChat(draft)).toBe(true);
				expect(request.mock.calls).toEqual([
					["session.create", { workspaceId: "workspace", runtime: "codex" }],
					["fast.set", { sessionId: session.id, enabled }],
				]);
				expect(otherRequest).not.toHaveBeenCalled();
				expect(store.getState().selectedSessionId).toBe(session.id);
				expect(store.draft(session.id)).toEqual(draft);
				expect(store.takeAutoSend(session.id)).toBe(true);
			}
		},
	);

	it("waits for Ultrafast to apply before allowing the first message to send", async () => {
		const { store, request } = setup();
		const started = Promise.withResolvers<void>();
		const applied = Promise.withResolvers<{ speed: string }>();
		request.mockImplementation(async (method) => {
			if (method !== "speed.set") return { session };
			started.resolve();
			return applied.promise;
		});
		store.setNewChatModel("workspace", { speed: "ultrafast" });
		const sending = store.sendNewChat(draft);
		await started.promise;
		expect(store.takeAutoSend(session.id)).toBe(false);
		expect(store.getState().selectedSessionId).toBeUndefined();
		expect(request).toHaveBeenCalledWith("speed.set", { sessionId: session.id, speed: "ultrafast" });
		applied.resolve({ speed: "ultrafast" });
		await sending;
		expect(store.takeAutoSend(session.id)).toBe(true);
	});

	it("preserves the draft without sending if the host rejects Fast", async () => {
		const { store, request } = setup();
		request.mockImplementation(async (method) => {
			if (method === "fast.set") throw new Error("Fast mode unavailable");
			return { session };
		});
		store.setNewChatModel("workspace", { speed: "fast" });
		expect(await store.sendNewChat(draft)).toBe(true);
		expect(store.getState().selectedSessionId).toBe(session.id);
		expect(store.draft(session.id)).toEqual(draft);
		expect(store.draft(NEW_CHAT_DRAFT).text).toBe("");
		expect(store.takeAutoSend(session.id)).toBe(false);
		expect(store.getState().toasts.at(-1)).toMatchObject({
			level: "error",
			message: "设置会话选项失败：Fast mode unavailable",
		});
	});

	it("preserves host defaults when Fast has not been chosen", async () => {
		const { store, request } = setup();
		await store.sendNewChat(draft);
		expect(request.mock.calls.map(([method]) => method)).toEqual(["session.create"]);
		expect(store.takeAutoSend(session.id)).toBe(true);
	});

	it.each(["pi", "claude-code"] as const)("does not apply Codex Fast to %s", async (runtime) => {
		const { store, request } = setup(LOCAL_NODE, runtime);
		store.setNewChatModel("workspace", { speed: "fast" });
		await store.sendNewChat(draft);
		expect(request.mock.calls.map(([method]) => method)).toEqual(["session.create"]);
	});

	it("keeps the submitted choices if the selected agent changes while creating the session", async () => {
		const { store, request } = setup();
		const created = Promise.withResolvers<{ session: SessionSummary }>();
		request.mockImplementationOnce(() => created.promise);
		store.setNewChatModel("workspace", { speed: "fast", thinkingLevel: "xhigh" });
		const sending = store.sendNewChat(draft);
		store.setNewChatRuntime("workspace", "pi");
		expect(store.getState().newChatModel[LOCAL_NODE]).toBeUndefined();
		created.resolve({ session });
		await sending;
		expect(request.mock.calls).toEqual([
			["session.create", { workspaceId: "workspace", runtime: "codex" }],
			["thinking.set", { sessionId: session.id, level: "xhigh" }],
			["fast.set", { sessionId: session.id, enabled: true }],
		]);
	});
});
