import { agentRuntimeLabel } from "@pier/chat-state";
import {
	type AgentRuntimeInfo,
	type NativeAgentRuntime,
	type NativeQuotaWindow,
	type SessionSummary,
	YUNLIAN_LINES,
} from "@pier/protocol";
import { useContext, useState } from "react";
import { accountPause, useRoutingVersion } from "../lib/account-availability.ts";
import { CloudQuotaContext, levelOf, quotaPercent, quotaPeriod, quotaReset } from "../lib/account-quota.ts";
import { isAccountRuntime, policyKey, readPolicy } from "../lib/account-routing.ts";
import { type AccountSection, hostSpeaksMinor, nativeAccountSection } from "../lib/settings-target.ts";
import { LOCAL_NODE, useAppState, useStore } from "../lib/store.tsx";
import { useActiveQuota } from "../lib/use-active-quota.ts";
import { isYunlianProvider, YUNLIAN_NAME } from "../lib/yunlian.ts";
import { AgentIcon } from "./AgentIcons.tsx";
import { IconRefresh, IconWallet } from "./Icons.tsx";

interface AccountLabel {
	node: string;
	section: AccountSection;
	name: string;
	caption: string;
}

function AccountSummary({
	node,
	section,
	name,
	caption,
	note,
	windows = [],
	refresh,
	busy,
	updatedAt,
	failed,
}: AccountLabel & {
	note: string;
	windows?: NativeQuotaWindow[];
	refresh?: () => void;
	busy?: boolean;
	updatedAt?: number;
	failed?: boolean;
}) {
	const store = useStore();
	const [, setHoverTime] = useState(0);
	const now = Date.now();
	const limits = windows
		.filter((w) => w.resetsAt === undefined || w.resetsAt > now)
		.map(({ remainingPercent, windowMinutes, resetsAt }) => ({
			period: quotaPeriod(windowMinutes),
			percent: quotaPercent(remainingPercent),
			left: remainingPercent,
			reset: resetsAt ? quotaReset(resetsAt, now) : "",
		}));
	const details = limits.map((w) => `${w.period}剩余 ${w.percent}${w.reset ? ` · ${w.reset}` : ""}`);
	if (details.length && updatedAt) {
		const minutes = Math.floor((now - updatedAt) / 60_000);
		details.push(minutes > 0 ? `更新于 ${minutes} 分钟前` : "刚刚更新");
		if (failed) details.push("刷新失败，显示上次查询结果");
	}
	const title = [`${caption} · ${name}`, ...(details.length ? details : [note]), "点击打开账号管理"].join("\n");
	return (
		<div className="active-account">
			<button
				type="button"
				className="ghost active-account-info"
				title={title}
				aria-label={title.replaceAll("\n", "，")}
				onMouseEnter={() => setHoverTime(Date.now())}
				onFocus={() => setHoverTime(Date.now())}
				onClick={() => store.openSettings(section, node)}
			>
				{section === "account" ? (
					<IconWallet size={18} />
				) : (
					<AgentIcon runtime={section === "codexAccounts" ? "codex" : "claude-code"} size={18} />
				)}
				<span className="active-account-identity">
					<strong>{name}</strong>
					<span>{caption}</span>
				</span>
				{limits.length ? (
					limits.map((w, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the two independent limits may share a period.
						<span className="active-account-limit" key={i} data-quota={levelOf(w.left)}>
							<span>
								<span className="active-account-period">{w.period}</span>剩余 <b>{w.percent}</b>
							</span>
							<span className="active-account-meter">
								<span style={{ width: `${w.left}%` }} />
							</span>
						</span>
					))
				) : (
					<span className="active-account-note">{note}</span>
				)}
			</button>
			{refresh ? (
				<button
					type="button"
					className="ghost icon active-account-refresh"
					disabled={busy}
					title="刷新剩余额度"
					aria-label={`刷新「${name}」的剩余额度`}
					onClick={refresh}
				>
					<IconRefresh size={13} className={busy ? "spin" : undefined} />
				</button>
			) : null}
		</div>
	);
}

function Subscription({
	runtime,
	id,
	running,
	...label
}: AccountLabel & { runtime: NativeAgentRuntime; id: string; running: boolean }) {
	const { windows, busy, pending, failed, updatedAt, refresh } = useActiveQuota(label.node, runtime, id, running);
	return (
		<AccountSummary
			{...label}
			windows={windows}
			busy={busy}
			failed={failed}
			updatedAt={updatedAt}
			refresh={refresh}
			note={busy ? "查询额度…" : pending ? "" : failed ? "额度查询失败" : "暂无额度数据"}
		/>
	);
}

/** The session owns its account, even if a different profile is now the default for new chats. */
export function ActiveAccount({
	node,
	runtimes,
	session,
	provider,
	recent = false,
	running = false,
}: {
	node: string;
	runtimes: AgentRuntimeInfo[];
	session?: SessionSummary;
	provider?: string;
	recent?: boolean;
	running?: boolean;
}) {
	const host = useAppState((s) => s.nodes[node]?.hostInfo);
	const online = useAppState((s) => s.nodes[node]?.connection === "open");
	const version = useAppState((s) => s.agentConfigVersion);
	const next = useAppState((s) => s.newChatRuntime[node]);
	const selected = useAppState((s) => s.newChatAccount[node]);
	const choice = useAppState((s) => s.newChatModel[node]?.model?.provider);
	const providers = useAppState((s) =>
		node === LOCAL_NODE ? s.localProviders : node === s.settingsNode ? s.providers : undefined,
	);
	const wallet = useContext(CloudQuotaContext);
	const cloud = wallet?.node === node ? wallet : undefined;
	useRoutingVersion();

	const runtime = (session ? session.runtime : next) ?? "pi";
	const info = runtimes.find((r) => r.id === runtime);
	const cloudAccount = () => (
		<AccountSummary
			node={node}
			section="account"
			caption={cloud ? YUNLIAN_NAME : "按量计费"}
			name={cloud?.name || YUNLIAN_NAME}
			note={cloud ? `余额 ${cloud.balance}` : online ? "余额未知" : "未连接"}
		/>
	);
	if (!isAccountRuntime(runtime)) {
		const id = session ? provider : (choice ?? providers?.defaultModel?.provider);
		if (runtime !== "pi" || !id || !isYunlianProvider(providers?.providers.find((p) => p.id === id) ?? { id }))
			return null;
		return cloudAccount();
	}

	const section = nativeAccountSection(runtime);
	const agent = agentRuntimeLabel(runtime);
	const accounts = info?.accounts;
	const supported = hostSpeaksMinor(host, 102);
	const key = !session && !selected && supported && host ? policyKey(host.hostId, runtime) : undefined;
	const policy = key ? readPolicy(key) : undefined;
	// Automatic routing confirms a subscription only when sending. Preview its first unpaused choice.
	let id = session ? (session.accountId ?? "host") : (selected ?? accounts?.find((a) => a.isDefault)?.id);
	if (key && policy?.autoRecover) {
		id = policy.order.find((id) => accounts?.some((a) => a.id === id) && !accountPause(key, id));
		if (!id) return <AccountSummary node={node} section={section} name="自动选择" caption={agent} note="发送时确认" />;
	}
	if (!id) return null;
	const scope = session ? (recent ? "最近会话" : "当前账号") : policy?.autoRecover ? "优先账号" : "新会话";
	const caption = `${agent} · ${scope}`;
	if (id === "host" && info?.accountApi) {
		const api = info.accountApi.name;
		if (YUNLIAN_LINES.some((line) => api.endsWith(` · ${line.url}`))) return cloudAccount();
		return <AccountSummary node={node} section={section} name={api} caption={caption} note="按量计费" />;
	}
	const account = accounts?.find((a) => a.id === id);
	const name = account?.name ?? session?.accountName ?? (id === "host" ? "主机配置" : "订阅账号");
	const label: AccountLabel = { node, section, name, caption };
	if (!online || !supported || !info?.available || !account) {
		const note = !online ? "未连接" : !supported ? "需更新 Pier" : "暂无额度数据";
		return <AccountSummary {...label} note={note} />;
	}
	return (
		<Subscription
			key={`${node}:${host?.hostId}:${runtime}:${id}:${version}`}
			{...label}
			runtime={runtime}
			id={id}
			running={running}
		/>
	);
}
