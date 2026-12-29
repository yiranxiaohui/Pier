import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MethodParamsSchemas } from "@pier/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeAccountProxyEnv, usesClaudeApi } from "../src/claude/account-proxy.ts";
import type { CodexRuntime } from "../src/codex/codex-runtime.ts";
import { ConfigStore } from "../src/config.ts";
import { FakeClaude } from "./fake-claude.ts";
import { Recorder, startTestHost } from "./helpers.ts";

const codexProxy = "http://127.0.0.1:7890";
const claudeProxy = "https://proxy.example:8443";
const server = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));

describe("official account proxies", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("accepts only HTTP(S) origins for native agents", () => {
		const schema = MethodParamsSchemas["runtime.setAccountProxy"];
		expect(schema.parse({ runtime: "codex", proxy: " https://[::1]:8080/ " }).proxy).toBe("https://[::1]:8080");
		for (const proxy of [
			"",
			"http://",
			"http://proxy:0",
			"http://proxy:99999",
			"socks5://proxy",
			"http://a:b@proxy",
			"http://proxy/path",
			"http://proxy?q=x",
			"http://proxy#f",
			"http://proxy\nfoo",
		]) {
			expect(schema.safeParse({ runtime: "codex", proxy }).success).toBe(false);
		}
		expect(schema.safeParse({ runtime: "pi", proxy: codexProxy }).success).toBe(false);
	});

	it("saves, broadcasts and clears each agent independently without changing CLI config", async () => {
		const t = await startTestHost({
			agents: { codex: { executable: process.execPath }, claudeCode: { executable: process.execPath } },
		});
		try {
			const client = await t.connect();
			const observer = await t.connect();
			const recorder = new Recorder();
			observer.onEvent(recorder.handler);
			const changed = recorder.waitForType("runtime.changed", recorder.mark());
			await client.request("runtime.setAccountProxy", { runtime: "codex", proxy: `${codexProxy}/` });
			expect((await changed).event).toMatchObject({ runtime: "codex" });
			await client.request("runtime.setAccountProxy", { runtime: "claude-code", proxy: claudeProxy });
			const read = () => new ConfigStore(join(t.root, "pier", "config.json"));
			expect(read().accountProxy("codex")).toBe(codexProxy);
			expect((await observer.request("runtime.installStatus", { runtime: "claude-code" })).accountProxy).toBe(
				claudeProxy,
			);
			await expect(
				client.request("runtime.setAccountProxy", { runtime: "codex", proxy: "https://host/path" }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(read().accountProxy("codex")).toBe(codexProxy);
			await client.request("runtime.setAccountProxy", { runtime: "codex", proxy: null });
			expect(read().accountProxy("codex")).toBeUndefined();
			expect(read().accountProxy("claude-code")).toBe(claudeProxy);
			expect(read().accountProxy("opencode")).toBeUndefined();
		} finally {
			await t.close();
		}
	});

	it("separates ChatGPT, API key and custom provider processes, retaining active threads across edits", async () => {
		const root = mkdtempSync(join(tmpdir(), "pier-codex-proxy-"));
		const original = "http://system.example:9090";
		const env = { ...process.env, CODEX_HOME: root, FAKE_CODEX_DIR: root, OPENAI_BASE_URL: "", HTTPS_PROXY: original };
		const t = await startTestHost({ agents: { codex: { executable: process.execPath, args: [server], env } } });
		try {
			const client = await t.connect();
			const runtime = t.host.pool.runtime("codex") as CodexRuntime;
			const { workspace } = await client.request("workspace.add", { path: t.workspaceDir });
			const create = async (config: Record<string, unknown>) => {
				writeFileSync(join(root, "config.json"), JSON.stringify({ useProcessIds: true, ...config }));
				return (await client.request("session.create", { workspaceId: workspace.id, runtime: "codex" })).session.id;
			};
			await client.request("runtime.setAccountProxy", { runtime: "codex", proxy: codexProxy });
			const account = await create({});
			const unrecognized = await create({ accountType: "unknown" });
			const api = await create({ accountType: "apiKey" });
			const custom = await create({ model_provider: "other" });
			const direct = runtime.server();
			const proxied = runtime.server(codexProxy);
			expect(await proxied.request("fake/network", {})).toMatchObject({
				proxy: codexProxy,
				bypass: expect.stringContaining("127.0.0.1"),
			});
			expect(await direct.request("fake/network", {})).toMatchObject({ proxy: original });
			const threads = async (proxy: string) =>
				(await runtime.server(proxy).request<Array<{ threadId: string }>>("fake/threadStarts", {})).map(
					(s) => s.threadId,
				);
			expect(await threads(codexProxy)).toEqual([account, unrecognized]);
			expect(await threads("")).toEqual([api, custom]);
			await client.request("runtime.setAccountProxy", { runtime: "codex", proxy: claudeProxy });
			const next = await create({});
			expect(await threads(claudeProxy)).toEqual([next]);
			await client.request("session.prompt", { sessionId: account, text: "on original route" });
			await expect.poll(() => proxied.request("fake/lastTurn", { threadId: account })).not.toBeNull();
			expect(env.HTTPS_PROXY).toBe(original);
		} finally {
			await t.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves Claude API, gateway and cloud provider settings", () => {
		expect(usesClaudeApi([{ apiKeyHelper: "helper" }], {})).toBe(true);
		expect(usesClaudeApi([{ env: { ANTHROPIC_AUTH_TOKEN: "configured" } }], {})).toBe(true);
		expect(usesClaudeApi([], { ANTHROPIC_API_KEY: "configured" })).toBe(true);
		expect(usesClaudeApi([], { CLAUDE_CODE_USE_VERTEX: "1" })).toBe(true);
		expect(usesClaudeApi([], { CLAUDE_CODE_USE_VERTEX: "0" })).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"applies Claude proxy only to subscription sessions, honoring workspace overrides",
		async () => {
			for (const key of [
				"ANTHROPIC_BASE_URL",
				"ANTHROPIC_AUTH_TOKEN",
				"ANTHROPIC_API_KEY",
				"CLAUDE_CODE_USE_BEDROCK",
				"CLAUDE_CODE_USE_VERTEX",
				"CLAUDE_CODE_USE_FOUNDRY",
			])
				vi.stubEnv(key, undefined);
			vi.stubEnv("HTTPS_PROXY", "http://system.example:9090");
			const root = mkdtempSync(join(tmpdir(), "pier-claude-proxy-"));
			const executable = join(root, "claude");
			const auth = (authMethod: string) =>
				writeFileSync(executable, `#!/bin/sh\necho '{"loggedIn":true,"authMethod":"${authMethod}"}'\n`, {
					mode: 0o700,
				});
			writeFileSync(executable, `#!/bin/sh\necho '{"loggedIn":false}'\n`, { mode: 0o700 });
			expect(await claudeAccountProxyEnv(executable, claudeProxy, root)).toMatchObject({ HTTPS_PROXY: claudeProxy });
			await expect(claudeAccountProxyEnv(executable, claudeProxy, root, undefined, {})).rejects.toMatchObject({
				code: "CONFLICT",
			});
			auth("api_key");
			expect(await claudeAccountProxyEnv(executable, claudeProxy, root)).toBeUndefined();
			auth("claude.ai");
			const fake = new FakeClaude(root);
			const t = await startTestHost({
				agents: { claudeCode: { configDir: root, executable, sdk: fake.sdk, catalog: { models: [], commands: [] } } },
			});
			try {
				const client = await t.connect();
				const { workspace } = await client.request("workspace.add", { path: t.workspaceDir });
				await client.request("runtime.setAccountProxy", { runtime: "claude-code", proxy: claudeProxy });
				const send = async () => {
					const { session } = await client.request("session.create", {
						workspaceId: workspace.id,
						runtime: "claude-code",
					});
					await client.request("session.prompt", { sessionId: session.id, text: "hello" });
					await expect.poll(() => fake.options.at(-1)?.sessionId).toBe(session.id);
					return fake.options.at(-1)?.env;
				};
				expect(await send()).toMatchObject({ HTTPS_PROXY: claudeProxy, https_proxy: claudeProxy });
				mkdirSync(join(t.workspaceDir, ".claude"), { recursive: true });
				writeFileSync(
					join(t.workspaceDir, ".claude", "settings.local.json"),
					JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example" } }),
				);
				expect(await send()).toMatchObject({ HTTPS_PROXY: "http://system.example:9090" });
				expect(process.env.HTTPS_PROXY).toBe("http://system.example:9090");
			} finally {
				await t.close();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
});
