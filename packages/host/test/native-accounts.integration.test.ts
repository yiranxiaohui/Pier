import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MethodParamsSchemas } from "@pier/protocol";
import { describe, expect, it } from "vitest";
import { ClaudeCodeRuntime } from "../src/claude/claude-runtime.ts";
import type { CodexRuntime } from "../src/codex/codex-runtime.ts";
import { ConfigStore } from "../src/config.ts";
import { profileEnv } from "../src/native-accounts.ts";
import { claudeProjectDirName, claudeTranscript } from "../src/native-handoff/claude.ts";
import { FakeClaude } from "./fake-claude.ts";
import { Recorder, startTestHost } from "./helpers.ts";

const server = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const proxy1 = "http://127.0.0.1:7890";
const proxy2 = "http://127.0.0.1:7891";

describe("native account selection", () => {
	it("rejects path injection, renaming the host, and proxies containing credentials", () => {
		const schema = MethodParamsSchemas["runtime.updateAccount"];
		for (const change of [
			{ action: "remove", id: "../other" },
			{ action: "edit", id: "host", name: "alias", proxy: null },
			{ action: "create", name: "  " },
			{ action: "create", name: "a", proxy: "http://user:pass@proxy.example" },
		])
			expect(schema.safeParse({ runtime: "codex", change }).success).toBe(false);
		expect(MethodParamsSchemas["session.create"].safeParse({ workspaceId: "ws", accountId: "/etc" }).success).toBe(
			false,
		);
	});

	it("isolates inherited API settings without changing the original environment", () => {
		const env = {
			OPENAI_API_KEY: "example",
			CLAUDE_CODE_OAUTH_TOKEN: "example",
			ANTHROPIC_BASE_URL: "https://api.example",
			CODEX_SQLITE_HOME: "shared",
		};
		const claude = profileEnv("claude-code", "one", env);
		const codex = profileEnv("codex", "two", env);
		expect(claude.CLAUDE_CONFIG_DIR).toBe("one");
		expect(claude.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
		expect(claude.ANTHROPIC_BASE_URL).toBeUndefined();
		expect(codex.CODEX_HOME).toBe("two");
		expect(codex.CODEX_SQLITE_HOME).toBeUndefined();
		expect(codex.OPENAI_API_KEY).toBeUndefined();
		expect(env.OPENAI_API_KEY).toBe("example");
	});

	it("runs two Codex accounts concurrently, binds history and forks, and persists defaults separately", async () => {
		const root = mkdtempSync(join(tmpdir(), "pier-accounts-"));
		writeFileSync(join(root, "config.json"), JSON.stringify({ useProcessIds: true }));
		const t = await startTestHost({
			agents: {
				codex: {
					executable: process.execPath,
					args: [server],
					env: { ...process.env, CODEX_HOME: root, FAKE_CODEX_DIR: root },
				},
				claudeCode: { executable: process.execPath, configDir: join(root, "claude") },
			},
		});
		try {
			const client = await t.connect();
			const { workspace } = await client.request("workspace.add", { path: t.workspaceDir });
			const workspaceId = workspace.id;
			const runtime = "codex";
			const add = async (name: string, proxy: string) => {
				const result = await client.request("runtime.updateAccount", {
					runtime,
					change: { action: "create", name, proxy },
				});
				const account = result.accounts.find((a) => a.name === name);
				if (!account?.directory) throw new Error("Missing account");
				return account;
			};
			await client.request("runtime.setAccountProxy", { runtime, proxy: "http://localhost:8100" });
			const a = await add("work", proxy1);
			const b = await add("personal", proxy2);
			expect(a.directory).not.toBe(b.directory);
			await expect(add("work", proxy2)).rejects.toMatchObject({ code: "CONFLICT" });
			await client.request("runtime.updateAccount", { runtime, change: { action: "default", id: b.id } });
			const config = new ConfigStore(join(t.root, "pier", "config.json"));
			expect(config.nativeAccounts(runtime).find((item) => item.isDefault)?.id).toBe(b.id);
			expect(config.nativeAccounts("claude-code")).toHaveLength(1);
			expect(config.accountProxy(runtime)).toBe("http://localhost:8100");
			await expect(
				client.request("session.create", { runtime: "claude-code", workspaceId, accountId: a.id }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			const [{ session: work }, { session: personal }] = await Promise.all([
				client.request("session.create", { workspaceId, runtime, accountId: a.id }),
				client.request("session.create", { workspaceId, runtime }),
			]);
			expect(work).toMatchObject({ accountId: a.id, accountName: "work" });
			expect(personal.accountId).toBe(b.id);
			for (const account of [a, b]) {
				const agent = t.host.pool.accountRuntime(runtime, account.id) as CodexRuntime;
				const processForAccount = agent.server(account.proxy);
				expect(await processForAccount.request("fake/accountHome", {})).toBe(account.directory);
				expect(await processForAccount.request("fake/network", {})).toMatchObject({ proxy: account.proxy });
				expect(await processForAccount.request("fake/threadStarts", {})).toMatchObject([
					{ threadId: account === a ? work.id : personal.id },
				]);
			}
			const remove = () => client.request("runtime.updateAccount", { runtime, change: { action: "remove", id: b.id } });
			await expect(remove()).rejects.toMatchObject({ code: "CONFLICT" });
			const rec = new Recorder();
			await client.subscribe(work.id, rec.handler, { workspaceId });
			await client.request("session.prompt", { sessionId: work.id, text: "hello" });
			await rec.waitForType("agent_settled");
			const { points } = await client.request("session.forkPoints", { sessionId: work.id });
			const fork = await client.request("session.fork", {
				sessionId: work.id,
				entryId: points[0]?.entryId ?? "",
				position: "at",
			});
			expect(fork.session.accountId).toBe(a.id);
			await client.request("session.close", { sessionId: work.id });
			const listed = await client.request("session.list", { workspaceId });
			expect(listed.sessions.find((s) => s.id === work.id)?.accountId).toBe(a.id);
			const ref = { workspaceId, sessionId: work.id };
			expect((await client.request("session.archive", { ...ref, archived: true })).session).toMatchObject({
				accountId: a.id,
				archived: true,
			});
			expect((await client.request("session.archive", { ...ref, archived: false })).session.archived).toBeUndefined();
			const reopened = await client.request("session.open", { workspaceId, sessionId: work.id });
			expect(reopened.session.accountId).toBe(a.id);
			await client.request("session.close", { sessionId: personal.id });
			const remaining = await remove();
			expect(remaining.accounts.find((item) => item.isDefault)?.id).toBe("host");
			expect(existsSync(b.directory ?? "")).toBe(true);
			await expect(client.request("session.create", { runtime, workspaceId, accountId: b.id })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			await client.request("runtime.updateAccount", {
				runtime,
				change: { action: "edit", id: a.id, name: "renamed", proxy: null },
			});
			expect((await client.request("session.snapshot", { sessionId: work.id })).session.accountName).toBe("renamed");
			const updated = new ConfigStore(join(t.root, "pier", "config.json")).nativeAccounts(runtime);
			expect(updated.find((item) => item.id === a.id)?.proxy).toBeUndefined();
			expect(updated.some((item) => item.id === b.id)).toBe(false);
		} finally {
			await t.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"passes Claude directories and proxies to the CLI and SDK and reports only the status",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "pier-accounts-"));
			const executable = join(root, "claude");
			writeFileSync(
				executable,
				`#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.0'; exit 0; fi
echo '{"loggedIn":true,"authMethod":"claude.ai","email":"ignored@example.test"}'
`,
				{ mode: 0o700 },
			);
			const fake = new FakeClaude(root);
			const t = await startTestHost({
				agents: { claudeCode: { executable, configDir: root, sdk: fake.sdk, catalog: { models: [], commands: [] } } },
			});
			try {
				const client = await t.connect();
				const { workspace } = await client.request("workspace.add", { path: t.workspaceDir });
				const runtime = "claude-code";
				for (const proxy of [proxy1, proxy2]) {
					const result = await client.request("runtime.updateAccount", {
						runtime,
						change: { action: "create", name: proxy, proxy },
					});
					const account = result.accounts.at(-1);
					if (!account?.directory) throw new Error("Missing profile");
					expect(await client.request("runtime.accountStatus", { runtime, id: account.id })).toEqual({
						status: "official",
					});
					const { session } = await client.request("session.create", {
						workspaceId: workspace.id,
						runtime,
						accountId: account.id,
					});
					await client.request("session.prompt", { sessionId: session.id, text: "hello" });
					await expect.poll(() => fake.options.at(-1)?.sessionId).toBe(session.id);
					expect(fake.options.at(-1)?.env).toMatchObject({ CLAUDE_CONFIG_DIR: account.directory, HTTPS_PROXY: proxy });
				}
			} finally {
				await t.close();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("reads real Claude SDK transcripts concurrently from separate profile directories", async () => {
		// Match the SDK's fs.promises.realpath before deriving the project key. On Windows
		// tmpdir() can contain an 8.3 alias that plain realpathSync leaves unexpanded.
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pier-sdk-")));
		const previous = process.env.CLAUDE_CONFIG_DIR;
		try {
			const read = async (key: string) => {
				const configDir = join(root, key);
				const runtime = new ClaudeCodeRuntime({ configDir, officialAccount: true });
				const dir = join(configDir, "projects", claudeProjectDirName(root));
				mkdirSync(dir, { recursive: true });
				const id = randomUUID();
				const entries = claudeTranscript(
					{
						cwd: root,
						source: { runtime: "pi", agent: "pi", sessionId: "source" },
						turns: [{ prompt: key, images: [], timestamp: Date.now(), replies: [], messages: [] }],
						totalTurns: 1,
						omittedTurns: 0,
						summarizedTurns: 0,
					},
					{ sessionId: id },
				);
				writeFileSync(join(dir, `${id}.jsonl`), `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
				const sdk = await runtime.sdk();
				const sessions = await sdk.listSessions({ dir: root, includeWorktrees: false });
				expect(sessions.map((s) => s.sessionId)).toEqual([id]);
				const messages = await sdk.getSessionMessages(id, { dir: root });
				expect(messages[0]?.message).toMatchObject({ content: key });
			};
			await Promise.all([read("one"), read("two")]);
			expect(process.env.CLAUDE_CONFIG_DIR).toBe(previous);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
