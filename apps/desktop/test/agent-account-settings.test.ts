import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AgentAccountSettings } from "../src/components/AgentAccountSettings.tsx";
import { NativeAccountList } from "../src/components/NativeAccountList.tsx";
import { QuotaWindow } from "../src/components/NativeAccountQuota.tsx";
import { ProxyNodeCheck } from "../src/components/ProxyNodeCheck.tsx";
import { updateAvailability } from "../src/lib/account-availability.ts";
import { policyKey, savePolicy } from "../src/lib/account-routing.ts";

const host = vi.hoisted(() => ({ platform: "win32", protocolVersion: "1.96", hostId: "" }));

vi.mock("../src/lib/store.tsx", () => ({
	useStore: () => ({}),
	useAppState: () => 0,
	useSettingsTarget: () => ({
		local: false,
		name: "Workstation",
		online: true,
		hostInfo: host,
	}),
}));

function render(runtime: "codex" | "claude-code", executable?: string, proxy?: string) {
	return renderToStaticMarkup(createElement(AgentAccountSettings, { runtime, executable, proxy, onSaved: vi.fn() }));
}

describe("native agent account settings", () => {
	it("keeps the host separate and displays subscription priority and the next recheck", () => {
		host.hostId = "test-peer";
		host.protocolVersion = "1.102";
		const values = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
		});
		try {
			const key = policyKey(host.hostId, "codex");
			savePolicy(key, { order: ["b", "a"], autoRecover: true, retryMinutes: 0 });
			updateAvailability(key, "b", [{ remainingPercent: 0, resetsAt: Date.now() + 300000 }]);
			const html = renderToStaticMarkup(
				createElement(NativeAccountList, {
					runtime: "codex",
					executable: "codex",
					onSaved: vi.fn(),
					accounts: [
						{ id: "host", name: "主机配置", isDefault: false },
						{ id: "a", name: "工作账号", isDefault: true, directory: "/a" },
						{ id: "b", name: "个人账号", isDefault: false, directory: "/b" },
					],
				}),
			);
			expect(html).toMatch(/主机配置.*个人账号.*优先级 1.*已自动禁用.*复查.*工作账号.*优先级 2/);
		} finally {
			host.hostId = "";
			host.protocolVersion = "1.96";
			vi.unstubAllGlobals();
		}
	});
	it("shows actual subscription windows and never rounds a positive balance to zero", () => {
		const now = new Date(2026, 11, 30, 10).getTime();
		const renderWindow = (minutes: number, remainingPercent: number, resetsAt?: number) =>
			renderToStaticMarkup(
				createElement(QuotaWindow, { now, window: { windowMinutes: minutes, remainingPercent, resetsAt } }),
			);
		expect(renderWindow(300, 0.4, now + 3600000)).toMatch(/5 小时.*剩余 &lt;1%.*今天 11:00 重置/);
		expect(renderWindow(10080, 0)).toMatch(/data-quota="empty".*每周.*剩余 0%/);
		expect(renderWindow(15, 85)).toMatch(/15 分钟.*剩余 85%.*width:85%/);
		expect(renderWindow(300, 0, now)).toContain("已到重置时间");
		expect(renderWindow(300, 0, now)).not.toContain("剩余 0%");
	});

	it.each(["1.101", "1.102"])("only offers quota refresh on a capable Host (%s)", (version) => {
		host.protocolVersion = version;
		try {
			const html = renderToStaticMarkup(
				createElement(NativeAccountList, {
					runtime: "codex",
					executable: "codex",
					accounts: [{ id: "host", name: "主机配置", isDefault: true }],
					onSaved: vi.fn(),
				}),
			);
			expect(html.includes("刷新登录状态和订阅额度")).toBe(version === "1.102");
			expect(html.includes("更新所选电脑上的 Pier 后可查看订阅额度")).toBe(version === "1.101");
		} finally {
			host.protocolVersion = "1.96";
		}
	});
	it.each(["codex", "claude-code"] as const)(
		"shows the remote %s account list with guided login and per-account proxies",
		(runtime) => {
			const html = renderToStaticMarkup(
				createElement(NativeAccountList, {
					runtime,
					executable: runtime === "codex" ? "codex.exe" : "claude.exe",
					accounts: [
						{ id: "host", name: "主机配置", isDefault: false },
						{ id: "work", name: "工作账号", isDefault: true, directory: "/work", proxy: "http://127.0.0.1:7890" },
						{ id: "home", name: "个人账号", isDefault: false, directory: "/home", proxy: "https://proxy.example" },
					],
					onSaved: vi.fn(),
				}),
			);
			expect(html).toContain(runtime === "codex" ? "Codex 官方账号" : "Claude Code 官方账号");
			expect(html).toContain("登录状态保存在「Workstation」");
			expect(html.match(/class="profile-sign-in"/g)).toHaveLength(3);
			expect(html).toMatch(/主机配置.*沿用主机网络.*工作账号.*默认.*127\.0\.0\.1:7890.*个人账号.*proxy\.example/);
			expect(html).toContain("添加账号");
			expect(html).toContain("Agent 配置");
			expect(html).not.toContain("代理节点");
		},
	);

	it.each(["1.98", "1.99", "1.100", "1.101"])("shows a safe node label and gates testing on Host %s", (version) => {
		host.protocolVersion = version;
		try {
			const html = renderToStaticMarkup(
				createElement(NativeAccountList, {
					runtime: "codex",
					accounts: [
						{
							id: "host",
							name: "主机配置",
							isDefault: true,
							proxy: "http://127.0.0.1:34567",
							proxyNode: { id: "internal-node", name: "工作网络", protocol: "SOCKS5" },
						},
					],
					onSaved: vi.fn(),
				}),
			);
			expect(html).toContain("代理节点");
			expect(html).toContain("工作网络 · SOCKS5");
			expect(html.includes("测试节点")).toBe(version === "1.101");
			expect(html).toContain("浏览器授权和自定义 API");
			expect(html).not.toMatch(/127\.0\.0\.1|internal-node/);
		} finally {
			host.protocolVersion = "1.96";
		}
	});

	it("shows exit details and a separate non-submit retest button", () => {
		const html = renderToStaticMarkup(
			createElement(ProxyNodeCheck, {
				node: { id: "work", name: "Office", protocol: "VLESS" },
				tests: {
					supported: true,
					results: { work: { ip: "2001:db8::1", countryCode: "JP", latencyMs: 80, testedAt: "2026-12-29T03:00:00Z" } },
					batch: undefined,
					run: vi.fn(),
					stop: vi.fn(),
				},
				disabled: false,
			}),
		);
		expect(html).toMatch(/type="button".*重测.*80 ms.*日本.*JP.*2001:db8::1/);
	});

	it("offers proxy setup before installation without offering a login command", () => {
		const html = render("codex");
		expect(html).toContain("设置代理");
		expect(html).not.toContain("复制登录命令");
		expect(html).not.toContain("<input");
	});

	it("shows a saved address without exposing the editor or the removal action", () => {
		const html = render("codex", "codex.exe", "http://127.0.0.1:7890");
		expect(html).toContain("ChatGPT 账号登录");
		expect(html).toContain("复制登录命令");
		expect(html).toContain("http://127.0.0.1:7890");
		expect(html).toContain("编辑代理");
		expect(html).not.toMatch(/<input|移除代理/);
	});

	it("directs remote Claude users to the right shell and only asks for /login for manual login", () => {
		const html = render("claude-code", "claude.exe");
		expect(html).toContain("Claude 账号登录");
		expect(html).toContain("Workstation");
		expect(html).toContain("PowerShell");
		expect(html).toContain("/login");
		expect(render("claude-code", "claude.exe", "https://proxy.example")).not.toContain("/login");
	});
});
