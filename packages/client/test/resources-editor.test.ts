import { describe, expect, it } from "vitest";
import {
	mcpConfig,
	mcpDraft,
	pluginActions,
	resourceRequestTimeoutMs,
	resourceRuntimes,
} from "../src/resources-editor.ts";

describe("unified MCP forms", () => {
	it("round trips OpenCode local and remote definitions in the desktop and mobile form", () => {
		expect(resourceRuntimes(true)).toContain("opencode");
		expect(resourceRuntimes(false)).not.toContain("opencode");
		for (const config of [
			{
				type: "local",
				command: ["node", "a path/with spaces.js", "--port", "3"],
				environment: { USER: "{env:USER}" },
				timeout: 2000,
			},
			{ type: "remote", url: "https://example.com", headers: { Authorization: "{env:TOKEN}" }, oauth: false },
		]) {
			const draft = mcpDraft({
				runtime: "opencode",
				name: "demo",
				scope: "user",
				revision: "x",
				path: "/tmp/demo",
				enabled: true,
				config,
			});
			expect(mcpConfig(draft, "opencode")).toEqual(config);
		}
	});
	it("retains native advanced settings and maps HTTP headers between agents", () => {
		const draft = mcpDraft({
			name: "docs",
			runtime: "codex",
			scope: "user",
			path: "/config",
			enabled: true,
			revision: "x",
			config: {
				url: "https://example.com/mcp",
				http_headers: { Authorization: "sample" },
				bearer_token_env_var: "TOKEN",
				enabled_tools: ["search"],
			},
		});
		expect(mcpConfig(draft, "codex")).toEqual({
			url: "https://example.com/mcp",
			http_headers: { Authorization: "sample" },
			bearer_token_env_var: "TOKEN",
			enabled_tools: ["search"],
		});
		expect(mcpConfig(draft, "claude-code")).toMatchObject({ type: "http", headers: { Authorization: "sample" } });
	});
	it("keeps arguments with spaces intact and removes HTTP fields when switching to stdio", () => {
		const draft = {
			...mcpDraft(),
			transport: "stdio" as const,
			command: "npx",
			args: "-y\n/path/with spaces",
			advanced: '{"url":"old","startup_timeout_sec":30}',
		};
		expect(mcpConfig(draft, "pi")).toEqual({
			command: "npx",
			type: "stdio",
			args: ["-y", "/path/with spaces"],
			startup_timeout_sec: 30,
		});
	});
	it("rejects malformed JSON and non-string environment values", () => {
		expect(() => mcpConfig({ ...mcpDraft(), command: "node", transport: "stdio", env: '{"TOKEN":3}' }, "pi")).toThrow(
			"字符串键值表",
		);
		expect(() => mcpConfig({ ...mcpDraft(), advanced: "invalid" }, "pi")).toThrow("有效的 JSON");
	});
	it("edits pi project overrides without inventing or copying connection credentials", () => {
		const draft = mcpDraft({
			name: "docs",
			runtime: "pi",
			scope: "project",
			path: "/project/.pi/mcp.json",
			enabled: false,
			revision: "x",
			config: { enabled: false, exposure: "direct" },
		});
		expect(draft.transport).toBe("inherit");
		expect(mcpConfig(draft, "pi")).toEqual({ exposure: "direct" });
	});
});

describe("native plugin support", () => {
	it("gates actions on the selected Host and scope in both clients", () => {
		const unavailable = { supported: false, install: false, uninstall: false };
		expect(pluginActions("codex", "1.103", "")).toEqual(unavailable);
		expect(pluginActions("codex", undefined, "")).toEqual(unavailable);
		expect(pluginActions("codex", "1.104", "")).toEqual({ supported: true, install: true, uninstall: true });
		expect(pluginActions("codex", "1.104", "workspace")).toEqual({ supported: true, install: false, uninstall: false });
		expect(pluginActions("claude-code", "1.74", "")).toEqual({ supported: true, install: false, uninstall: false });
		expect(pluginActions("claude-code", "1.75", "workspace")).toEqual({
			supported: true,
			install: false,
			uninstall: true,
		});
		expect(pluginActions("opencode", "1.104", "")).toEqual(unavailable);
		expect(pluginActions("pi", "1.104", "")).toEqual(unavailable);
		expect(resourceRequestTimeoutMs("plugins.install")).toBe(90_000);
		expect(resourceRequestTimeoutMs("plugins.uninstall")).toBe(90_000);
	});
});
