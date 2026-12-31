import type { AccountOverview, AgentRuntimeInfo, NativeQuotaWindow, SessionSummary } from "@pier/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveAccount } from "../src/components/ActiveAccount.tsx";
import { setPause } from "../src/lib/account-availability.ts";
import { accountQuota, CloudQuotaContext } from "../src/lib/account-quota.ts";
import { policyKey, savePolicy } from "../src/lib/account-routing.ts";
import type { AppState } from "../src/lib/store.tsx";

const { state, read } = vi.hoisted(() => ({
	state: {} as AppState,
	read: vi.fn(),
}));
vi.mock("../src/lib/store.tsx", () => ({
	LOCAL_NODE: "local",
	useStore: () => ({}),
	useAppState: (selector: (s: AppState) => unknown) => selector(state),
}));
vi.mock("../src/lib/use-active-quota.ts", () => ({ useActiveQuota: read }));

const codex = {
	id: "codex",
	available: true,
	accounts: [
		{ id: "host", name: "主机配置", isDefault: false },
		{ id: "work", name: "工作账号", isDefault: true },
		{ id: "other", name: "备用账号", isDefault: false },
	],
} as AgentRuntimeInfo;

function render(
	session?: Partial<SessionSummary>,
	info = codex,
	provider?: string,
	walletNode?: string,
	recent = false,
) {
	const quota = accountQuota({
		site: { name: "云链API", quota: { type: "USD", perUnit: 100 } },
		user: { username: "cloud-test", quota: 250, usedQuota: 750 },
	} as AccountOverview);
	return renderToStaticMarkup(
		createElement(
			CloudQuotaContext.Provider,
			{ value: walletNode ? { ...quota, node: walletNode } : undefined },
			createElement(ActiveAccount, {
				node: "peer",
				session: session as SessionSummary | undefined,
				runtimes: [info],
				provider,
				recent,
			}),
		),
	);
}

beforeEach(() => {
	const values = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	Object.assign(state, {
		nodes: { peer: { connection: "open", hostInfo: { hostId: "peer", protocolVersion: "1.102" } } },
		settingsNode: "local",
		newChatRuntime: { peer: "codex" },
		newChatAccount: {},
		newChatModel: {},
	});
	read.mockReset().mockReturnValue({
		windows: [
			{ remainingPercent: 82, windowMinutes: 300 },
			{ remainingPercent: 0, windowMinutes: 10080 },
		],
		refresh: vi.fn(),
	});
});
afterEach(() => vi.unstubAllGlobals());

describe("account summary above conversations", () => {
	it("uses the session's owner and latest profile name, even with a different default or pending selection", () => {
		state.newChatAccount.peer = "host";
		const html = render({ runtime: "codex", accountId: "other", accountName: "旧名" });
		expect(read).toHaveBeenCalledWith("peer", "codex", "other", false);
		expect(html).toContain("Codex · 当前账号 · 备用账号");
		expect(html).not.toContain("旧名");
		expect(html).toMatch(/5 小时剩余 82%.*每周剩余 0%/);
		expect(html).toContain('data-quota="empty"');
		expect(html).toContain("刷新「备用账号」的剩余额度");
	});

	it("keeps the host profile distinct from the default subscription and labels the recent session", () => {
		expect(render({ runtime: "codex" }, codex, undefined, undefined, true)).toContain("Codex · 最近会话 · 主机配置");
		expect(read).toHaveBeenCalledWith("peer", "codex", "host", false);
	});

	it("previews the default, first unpaused priority or explicit choice without claiming a pending selection is final", () => {
		expect(render()).toContain("新会话 · 工作账号");
		const key = policyKey("peer", "codex");
		savePolicy(key, { order: ["other", "work"], autoRecover: true, retryMinutes: 0 });
		expect(render()).toContain("优先账号 · 备用账号");
		setPause(key, "other", { checkAt: Date.now() + 60_000 });
		expect(render()).toContain("优先账号 · 工作账号");
		setPause(key, "work", { checkAt: Date.now() + 60_000 });
		expect(render()).toContain("发送时确认");
		state.newChatAccount.peer = "host";
		expect(render()).toContain("新会话 · 主机配置");
	});

	it("shows only valid periods, including a fractional Claude weekly balance and its reset", () => {
		const windows: NativeQuotaWindow[] = [
			{ remainingPercent: 0, windowMinutes: 300, resetsAt: Date.now() - 500 },
			{ remainingPercent: 0.4, windowMinutes: 10080, resetsAt: Date.now() + 60_000 },
		];
		read.mockReturnValue({ windows });
		const html = render({ runtime: "claude-code", accountId: "work" }, { ...codex, id: "claude-code" });
		expect(read).toHaveBeenCalledWith("peer", "claude-code", "work", false);
		expect(html).toMatch(/Claude Code · 当前账号.*每周剩余 &lt;1%.*重置/);
		expect(html).not.toContain("5 小时");
	});

	it("does not count an unavailable, failed or expired reading as exhaustion", () => {
		const session = { runtime: "codex", accountId: "work" };
		read.mockReturnValue({ windows: [] });
		expect(render(session)).toContain("暂无额度数据");
		read.mockReturnValue({ windows: [], failed: true });
		expect(render(session)).toContain("额度查询失败");
		expect(render(session)).not.toContain("0%");
	});

	it("keeps the previous percentages and marks a failed background refresh in the tooltip", () => {
		read.mockReturnValue({
			windows: [{ remainingPercent: 71, windowMinutes: 300 }],
			failed: true,
			updatedAt: Date.now() - 180_000,
			refresh: vi.fn(),
		});
		const html = render({ runtime: "codex" });
		expect(html).toContain("5 小时剩余 71%");
		expect(html).toContain("更新于 3 分钟前");
		expect(html).toContain("刷新失败，显示上次查询结果");
		expect(html).not.toContain("查询额度…");
	});

	it("does not request quota from old or disconnected computers", () => {
		const session = { runtime: "codex", accountId: "work" };
		Object.assign(state.nodes.peer?.hostInfo ?? {}, { protocolVersion: "1.101" });
		expect(render(session)).toContain("需更新 Pier");
		Object.assign(state.nodes.peer ?? {}, { connection: "none" });
		expect(render(session)).toContain("未连接");
		expect(read).not.toHaveBeenCalled();
	});

	it("never substitutes a subscription percentage for a paid API or a different computer's wallet", () => {
		const api = { id: "api", name: "company · https://example.com" };
		expect(render({ runtime: "codex" }, { ...codex, accountApi: api })).toContain("按量计费");
		const pi = { runtime: "pi" };
		expect(render(pi, codex, "yunlian-work", "local")).not.toContain("cloud-test");
		expect(render(pi, codex, "yunlian-work", "peer")).toContain("cloud-test，余额 $2.50");
		expect(render(pi, codex, "local-model", "peer")).toBe("");
		expect(read).not.toHaveBeenCalled();
	});
});
