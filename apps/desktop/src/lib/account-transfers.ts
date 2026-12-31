import { type ChatController, hasConversation } from "@pier/chat-state";
import type { PierClient } from "@pier/client";
import type { AgentRuntimeInfo, ImageInput, NativeAgentRuntime, SessionSummary } from "@pier/protocol";
import { accountPause, updateAvailability } from "./account-availability.ts";
import {
	type AutoSession,
	autoSession,
	candidates,
	checkBudget,
	isAccountRuntime,
	policyKey,
	readAccountQuota,
	readPolicy,
	recoveryPolicy,
	rememberAutoSession,
	type SwitchPolicy,
	selectAccount,
	switchReady,
	targetName,
} from "./account-routing.ts";
import { hostSpeaksMinor } from "./settings-target.ts";
import type { Draft, PierStore } from "./store.tsx";

interface Context {
	client: PierClient;
	session: SessionSummary;
	runtime: NativeAgentRuntime;
	key: string;
}

const continueDraft: Draft = {
	text: "请根据刚才的对话继续处理尚未完成的请求。先核对已完成的工作，不要重复执行。",
	images: [],
};

function hasDraft(draft: Draft) {
	return !!(draft.text || draft.images.length || draft.contexts?.length);
}

/** Only locally initiated, live foreground turns are eligible. Never react to old errors in a snapshot. */
export class AccountTransfers {
	private readonly armed = new WeakMap<ChatController, string>();
	private readonly exhausted = new WeakMap<ChatController, string>();
	private readonly switching = new Set<string>();

	constructor(
		private readonly store: PierStore,
		private readonly open: (next: SessionSummary, draft: Draft, send: boolean) => void,
	) {}

	private context(c: ChatController): Context | undefined {
		const session = c.chat.session;
		const runtime = session?.runtime;
		if (!session || !isAccountRuntime(runtime)) return;
		const client = this.store.nodeClient(this.store.nodeOf(c.workspaceId));
		if (!client?.host?.hostId || !hostSpeaksMinor(client.host, 97)) return;
		return { client, session, runtime, key: policyKey(client.host.hostId, runtime) };
	}

	private active(c: ChatController) {
		const state = this.store.getState();
		return (
			state.selectedSessionId === c.sessionId &&
			!state.settings &&
			!state.newChat &&
			!state.hostHubOpen &&
			!state.studioOpen &&
			!state.imageStudioOpen &&
			!state.usageOpen &&
			!state.scheduledTasksOpen &&
			this.store.liveChat(c.sessionId) === c &&
			switchReady(c.chat)
		);
	}

	private report(e: unknown) {
		this.store.toast("warning", e instanceof Error ? e.message : "账号切换失败，已保留原会话。");
	}

	async send(c: ChatController, text: string, images: ImageInput[], mode: "auto" | "followUp" | "steer", draft: Draft) {
		const ctx = this.context(c);
		if (!ctx) return c.send(text, images, mode);
		const { client, runtime, key, session } = ctx;
		const policy = readPolicy(key);
		const run = autoSession(key, session.id);
		this.armed.delete(c);
		this.exhausted.delete(c);
		try {
			if (this.switching.has(session.id)) throw new Error("正在切换账号，请稍后发送。");
			if (mode === "auto" && this.active(c)) {
				const seq = c.chat.seq;
				const recovery = recoveryPolicy(client, runtime);
				const current = session.accountId;
				const managed = current && recovery?.policy.order.includes(current);
				const pause = managed && current && accountPause(key, current);
				if (pause && current) {
					if (pause.checkAt <= Date.now()) await readAccountQuota(client, runtime, current).catch(() => {});
					if (accountPause(key, current)) {
						if (
							policy &&
							!this.store.findSession(session.id)?.pendingHandoff &&
							(await this.automatic(c, ctx, policy, run ?? { cooldown: {} }, "paused", draft))
						)
							return true;
						throw new Error("当前账号已自动禁用，额度恢复后可继续。请手动选择其他账号。");
					}
				}
				const rank = current ? recovery?.policy.order.indexOf(current) : undefined;
				const retryRecovered =
					run &&
					recovery &&
					(managed || run.api) &&
					recovery.policy.order
						.slice(0, rank)
						.some((id) => Object.hasOwn(run.cooldown, id) && (accountPause(key, id)?.checkAt ?? 0) <= Date.now());
				if (
					run &&
					policy &&
					!this.store.findSession(session.id)?.pendingHandoff &&
					(retryRecovered ||
						(!recovery && policy.retryMinutes && Object.values(run.cooldown).some((t) => t <= Date.now())))
				) {
					if (await this.automatic(c, ctx, policy, run, "retry", draft)) return true;
				}
				if (
					recovery &&
					(!this.active(c) ||
						c.chat.seq !== seq ||
						this.context(c)?.client !== client ||
						JSON.stringify(readPolicy(key)) !== JSON.stringify(policy))
				)
					return;
				if (run?.api) {
					if (!policy || policy.api !== run.api)
						throw new Error("此会话的备用 API 已停用。请手动选择账号或重新确认策略。");
					await checkBudget(client, key, runtime, policy.budget);
					if (!this.active(c) || readPolicy(key)?.api !== run.api) return;
				}
				if (session.accountId && policy?.order.includes(session.accountId)) this.armed.set(c, JSON.stringify(policy));
			} else if (run?.api) {
				throw new Error("自动 API 会话请在本轮完成后发送，以便检查用量。");
			}
			const result = await c.send(text, images, mode, run?.api);
			if (result === undefined) this.armed.delete(c);
			return result;
		} catch (e) {
			this.report(e);
			return undefined;
		}
	}

	settled(c: ChatController, quota?: boolean) {
		const approved = this.armed.get(c);
		this.armed.delete(c);
		if (!quota || !approved || !c.chat.errorMessage) return;
		const ctx = this.context(c);
		const id = ctx?.session.accountId;
		if (ctx && id && recoveryPolicy(ctx.client, ctx.runtime) && JSON.stringify(readPolicy(ctx.key)) === approved) {
			// Block immediately even when this chat is no longer in front or no backup is available.
			updateAvailability(ctx.key, id, [], true);
			void readAccountQuota(ctx.client, ctx.runtime, id, { exhausted: true }).catch(() => {});
		}
		if (this.store.getState().selectedSessionId !== c.sessionId) return;
		this.exhausted.set(c, approved);
		this.changed(c);
	}

	changed(c: ChatController) {
		const approved = this.exhausted.get(c);
		if (!approved || c.chat.runState !== "idle") return;
		this.exhausted.delete(c);
		const ctx = this.context(c);
		if (
			!ctx ||
			!this.active(c) ||
			!c.chat.errorMessage ||
			!hasConversation(c.chat) ||
			hasDraft(this.store.draft(c.sessionId))
		)
			return;
		const policy = readPolicy(ctx.key);
		if (!policy || JSON.stringify(policy) !== approved) return;
		const run = autoSession(ctx.key, c.sessionId) ?? { cooldown: {} };
		void this.automatic(c, ctx, policy, run, "exhausted", continueDraft).catch((e) => this.report(e));
	}

	private async automatic(
		c: ChatController,
		ctx: Context,
		policy: SwitchPolicy,
		run: AutoSession,
		trigger: "exhausted" | "paused" | "retry",
		draft: Draft,
	) {
		const { client, key, runtime, session } = ctx;
		const returning = trigger === "retry";
		const startSeq = c.chat.seq;
		const current = session.accountId ?? "host";
		const cooldown = { ...run.cooldown };
		if (!returning)
			cooldown[current] = policy.retryMinutes ? Date.now() + policy.retryMinutes * 60000 : Number.MAX_SAFE_INTEGER;
		const recovery = recoveryPolicy(client, runtime);
		const blocked = new Set(recovery ? [] : Object.keys(cooldown).filter((id) => (cooldown[id] ?? 0) > Date.now()));
		if (!returning) blocked.add(current);
		const info = (await client.request("runtime.list", {})).runtimes.find((r) => r.id === runtime);
		if (!info) return false;
		const choices = candidates(policy, info, current, blocked, returning);
		// Only a failed live turn can authorize a handoff to the paid API.
		const id = await selectAccount(
			client,
			runtime,
			trigger === "paused" ? choices.filter((target) => target !== "host") : choices,
		);
		if (id) {
			if (recovery) {
				for (const candidate of policy.order) {
					const pause = accountPause(key, candidate);
					if (pause) cooldown[candidate] = pause.checkAt;
				}
			}
			if (id === "host") await checkBudget(client, key, runtime, policy.budget);
			if (c.chat.seq !== startSeq) return false;
			delete cooldown[id];
			return this.transfer(
				c,
				ctx,
				info,
				id,
				draft,
				{ cooldown, ...(id === "host" ? { api: policy.api } : {}) },
				policy,
				returning,
			);
		}
		if (!returning)
			throw new Error(
				policy.api && policy.api !== info.accountApi?.id
					? "备用 API 已变更，请在账号管理中重新确认。"
					: "订阅额度已用完，没有可用的备用账号。请手动选择账号。",
			);
		return false;
	}

	async manual(c: ChatController, info: AgentRuntimeInfo, id: string, draft: Draft) {
		const ctx = this.context(c);
		if (!ctx || ctx.runtime !== info.id || !info.accounts?.some((a) => a.id === id)) return false;
		if (recoveryPolicy(ctx.client, ctx.runtime) && accountPause(ctx.key, id)) return false;
		try {
			return await this.transfer(c, ctx, info, id, draft);
		} catch (e) {
			this.report(e);
			return false;
		}
	}

	private async transfer(
		c: ChatController,
		ctx: Context,
		info: AgentRuntimeInfo,
		id: string,
		draft: Draft,
		run?: AutoSession,
		policy?: SwitchPolicy,
		returning = false,
	) {
		const { session, client, key, runtime } = ctx;
		const { workspaceId } = session;
		const seq = c.chat.seq;
		const originalDraft = this.store.draft(c.sessionId);
		const valid = () =>
			this.active(c) &&
			c.chat.seq === seq &&
			this.context(c)?.client === client &&
			(!policy?.autoRecover || !accountPause(key, id)) &&
			(run
				? JSON.stringify(policy) === JSON.stringify(readPolicy(key)) && !hasDraft(this.store.draft(c.sessionId))
				: this.store.draft(c.sessionId) === originalDraft ||
					(!hasDraft(originalDraft) && !hasDraft(this.store.draft(c.sessionId))));
		if (this.switching.has(session.id) || !valid() || (session.accountId ?? "host") === id) return false;
		this.switching.add(session.id);
		try {
			const expectedApi = id === "host" ? info.accountApi?.id : undefined;
			const pending = !hasConversation(c.chat) ? session.pendingHandoff : undefined;
			if (pending && pending.runtime !== runtime) throw new Error("请先完成当前 Agent 的接续，再切换账号。");
			const result =
				hasConversation(c.chat) || pending
					? await client.request("session.handoff", {
							workspaceId,
							sessionId: pending?.sessionId ?? session.id,
							runtime,
							accountId: id,
							...(!pending ? { sourceSeq: seq } : {}),
							...(expectedApi ? { expectedApi } : {}),
						})
					: await client.request("session.create", { workspaceId, runtime, accountId: id });
			const next = result.session;
			if ((next.accountId ?? "host") !== id || next.runtime !== runtime)
				throw new Error("目标账号不匹配，已停止接续。");
			if (!valid()) throw new Error("原会话或策略已变化，未自动发送。");
			if (run) rememberAutoSession(key, next.id, run);
			this.armed.delete(c);
			if (!run) this.store.saveDraft(session.id, { text: "", images: [] });
			this.open(next, draft, !!run);
			const why = run ? (returning ? "已按优先级切回" : "订阅额度已用完，已切换至") : "已切换至";
			this.store.toast("info", `${why} ${targetName(info, id)}${expectedApi ? "，按 API 计费" : ""}。原会话已保留。`);
			return true;
		} finally {
			this.switching.delete(session.id);
		}
	}
}
