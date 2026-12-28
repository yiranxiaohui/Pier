import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AgentAccountSettings } from "../src/components/AgentAccountSettings.tsx";

vi.mock("../src/lib/store.tsx", () => ({
	useStore: () => ({}),
	useSettingsTarget: () => ({ local: false, name: "Workstation", online: true, hostInfo: { platform: "win32" } }),
}));

function render(runtime: "codex" | "claude-code", executable?: string, proxy?: string) {
	return renderToStaticMarkup(createElement(AgentAccountSettings, { runtime, executable, proxy, onSaved: vi.fn() }));
}

describe("native agent account settings", () => {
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
