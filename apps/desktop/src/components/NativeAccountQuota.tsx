import type { NativeAccount, NativeAgentRuntime, NativeQuotaWindow } from "@pier/protocol";
import { levelOf, quotaClock, quotaPercent, quotaPeriod, quotaReset } from "../lib/account-quota.ts";
import { useActiveQuota } from "../lib/use-active-quota.ts";
import { IconLoader, IconRefresh } from "./Icons.tsx";

export function QuotaWindow({ window, now }: { window: NativeQuotaWindow; now: number }) {
	const { remainingPercent: left, windowMinutes, resetsAt } = window;
	const expired = resetsAt !== undefined && resetsAt <= now;
	return (
		<div className="profile-window" data-quota={expired ? undefined : levelOf(left)}>
			<div className="profile-window-label">
				<span>{quotaPeriod(windowMinutes)}</span>
				{expired ? (
					<span>已到重置时间，请刷新</span>
				) : (
					<>
						<strong>剩余 {quotaPercent(left)}</strong>
						{resetsAt ? <time dateTime={new Date(resetsAt).toISOString()}>{quotaReset(resetsAt, now)}</time> : null}
					</>
				)}
			</div>
			<div className="profile-meter" aria-hidden="true">
				{!expired && <div style={{ width: `${left}%` }} />}
			</div>
		</div>
	);
}

/** The settings page shares the same display as conversation headers on this computer. */
export function NativeAccountQuota({
	node,
	runtime,
	account,
	disabled,
}: {
	node: string;
	runtime: NativeAgentRuntime;
	account: NativeAccount;
	disabled: boolean;
}) {
	const { windows, updatedAt, busy, pending, failed, refresh } = useActiveQuota(node, runtime, account.id, false);
	const label = `刷新「${account.name}」的订阅额度`;
	const now = Date.now();
	return (
		<div className="profile-quota">
			{windows.length ? (
				<div className="profile-windows">
					{windows.map((window, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the two independent limits may share a period.
						<QuotaWindow window={window} now={now} key={i} />
					))}
				</div>
			) : pending || busy ? (
				<span role="status">
					{busy ? (
						<>
							<IconLoader className="spin" size={13} /> 正在查询订阅额度…
						</>
					) : null}
				</span>
			) : failed ? (
				<span>额度查询失败，请检查网络或更新 Agent 后重试。</span>
			) : (
				<span>
					未获取到订阅额度，可在 {runtime === "codex" ? "Codex 终端输入 /status" : "Claude Code 终端输入 /usage"} 查看。
				</span>
			)}
			<button
				className="ghost profile-quota-refresh"
				type="button"
				title={label}
				aria-label={label}
				disabled={disabled || busy}
				onClick={refresh}
			>
				{failed && windows.length ? "刷新失败 · " : null}
				{updatedAt && windows.length ? `${quotaClock.format(updatedAt)} 更新` : pending ? "刷新" : "重试"}
				<IconRefresh size={13} className={busy ? "spin" : undefined} />
			</button>
		</div>
	);
}
