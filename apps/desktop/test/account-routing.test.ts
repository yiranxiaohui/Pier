import type { ChatController } from "@pier/chat-state";
import type { PierClient } from "@pier/client";
import type { AgentRuntimeInfo, NativeAgentRuntime, NativeQuotaWindow, UsageStats } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountPause, setPause, updateAvailability } from "../src/lib/account-availability.ts";
import {
	automaticNewChat,
	autoSession,
	budgetCost,
	candidates,
	policyKey,
	readAccountQuota,
	readPolicy,
	recoverDueAccounts,
	rememberAutoSession,
	savePolicy,
	selectAccount,
} from "../src/lib/account-routing.ts";
import { AccountTransfers } from "../src/lib/account-transfers.ts";
import type { PierStore } from "../src/lib/store.tsx";

const api = "a".repeat(64);
const policy = { order: ["first", "second"], api, retryMinutes: 60 };
const draft = { text: "continue the tests", images: [] };
function setup(runtime: NativeAgentRuntime = "codex", current = "first") {
	const key = policyKey("peer", runtime);
	const info = {
		id: runtime,
		accounts: ["host", "first", "second"].map((id) => ({ id, name: id, isDefault: id === "first" })),
		accountApi: { id: api, name: "example.test" },
	} as AgentRuntimeInfo;
	const session = { workspaceId: "ws", id: "sid", runtime, accountId: current === "host" ? undefined : current };
	const chat = {
		seq: 7,
		session,
		loaded: true,
		runState: "idle",
		messages: [{ role: "user" }],
		errorMessage: "Usage limit reached",
		pendingUi: [],
		queue: { steering: [], followUp: [] },
	};
	const send = vi.fn(async () => true);
	const c = { chat, send, workspaceId: "ws", sessionId: "sid" } as unknown as ChatController;
	const state = { selectedSessionId: "sid" };
	const limits = new Map<string, NativeQuotaWindow[]>();
	const request = vi.fn(async (method: string, params: { accountId?: string; id?: string }) => {
		if (method === "runtime.list") return { runtimes: [info] };
		if (method === "runtime.accountStatus") return { status: "official" };
		if (method === "runtime.accountQuota") {
			const windows = limits.get(params.id ?? "");
			if (!windows) throw new Error("quota unavailable");
			return { windows };
		}
		if (method === "session.handoff")
			return {
				session: { ...session, id: "next", accountId: params.accountId === "host" ? undefined : params.accountId },
			};
		throw new Error(method);
	});
	const client = { host: { hostId: "peer", protocolVersion: "1.97" }, state: "open", request };
	const toast = vi.fn();
	const store = {
		nodeOf: () => "peer",
		nodeClient: () => client,
		liveChat: () => c,
		saveDraft: vi.fn(),
		getState: () => state,
		draft: () => ({ text: "", images: [] }),
		findSession: () => session,
		toast,
	} as unknown as PierStore;
	const open = vi.fn();
	const transfer = new AccountTransfers(store, open);
	return { key, c, chat, open, request, send, transfer, info, client, state, toast, limits };
}

beforeEach(() => {
	const data = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => data.set(k, v),
		removeItem: (k: string) => data.delete(k),
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("account-wide automatic suspension and recovery", () => {
	const auto = { ...policy, autoRecover: true, retryMinutes: 0 };
	function monitored(runtime: NativeAgentRuntime = "codex", current = "first") {
		const context = setup(runtime, current);
		context.client.host.protocolVersion = "1.102";
		savePolicy(context.key, auto);
		return { ...context, connection: context.client as unknown as PierClient };
	}

	it("never revives a paused account from a display cache hit or failed refresh", async () => {
		const { key, client, connection, request, limits } = monitored();
		client.host.protocolVersion = "1.103";
		const pause = { checkAt: Date.now() + 60_000 };
		setPause(key, "first", pause);
		const windows = [{ remainingPercent: 80 }];
		request.mockResolvedValueOnce({ windows, cached: true });
		await readAccountQuota(connection, "codex", "first", { mode: "display" });
		expect(accountPause(key, "first")).toEqual(pause);
		request.mockResolvedValueOnce({ windows, retryAt: Date.now() + 30_000 });
		await readAccountQuota(connection, "codex", "first", { mode: "refresh" });
		expect(accountPause(key, "first")).toEqual(pause);
		limits.set("first", windows);
		await readAccountQuota(connection, "codex", "first");
		expect(accountPause(key, "first")).toBeUndefined();
	});

	it("waits for the last exhausted window and ignores unrelated partial readings", async () => {
		vi.useFakeTimers();
		const { key, connection, limits, request } = monitored();
		const now = Date.now();
		limits.set("first", [
			{ remainingPercent: 0, windowMinutes: 300, resetsAt: now + 1000 },
			{ remainingPercent: 0, windowMinutes: 10080, resetsAt: now + 2000 },
		]);
		await readAccountQuota(connection, "codex", "first");
		expect(accountPause(key, "first")?.checkAt).toBe(now + 2000);
		expect(accountPause(policyKey("other", "codex"), "first")).toBeUndefined();
		expect(accountPause(policyKey("peer", "claude-code"), "first")).toBeUndefined();
		limits.set("first", [{ remainingPercent: 100, windowMinutes: 300 }]);
		await readAccountQuota(connection, "codex", "first");
		request.mockClear();
		vi.setSystemTime(now + 1500);
		await recoverDueAccounts(connection);
		expect(request).not.toHaveBeenCalled();
		vi.setSystemTime(now + 2000);
		limits.set("first", [{ remainingPercent: 99, windowMinutes: 10080 }]);
		await recoverDueAccounts(connection);
		expect(request.mock.calls.map(([method]) => method)).toEqual(["runtime.accountStatus", "runtime.accountQuota"]);
		expect(accountPause(key, "first")).toBeUndefined();
	});

	it("rechecks unknown resets every 15 minutes without routing a failed recheck to a paid API", async () => {
		vi.useFakeTimers();
		const { key, connection, limits } = monitored("claude-code");
		const now = Date.now();
		updateAvailability(key, "first", [{ remainingPercent: 0 }]);
		expect(accountPause(key, "first")?.checkAt).toBe(now + 900000);
		vi.setSystemTime(now + 900000);
		await recoverDueAccounts(connection);
		expect(accountPause(key, "first")).toMatchObject({ checkAt: now + 1800000, unconfirmed: true });
		await expect(selectAccount(connection, "claude-code", ["first", "host"])).rejects.toThrow("尚未确认");
		limits.set("first", []);
		await readAccountQuota(connection, "claude-code", "first");
		expect(accountPause(key, "first")).toBeDefined();
		limits.set("first", [{ remainingPercent: 0.25 }]);
		await readAccountQuota(connection, "claude-code", "first");
		expect(accountPause(key, "first")).toBeUndefined();
	});

	it("respects priority, suspends across new chats and never auto-starts a paid chat", async () => {
		const { key, connection, limits } = monitored();
		savePolicy(key, { ...auto, order: ["second", "first"] });
		limits.set("first", [{ remainingPercent: 80 }]);
		limits.set("second", [{ remainingPercent: 1 }]);
		expect((await automaticNewChat(connection, "codex"))?.id).toBe("second");
		limits.set("second", [{ remainingPercent: 0 }]);
		expect(await automaticNewChat(connection, "codex")).toMatchObject({
			id: "first",
			cooldown: { second: expect.any(Number) },
		});
		expect(accountPause(key, "second")).toBeDefined();
		limits.set("first", [{ remainingPercent: 0 }]);
		await expect(automaticNewChat(connection, "codex")).rejects.toThrow("暂时没有可用的订阅账号");
		savePolicy(key, { ...auto, order: ["first"] });
		expect(accountPause(key, "second")).toBeUndefined();
		expect(accountPause(key, "first")).toBeDefined();
		savePolicy(key, undefined);
		expect(accountPause(key, "first")).toBeUndefined();
		expect(await automaticNewChat(connection, "codex")).toBeUndefined();
	});

	it("pauses on explicit exhaustion and returns to a recovered preferred account only on a later send", async () => {
		const first = monitored();
		const reset = Date.now() + 60000;
		first.limits.set("first", [{ remainingPercent: 0, resetsAt: reset }]);
		first.limits.set("second", [{ remainingPercent: 70 }]);
		await first.transfer.send(first.c, draft.text, [], "auto", draft);
		first.transfer.settled(first.c, true);
		await vi.waitFor(() => expect(first.open).toHaveBeenCalledTimes(1));
		expect(accountPause(first.key, "first")?.checkAt).toBe(reset);
		const next = monitored("codex", "second");
		const previous = autoSession(first.key, "next");
		if (!previous) throw new Error("missing automatic handoff");
		rememberAutoSession(next.key, "sid", previous);
		await next.transfer.send(next.c, draft.text, [], "auto", draft);
		expect(next.send).toHaveBeenCalledTimes(1);
		expect(next.open).not.toHaveBeenCalled();
		next.limits.set("first", [{ remainingPercent: 90 }]);
		setPause(next.key, "first", { checkAt: Date.now() - 1 });
		await recoverDueAccounts(next.connection);
		expect(next.open).not.toHaveBeenCalled();
		await next.transfer.send(next.c, draft.text, [], "auto", draft);
		expect(next.open).toHaveBeenCalledWith(expect.objectContaining({ accountId: "first" }), draft, true);
		expect(next.send).toHaveBeenCalledTimes(1);
	});

	it("does not disable on ordinary failures or revive a disabled account from a stale response", async () => {
		const { c, transfer, key, connection, limits } = monitored();
		await transfer.send(c, draft.text, [], "auto", draft);
		transfer.settled(c, false);
		expect(accountPause(key, "first")).toBeUndefined();
		limits.set("first", [{ remainingPercent: 50 }]);
		const reading = readAccountQuota(connection, "codex", "first");
		updateAvailability(key, "first", [], true);
		await reading;
		expect(accountPause(key, "first")).toBeDefined();
	});

	it("keeps the draft if all subscriptions are disabled before a turn, even with an approved API", async () => {
		const { key, c, transfer, open, send, request } = monitored();
		for (const id of auto.order) updateAvailability(key, id, [{ remainingPercent: 0 }]);
		expect(await transfer.send(c, draft.text, [], "auto", draft)).toBeUndefined();
		expect(send).not.toHaveBeenCalled();
		expect(open).not.toHaveBeenCalled();
		expect(request.mock.calls.map(([method]) => method)).toEqual(["runtime.list"]);
	});
});

describe("account switching in a live conversation", () => {
	it("prefers a known balance, keeps unknown subscriptions ahead of API and respects old Hosts", async () => {
		const { client, limits, request } = setup();
		const select = () => selectAccount(client as unknown as PierClient, "codex", ["first", "second", "host"]);
		expect(await select()).toBe("first");
		expect(request).not.toHaveBeenCalledWith("runtime.accountQuota", expect.anything(), expect.anything());
		client.host.protocolVersion = "1.102";
		limits.set("second", [{ remainingPercent: 50 }]);
		expect(await select()).toBe("second");
		limits.set("first", [{ remainingPercent: 1 }]);
		expect(await select()).toBe("first");
		limits.set("first", [{ remainingPercent: 0, resetsAt: Date.now() - 1000 }]);
		limits.set("second", [{ remainingPercent: 0 }]);
		expect(await select()).toBe("first");
		limits.clear();
		expect(await select()).toBe("first");
	});
	it("skips a backup exhausted in just one window without implicitly enabling a paid API", async () => {
		const { client, limits, key, transfer, c, request, toast, open } = setup("claude-code");
		client.host.protocolVersion = "1.102";
		limits.set("second", [{ remainingPercent: 90 }, { remainingPercent: 0, resetsAt: Date.now() + 60000 }]);
		savePolicy(key, { ...policy, api: undefined });
		await transfer.send(c, draft.text, [], "auto", draft);
		transfer.settled(c, true);
		await vi.waitFor(() =>
			expect(toast).toHaveBeenCalledWith("warning", expect.stringContaining("没有可用的备用账号")),
		);
		expect(open).not.toHaveBeenCalled();
		savePolicy(key, policy);
		await transfer.send(c, draft.text, [], "auto", draft);
		transfer.settled(c, true);
		await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
		expect(request).toHaveBeenCalledWith(
			"session.handoff",
			expect.objectContaining({ accountId: "host", expectedApi: api }),
		);
	});
	it.each(["codex", "claude-code"] as const)(
		"moves a %s draft without sending and preserves the source",
		async (runtime) => {
			const { transfer, info, c, open, request, send } = setup(runtime);
			expect(await transfer.manual(c, info, "host", draft)).toBe(true);
			expect(request).toHaveBeenCalledWith("session.handoff", {
				runtime,
				sessionId: "sid",
				workspaceId: "ws",
				accountId: "host",
				expectedApi: api,
				sourceSeq: 7,
			});
			expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: "next" }), draft, false);
			expect(send).not.toHaveBeenCalled();
		},
	);
	it("does not switch on old hosts, concurrent work or a stale error", async () => {
		const { transfer, info, c, key, request, client, chat } = setup();
		savePolicy(key, policy);
		transfer.settled(c, true);
		client.host.protocolVersion = "1.96";
		expect(await transfer.manual(c, info, "host", draft)).toBe(false);
		client.host.protocolVersion = "1.97";
		chat.runState = "streaming";
		expect(await transfer.manual(c, info, "host", draft)).toBe(false);
		expect(request).not.toHaveBeenCalled();
	});
	it("requires both consent and a terminal quota event on this computer", async () => {
		const { transfer, c, key, request, state } = setup();
		savePolicy(policyKey("other", "codex"), policy);
		expect(readPolicy(key)).toBeUndefined();
		await transfer.send(c, draft.text, [], "auto", draft);
		transfer.settled(c, true);
		savePolicy(key, policy);
		await transfer.send(c, draft.text, [], "auto", draft);
		transfer.settled(c, false);
		await transfer.send(c, draft.text, [], "auto", draft);
		state.selectedSessionId = "other";
		transfer.settled(c, true);
		expect(request).not.toHaveBeenCalled();
	});
	it.each(["codex", "claude-code"] as const)(
		"waits for %s to settle and prefers another subscription to API",
		async (runtime) => {
			const { transfer, c, key, chat, open, request } = setup(runtime);
			savePolicy(key, policy);
			await transfer.send(c, draft.text, [], "auto", draft);
			chat.runState = "streaming";
			transfer.settled(c, true);
			expect(request).not.toHaveBeenCalled();
			chat.runState = "idle";
			transfer.changed(c);
			transfer.changed(c);
			await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
			expect(request).toHaveBeenCalledWith("session.handoff", expect.objectContaining({ accountId: "second" }));
			expect(autoSession(key, "next")?.cooldown.first).toBeGreaterThan(Date.now());
		},
	);
	it("will not use a replaced API, bounce to an exhausted account or include an account added later", () => {
		const { info } = setup();
		expect(candidates(policy, info, "second", new Set(["first"]))).toEqual(["host"]);
		expect(candidates({ ...policy, api: undefined }, info, "second", new Set(["first"]))).toEqual([]);
		expect(candidates({ ...policy, order: ["first"] }, info, "first", new Set())).toEqual(["host"]);
		expect(
			candidates(policy, { ...info, accountApi: { id: "other", name: "other" } }, "second", new Set(["first"])),
		).toEqual([]);
	});
	it("uses the confirmed API after both subscriptions, then tries the first account after cooldown on the next message", async () => {
		const { c, key, transfer, request, open } = setup("codex", "second");
		savePolicy(key, policy);
		rememberAutoSession(key, "sid", { cooldown: { first: Date.now() + 50000 } });
		await transfer.send(c, draft.text, [], "auto", draft);
		transfer.settled(c, true);
		await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
		expect(request).toHaveBeenCalledWith(
			"session.handoff",
			expect.objectContaining({ accountId: "host", expectedApi: api }),
		);
		expect(autoSession(key, "next")?.api).toBe(api);
		const back = setup("codex", "host");
		rememberAutoSession(key, "sid", { api, cooldown: { first: Date.now() - 1 } });
		await back.transfer.send(back.c, draft.text, [], "auto", draft);
		expect(back.open).toHaveBeenCalledWith(expect.objectContaining({ accountId: "first" }), draft, true);
		expect(back.send).not.toHaveBeenCalled();
	});
	it("checks the destination again on each automatic API prompt and stops after opt-out", async () => {
		const { c, key, transfer, send } = setup("codex", "host");
		savePolicy(key, policy);
		rememberAutoSession(key, "sid", { api, cooldown: {} });
		await transfer.send(c, "first", [], "auto", draft);
		expect(send).toHaveBeenCalledWith("first", [], "auto", api);
		savePolicy(key, undefined);
		await transfer.send(c, "second", [], "auto", draft);
		expect(send).toHaveBeenCalledTimes(1);
	});
	it("uses estimates only for automatic API sessions, and pauses on missing prices", () => {
		const stats = {
			sessions: [
				{ sessionId: "first", runtime: "codex", usage: [{ cost: 500 }] },
				{ sessionId: "api", runtime: "codex", usage: [{ cost: 2 }, { estimatedCost: 1.2 }] },
			],
		} as unknown as UsageStats;
		const ids = new Set(["api"]);
		expect(budgetCost(stats, ids, "codex")).toBeCloseTo(3.2);
		stats.sessions[1]?.usage.push({
			input: 1,
			output: 1,
			model: "unknown",
			day: "2026-01-01",
			cacheRead: 0,
			cacheWrite: 0,
			requests: 1,
		});
		expect(budgetCost(stats, ids, "codex")).toBeUndefined();
	});
});
