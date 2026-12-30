import { type ChatState, localTimeZone, usageSince } from "@pier/chat-state";
import type { PierClient } from "@pier/client";
import type { AgentRuntimeInfo, NativeAgentRuntime, UsageStats } from "@pier/protocol";
import { hostSpeaksMinor } from "./settings-target.ts";

export function isAccountRuntime(runtime: string | undefined): runtime is NativeAgentRuntime {
	return runtime === "codex" || runtime === "claude-code";
}

export interface SwitchPolicy {
	order: string[];
	/** Explicit approval of one API target. No URL or credentials in local storage. */
	api?: string;
	/** Optional daily spending threshold for automatic API sessions, USD. */
	budget?: number;
	/** Zero disables returning to a preferred subscription. */
	retryMinutes: number;
}

export function policyKey(hostId: string, runtime: NativeAgentRuntime) {
	return `pier.accountSwitch.v1.${hostId}.${runtime}`;
}

export function readPolicy(key: string): SwitchPolicy | undefined {
	try {
		const p = JSON.parse(localStorage.getItem(key) ?? "null");
		if (
			!p ||
			!Array.isArray(p.order) ||
			!p.order.length ||
			!p.order.every((v: unknown) => typeof v === "string" && v !== "host") ||
			!Number.isInteger(p.retryMinutes) ||
			p.retryMinutes < 0 ||
			(p.api !== undefined && (typeof p.api !== "string" || !/^[0-9a-f]{64}$/.test(p.api))) ||
			(p.budget !== undefined && !(Number.isFinite(p.budget) && p.budget > 0))
		)
			return;
		return p;
	} catch {
		return undefined;
	}
}

export function savePolicy(key: string, policy?: SwitchPolicy) {
	if (policy) localStorage.setItem(key, JSON.stringify(policy));
	else localStorage.removeItem(key);
}

export function switchReady(chat: ChatState) {
	return (
		chat.loaded &&
		!chat.closed &&
		!chat.retry &&
		!chat.compacting &&
		!chat.pendingUi.length &&
		!chat.queue.followUp.length &&
		!chat.queue.steering.length &&
		(chat.runState === "idle" || chat.runState === "inactive")
	);
}

export function targetName(info: AgentRuntimeInfo, id: string) {
	if (id === "host" && info.accountApi) return `API · ${info.accountApi.name}`;
	return info.accounts?.find((a) => a.id === id)?.name ?? (id === "host" ? "主机配置" : "订阅账号");
}

/** Only a previously approved, still matching endpoint can receive an automatic handoff. */
export function candidates(
	policy: SwitchPolicy,
	info: AgentRuntimeInfo,
	current: string,
	blocked: ReadonlySet<string>,
	returning = false,
) {
	const limit = policy.order.indexOf(current);
	const order = returning && limit >= 0 ? policy.order.slice(0, limit) : policy.order;
	const ids = order.filter((id) => id !== current && !blocked.has(id) && info.accounts?.some((a) => a.id === id));
	if (!returning && policy.api && policy.api === info.accountApi?.id && current !== "host") ids.push("host");
	return ids;
}

/** Prefer a confirmed balance in policy order. A failed probe must never cause a paid handoff. */
export async function selectAccount(client: PierClient, runtime: NativeAgentRuntime, ids: string[]) {
	let unconfirmed: string | undefined;
	for (const id of ids) {
		if (id === "host") return unconfirmed ?? id;
		const { status } = await client.request("runtime.accountStatus", { runtime, id });
		if (status === "unknown") throw new Error("无法确认备用订阅账号的登录状态，请手动检查账号。");
		if (status !== "official") continue;
		if (!hostSpeaksMinor(client.host, 102)) return id;
		const quota = await client
			.request("runtime.accountQuota", { runtime, id }, { timeoutMs: 15_000 })
			.catch(() => undefined);
		const active = quota?.windows.filter((w) => w.resetsAt === undefined || w.resetsAt > Date.now());
		if (!active?.length) unconfirmed ??= id;
		else if (active.every((w) => w.remainingPercent > 0)) return id;
	}
	return unconfirmed;
}

export function budgetCost(stats: UsageStats, ids: ReadonlySet<string>, runtime: NativeAgentRuntime) {
	if (stats.errors?.some((e) => (!e.runtime || e.runtime === runtime) && (!e.sessionId || ids.has(e.sessionId))))
		return undefined;
	let total = 0;
	for (const session of stats.sessions) {
		if (session.runtime !== runtime || !ids.has(session.sessionId)) continue;
		for (const record of session.usage) {
			const cost = record.cost ?? record.estimatedCost;
			if (cost === undefined || !Number.isFinite(cost) || cost < 0) return undefined;
			total += cost;
		}
	}
	return total;
}

export interface AutoSession {
	api?: string;
	/** Exhausted subscriptions and earliest times for a new attempt. */
	cooldown: Record<string, number>;
}

export function autoSession(key: string, id: string): AutoSession | undefined {
	try {
		const data = JSON.parse(localStorage.getItem(`${key}.sessions`) ?? "{}");
		return Object.hasOwn(data, id) ? data[id] : undefined;
	} catch {
		return undefined;
	}
}

export function rememberAutoSession(key: string, id: string, run: AutoSession) {
	const data = JSON.parse(localStorage.getItem(`${key}.sessions`) ?? "{}");
	data[id] = run;
	localStorage.setItem(`${key}.sessions`, JSON.stringify(data));
}

/** This is a pre-turn threshold, not a provider-side hard spending limit. */
export async function checkBudget(client: PierClient, key: string, runtime: NativeAgentRuntime, budget?: number) {
	if (!budget) return;
	const data: Record<string, AutoSession> = JSON.parse(localStorage.getItem(`${key}.sessions`) ?? "{}");
	const ids = new Set(Object.keys(data).filter((id) => data[id]?.api));
	if (!ids.size) return;
	const stats = await client.request("usage.stats", { since: usageSince(1), timeZone: localTimeZone() });
	const spent = budgetCost(stats, ids, runtime);
	if (spent === undefined) throw new Error("无法核算今日费用，已暂停自动 API 会话。请检查用量或手动切换账号。");
	if (spent >= budget) throw new Error(`今日自动 API 会话的估算费用已达到 $${budget}，请切换订阅账号。`);
}
