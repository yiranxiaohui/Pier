import type { AccountOverview } from "@pier/protocol";
import { createContext, useCallback, useEffect, useRef, useState } from "react";
import { LOCAL_NODE, useAppState, useStore } from "./store.tsx";
import { formatQuota } from "./yunlian.ts";

/** How often the balance is read again while the window is visible. */
const REFRESH_MS = 5 * 60_000;
/** Coming back to the window reads it again when the last reading is older than this. */
const STALE_MS = 60_000;

/** Color bands of the navigation rail's tank, from full to nearly empty. */
export type QuotaLevel = "full" | "half" | "low" | "empty";

export interface AccountQuota {
	name: string;
	balance: string;
	/** Share of the account's quota still left: remaining ÷ (remaining + used), 0–100. */
	percent: number;
	level: QuotaLevel;
	/** Balance details for the tooltip. */
	title: string;
}

export function levelOf(percent: number): QuotaLevel {
	if (percent >= 60) return "full";
	if (percent >= 30) return "half";
	if (percent >= 10) return "low";
	return "empty";
}

export const quotaClock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const date = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });

export function quotaPeriod(minutes?: number) {
	if (!minutes) return "订阅额度";
	if (minutes === 10080) return "每周";
	if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
	if (minutes % 60 === 0) return `${minutes / 60} 小时`;
	return `${minutes} 分钟`;
}

export function quotaPercent(value: number) {
	if (value > 0 && value < 1) return "<1%";
	if (value < 100 && value > 99) return ">99%";
	return `${Math.round(value)}%`;
}

export function quotaReset(resetsAt: number, now: number) {
	const today = new Date(now).toDateString() === new Date(resetsAt).toDateString();
	return `${today ? "今天" : date.format(resetsAt)} ${quotaClock.format(resetsAt)} 重置`;
}

export function accountQuota(overview: AccountOverview): AccountQuota {
	const { site, user } = overview;
	const remain = Math.max(0, user.quota);
	const total = remain + Math.max(0, user.usedQuota);
	let percent = total > 0 ? Math.round((remain / total) * 100) : 0;
	// Never round a little balance to empty, or an almost full one to full.
	if (remain > 0 && percent === 0) percent = 1;
	if (remain < total && percent === 100) percent = 99;
	const quota = (value: number) => formatQuota(value, site.quota);
	return {
		name: user.displayName || user.username,
		balance: quota(user.quota),
		percent,
		level: levelOf(percent),
		title: `${site.name} 余额 ${quota(user.quota)} · 剩余 ${percent}%（历史消耗 ${quota(user.usedQuota)}）\n点击打开账号管理中的云链API`,
	};
}

/** Share only the display data between the rail and the workspace, never tokens or API keys. */
export const CloudQuotaContext = createContext<(AccountQuota & { node: string }) | undefined>(undefined);

/**
 * The 云链API balance of the workspace's computer (the managed one while in settings), or undefined while signed out
 * (or unknown). Read again every few minutes, when the window comes back, and after leaving the
 * cloud account page, where the user may have signed in, out or topped up.
 */
export function useAccountQuota() {
	const store = useStore();
	const node = useAppState((s) => (s.settings ? s.settingsNode : s.node));
	const open = useAppState((s) =>
		node === LOCAL_NODE
			? s.host.state === "ready" && s.localConnection === "open"
			: s.nodes[node]?.connection === "open",
	);
	const onAccountPage = useAppState((s) => s.settings === "account");
	const sync = useAppState((s) => s.settingsSync);
	const [quota, setQuota] = useState<AccountQuota & { node: string }>();
	const seq = useRef(0);
	const readAt = useRef(0);

	const refresh = useCallback(async () => {
		const client = store.nodeClient(node);
		if (!client) return;
		const id = ++seq.current;
		readAt.current = Date.now();
		try {
			const overview = await client.request("account.overview", {}, { timeoutMs: 45_000 });
			if (id === seq.current) setQuota({ node, ...accountQuota(overview) });
		} catch {
			// Signed out, or the login expired: hide the tank. Other failures keep the last reading.
			const status = await client.request("account.status", {}, { timeoutMs: 45_000 }).catch(() => undefined);
			if (id === seq.current && status && !status.user) setQuota(undefined);
		}
	}, [store, node]);

	// Another computer's account: forget this one's reading.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset whenever the computer changes.
	useEffect(() => {
		seq.current++;
		setQuota(undefined);
	}, [node]);

	// The cloud account page reads the account itself; read it again once the user leaves it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: also reread when settings sync again.
	useEffect(() => {
		if (open && !onAccountPage) void refresh();
	}, [open, onAccountPage, sync, refresh]);

	useEffect(() => {
		if (!open || onAccountPage) return;
		const visible = () => document.visibilityState === "visible";
		const back = () => {
			if (visible() && Date.now() - readAt.current >= STALE_MS) void refresh();
		};
		const timer = window.setInterval(() => {
			if (visible()) void refresh();
		}, REFRESH_MS);
		window.addEventListener("focus", back);
		document.addEventListener("visibilitychange", back);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", back);
			document.removeEventListener("visibilitychange", back);
		};
	}, [open, onAccountPage, refresh]);

	return open && quota?.node === node ? quota : undefined;
}
