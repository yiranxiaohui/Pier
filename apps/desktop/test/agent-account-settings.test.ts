import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AgentAccountSettings } from "../src/components/AgentAccountSettings.tsx";
import { NativeAccountList } from "../src/components/NativeAccountList.tsx";

const host = vi.hoisted(() => ({ platform: "win32", protocolVersion: "1.96" }));

vi.mock("../src/lib/store.tsx", () => ({
	useStore: () => ({}),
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

	it("shows the node on a 1.98 Host without displaying its temporary loopback address", () => {
		host.protocolVersion = "1.98";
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
			expect(html).not.toMatch(/127\.0\.0\.1|internal-node/);
		} finally {
			host.protocolVersion = "1.96";
		}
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
