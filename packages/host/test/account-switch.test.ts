import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MethodParamsSchemas } from "@pier/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountApi, requireAccountApi } from "../src/account-route.ts";
import { AgentConfigFiles } from "../src/runtimes/agent-config.ts";
import { LiveTranscript, subscriptionExhausted } from "../src/runtimes/live-transcript.ts";
import { Recorder, startTestHost } from "./helpers.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("switching a native account", () => {
	it("only flags a terminal subscription limit with no prior tool execution", () => {
		expect(subscriptionExhausted("You've hit your usage limit.")).toBe(true);
		expect(subscriptionExhausted("You've hit your limit · resets 9pm")).toBe(true);
		expect(subscriptionExhausted("Quota reached", "usageLimitExceeded")).toBe(true);
		for (const text of [
			"429 Too Many Requests",
			"timed out",
			"Error in tool: Usage limit reached",
			"Invalid API Key",
			"context limit exceeded",
			"exceeded retry limit",
		])
			expect(subscriptionExhausted(text)).toBe(false);
		const events: unknown[] = [];
		const transcript = new LiveTranscript(
			(e) => events.push(e),
			() => ({ provider: "codex" }),
		);
		transcript.startRun();
		transcript.toolCall({ type: "toolCall", id: "tool", name: "write", arguments: {} });
		transcript.endRun("Usage limit reached", true);
		expect(events.at(-1)).toEqual({ type: "agent_settled" });
		transcript.startRun();
		transcript.endRun("Usage limit reached", true);
		expect(events.at(-1)).toMatchObject({ subscriptionExhausted: true });
	});

	it("binds automatic API handoffs to the confirmed destination and rejects project overrides", () => {
		vi.stubEnv("OPENAI_BASE_URL", undefined);
		vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
		const root = mkdtempSync(join(tmpdir(), "pier-api-route-"));
		try {
			const files = new AgentConfigFiles({ codex: () => root, "claude-code": () => root, opencode: () => root });
			expect(accountApi(files, "codex")).toBeUndefined();
			writeFileSync(
				join(root, "config.toml"),
				'model_provider = "work"\n[model_providers.work]\nbase_url = "https://example.test/path/v1"\nexperimental_bearer_token = "fixture"\n',
			);
			writeFileSync(
				join(root, "settings.json"),
				JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.test/path", ANTHROPIC_AUTH_TOKEN: "fixture" } }),
			);
			for (const runtime of ["codex", "claude-code"] as const) {
				const api = accountApi(files, runtime);
				if (!api) throw new Error("Missing destination");
				expect(api.name).toContain("https://example.test");
				expect(JSON.stringify(api)).not.toMatch(/fixture|path/);
				requireAccountApi(files, runtime, root, "host", api.id);
				expect(() => requireAccountApi(files, runtime, root, "work", api.id)).toThrow("API 配置已变更");
				mkdirSync(join(root, runtime === "codex" ? ".codex" : ".claude"));
				writeFileSync(
					files.pathFor(runtime, "project", root),
					runtime === "codex"
						? 'model_provider = "other"'
						: JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://other.test" } }),
				);
				expect(() => requireAccountApi(files, runtime, root, "host", api.id)).toThrow("API 配置已变更");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("continues a Codex thread on an explicit account, including the non-default host, and keeps the original", async () => {
		const root = mkdtempSync(join(tmpdir(), "pier-switch-"));
		const server = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
		const t = await startTestHost({
			agents: {
				codex: {
					executable: process.execPath,
					args: [server],
					env: { ...process.env, CODEX_HOME: root, FAKE_CODEX_DIR: root },
				},
			},
		});
		try {
			const client = await t.connect();
			const { workspace } = await client.request("workspace.add", { path: t.workspaceDir });
			const runtime = "codex";
			const { accounts } = await client.request("runtime.updateAccount", {
				runtime,
				change: { action: "create", name: "work" },
			});
			const account = accounts.find((a) => a.directory);
			if (!account) throw new Error("Missing managed account");
			await client.request("runtime.updateAccount", { runtime, change: { action: "default", id: account.id } });
			const { session } = await client.request("session.create", { workspaceId: workspace.id, runtime });
			const params = { runtime, workspaceId: workspace.id, sessionId: session.id };
			const rec = new Recorder();
			await client.subscribe(session.id, rec.handler, { workspaceId: workspace.id });
			await client.request("session.prompt", { sessionId: session.id, text: "模拟额度耗尽" });
			expect((await rec.waitForType("agent_settled")).event).toMatchObject({ subscriptionExhausted: true });
			expect(MethodParamsSchemas["session.handoff"].safeParse({ ...params, accountId: "/tmp" }).success).toBe(false);
			await expect(
				client.request("session.handoff", { ...params, accountId: "host", sourceSeq: 0 }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				client.request("session.handoff", { ...params, accountId: "host", expectedApi: "0".repeat(64) }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			const out = await client.request("session.handoff", { ...params, accountId: "host" });
			expect(out.session.accountId).toBeUndefined();
			expect(out.session.id).not.toBe(session.id);
			expect(out.session.pendingHandoff?.sessionId).toBe(session.id);
			expect((await client.request("session.snapshot", { sessionId: session.id })).session.accountId).toBe(account.id);
			const back = await client.request("session.handoff", { ...params, accountId: account.id, mode: "record" });
			expect(back.session.accountId).toBe(account.id);
			expect(back.handoff.mode).toBe("record");
		} finally {
			await t.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
