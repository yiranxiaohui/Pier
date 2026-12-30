import type { NativeAccount, NativeAgentRuntime, NativeQuotaWindow } from "@pier/protocol";
import { useEffect, useRef, useState } from "react";
import { levelOf, quotaClock, quotaPercent, quotaPeriod, quotaReset } from "../lib/account-quota.ts";
import { useStore } from "../lib/store.tsx";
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

type Reading = { windows: NativeQuotaWindow[]; at: number } | "failed" | "loading";

/** Mounted only for the selected computer's signed-in official accounts. */
export function NativeAccountQuota({
	runtime,
	account,
	disabled,
	checkAt,
}: {
	runtime: NativeAgentRuntime;
	account: NativeAccount;
	disabled: boolean;
	checkAt?: number;
}) {
	const store = useStore();
	const [reading, setReading] = useState<Reading>("loading");
	const [refresh, setRefresh] = useState(0);
	const [now, setNow] = useState(Date.now);
	const previousCheck = useRef(checkAt);
	useEffect(() => {
		const restored = previousCheck.current && !checkAt;
		previousCheck.current = checkAt;
		const stale =
			reading === "failed" ||
			(typeof reading === "object" &&
				(!reading.windows.length || reading.windows.some((w) => w.remainingPercent === 0)));
		if (restored && stale) setRefresh((n) => n + 1);
		if (!checkAt || checkAt <= Date.now()) return;
		const delay = checkAt - Date.now() + 500;
		if (delay > 2_147_483_647) return;
		const timer = setTimeout(() => setRefresh((n) => n + 1), delay);
		return () => clearTimeout(timer);
	}, [checkAt, reading]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the refresh button requests a fresh reading.
	useEffect(() => {
		const controller = new AbortController();
		setReading("loading");
		void store.nativeAccountQuota(runtime, account.id, controller.signal).then(
			(windows) => {
				if (controller.signal.aborted) return;
				const at = Date.now();
				setReading({ windows, at });
				setNow(at);
			},
			() => {
				if (!controller.signal.aborted) setReading("failed");
			},
		);
		return () => controller.abort();
	}, [store, runtime, account.id, refresh]);
	useEffect(() => {
		if (typeof reading !== "object") return;
		const next = Math.min(...reading.windows.map((w) => (w.resetsAt && w.resetsAt > now ? w.resetsAt : Infinity)));
		if (!Number.isFinite(next)) return;
		const timer = setTimeout(() => setNow(Date.now()), Math.min(next - now, 86_400_000));
		return () => clearTimeout(timer);
	}, [reading, now]);

	const label = `刷新「${account.name}」的订阅额度`;
	return (
		<div className="profile-quota">
			{reading === "loading" ? (
				<span role="status">
					<IconLoader className="spin" size={13} /> 正在查询订阅额度…
				</span>
			) : (
				<>
					{reading === "failed" ? (
						<span>额度查询失败，请检查网络或更新 Agent 后重试。</span>
					) : reading.windows.length === 0 ? (
						<span>
							未获取到订阅额度，可在 {runtime === "codex" ? "Codex 终端输入 /status" : "Claude Code 终端输入 /usage"}{" "}
							查看。
						</span>
					) : (
						<div className="profile-windows">
							{reading.windows.map((window, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: primary and secondary slots may have the same duration.
								<QuotaWindow window={window} now={now} key={i} />
							))}
						</div>
					)}
					<button
						className="ghost profile-quota-refresh"
						type="button"
						title={label}
						aria-label={label}
						disabled={disabled}
						onClick={() => setRefresh((n) => n + 1)}
					>
						{typeof reading === "object" && reading.windows.length ? `${quotaClock.format(reading.at)} 更新` : "重试"}
						<IconRefresh size={13} />
					</button>
				</>
			)}
		</div>
	);
}
