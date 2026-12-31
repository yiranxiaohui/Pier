import { type ChatState, localTimeZone, usageSince } from "@pier/chat-state";
import type { PierClient } from "@pier/client";
import type {
	AgentRuntimeInfo,
	MethodResult,
	NativeAgentRuntime,
	NativeQuotaWindow,
	QuotaDisplayMode,
	UsageStats,
} from "@pier/protocol";
import { accountPause, routingChanged, setPause, updateAvailability } from "./account-availability.ts";
import { quotaDisplay } from "./quota-display.ts";
import { hostSpeaksMinor } from "./settings-target.ts";

export function isAccountRuntime(runtime: unknown): runtime is NativeAgentRuntime {
	return runtime === "codex" || runtime === "claude-code";
}

export interface SwitchPolicy {
	order: string[];
	/** Pause depleted subscriptions across chats and check them again at their reset time. */
	autoRecover?: boolean;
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
			(p.autoRecover !== undefined && typeof p.autoRecover !== "boolean") ||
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
	const previous = readPolicy(key);
	if (policy) localStorage.setItem(key, JSON.stringify(policy));
	else localStorage.removeItem(key);
	for (const id of previous?.order ?? []) {
		if (!policy?.autoRecover || !policy.order.includes(id)) setPause(key, id);
	}
	routingChanged();
}

/** Keep the host profile separate from ranked subscriptions. Other profiles retain their original order. */
export function byPriority<T extends { id: string }>(accounts: T[], policy?: SwitchPolicy) {
	if (!policy) return accounts;
	const ranks = new Map(policy.order.map((id, index) => [id, index]));
	const rank = ({ id }: T) => (id === "host" ? -1 : (ranks.get(id) ?? policy.order.length));
	return [...accounts].sort((a, b) => rank(a) - rank(b));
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

export function recoveryPolicy(client: PierClient, runtime: NativeAgentRuntime) {
	const host = client.host;
	if (!host?.hostId || !hostSpeaksMinor(host, 102)) return;
	const key = policyKey(host.hostId, runtime);
	const policy = readPolicy(key);
	if (policy?.autoRecover) return { key, policy };
}

/** Routing must never join a request that could return a cached display value. */
type QuotaRead = Promise<MethodResult<"runtime.accountQuota">>;
const pending = new WeakMap<PierClient, Map<string, QuotaRead>>();

export function invalidateQuotaReads(client: PierClient) {
	pending.delete(client);
}

export function readAccountQuota(
	client: PierClient,
	runtime: NativeAgentRuntime,
	id: string,
	{ exhausted = false, mode: display }: { exhausted?: boolean; mode?: QuotaDisplayMode } = {},
): QuotaRead {
	const reads = pending.get(client) ?? new Map<string, QuotaRead>();
	pending.set(client, reads);
	const mode = hostSpeaksMinor(client.host, 103) ? display : undefined;
	const slot = `${runtime}.${id}.${mode ?? "live"}`;
	const current = reads.get(slot);
	if (current) return current;
	const recovery = recoveryPolicy(client, runtime);
	const key = recovery?.policy.order.includes(id) ? recovery.key : undefined;
	const before = key && accountPause(key, id)?.checkAt;
	const apply = (windows: NativeQuotaWindow[]) => {
		if (pending.get(client) !== reads) throw new Error("账号配置已变更，请刷新额度。");
		if (!key || accountPause(key, id)?.checkAt !== before) return;
		const latest = recoveryPolicy(client, runtime);
		if (latest?.key === key && latest.policy.order.includes(id)) updateAvailability(key, id, windows, exhausted);
	};
	const result = client
		.request("runtime.accountQuota", { runtime, id, ...(mode ? { mode } : {}) }, { timeoutMs: 15_000 })
		.then(
			(result) => {
				if (!result.cached && !result.retryAt) apply(result.windows);
				if (!display && !hostSpeaksMinor(client.host, 103))
					quotaDisplay(client, runtime, id).publish({ windows: result.windows, updatedAt: Date.now() });
				return result;
			},
			(error) => {
				apply([]);
				throw error;
			},
		)
		.finally(() => reads.delete(slot));
	reads.set(slot, result);
	return result;
}

/** Recheck only suspended profiles. A timer cannot send a prompt or initiate a handoff. */
export async function recoverDueAccounts(client: PierClient) {
	for (const runtime of ["codex", "claude-code"] as const) {
		const recovery = recoveryPolicy(client, runtime);
		if (!recovery) continue;
		for (const id of recovery.policy.order) {
			const pause = accountPause(recovery.key, id);
			if (!pause || pause.checkAt > Date.now()) continue;
			if (client.state !== "open" || !recoveryPolicy(client, runtime)?.policy.order.includes(id)) break;
			try {
				const { status } = await client.request("runtime.accountStatus", { runtime, id });
				if (status === "official") await readAccountQuota(client, runtime, id);
				else updateAvailability(recovery.key, id, []);
			} catch (error) {
				if ((error as { code?: string })?.code === "NOT_FOUND") setPause(recovery.key, id);
				else updateAvailability(recovery.key, id, []);
			}
		}
	}
}

/** Prefer a confirmed balance in policy order. A failed probe must never cause a paid handoff. */
export async function selectAccount(
	client: PierClient,
	runtime: NativeAgentRuntime,
	ids: string[],
	purpose: "live" | "preview" = "live",
) {
	const recovery = recoveryPolicy(client, runtime);
	let unconfirmed: string | undefined;
	let pendingRecovery = false;
	for (const id of ids) {
		if (id === "host") {
			if (unconfirmed) return unconfirmed;
			if (pendingRecovery) throw new Error("订阅额度恢复情况尚未确认，请刷新额度或手动选择账号。");
			return id;
		}
		const pause = recovery && accountPause(recovery.key, id);
		if (pause && pause.checkAt > Date.now()) {
			if (pause.unconfirmed) pendingRecovery = true;
			continue;
		}
		const { status } = await client
			.request("runtime.accountStatus", { runtime, id })
			.catch(() => ({ status: "unknown" }));
		if (status === "unknown") {
			if (!recovery) throw new Error("无法确认备用订阅账号的登录状态，请手动检查账号。");
			pendingRecovery = true;
			continue;
		}
		if (status !== "official") continue;
		if (!hostSpeaksMinor(client.host, 102)) return id;
		// Opening a model picker only previews a subscription. Sending and switching always probe live.
		const read =
			purpose === "preview"
				? quotaDisplay(client, runtime, id).read("display", () =>
						readAccountQuota(client, runtime, id, { mode: "display" }),
					)
				: readAccountQuota(client, runtime, id).then((result) => result.windows);
		const windows = await read.catch(() => undefined);
		if (recovery && accountPause(recovery.key, id)) {
			if (!windows?.length) pendingRecovery = true;
			continue;
		}
		const active = windows?.filter((w) => w.resetsAt === undefined || w.resetsAt > Date.now());
		if (!active?.length) unconfirmed ??= id;
		else if (active.every((w) => w.remainingPercent > 0)) return id;
	}
	return unconfirmed;
}

/** The new-chat automatic choice is subscription-only. Never fall through to a paid host profile. */
export async function automaticNewChat(
	client: PierClient,
	runtime: NativeAgentRuntime,
	purpose: "live" | "preview" = "live",
) {
	const recovery = recoveryPolicy(client, runtime);
	if (!recovery) return;
	const { key, policy } = recovery;
	const info = (await client.request("runtime.list", {})).runtimes.find((item) => item.id === runtime);
	const order = policy.order.filter((id) => info?.accounts?.some((a) => a.id === id));
	const id = await selectAccount(client, runtime, order, purpose);
	if (!id) throw new Error("暂时没有可用的订阅账号，请等待额度恢复或手动选择账号。");
	if (JSON.stringify(recoveryPolicy(client, runtime)) !== JSON.stringify(recovery))
		throw new Error("账号策略已更改，请重新选择账号。");
	const cooldown: Record<string, number> = {};
	for (const higher of order.slice(0, order.indexOf(id))) {
		const pause = accountPause(key, higher);
		if (pause) cooldown[higher] = pause.checkAt;
	}
	return { id, key, cooldown };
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
