import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MethodParamsSchemas } from "@pier/protocol";
import { describe, expect, it, vi } from "vitest";
import type { CodexRuntime } from "../src/codex/codex-runtime.ts";
import { claudeQuota, codexQuota, quotaTimeout } from "../src/native-quota.ts";
import { FakeClaude } from "./fake-claude.ts";
import { Recorder, startTestHost } from "./helpers.ts";

const server = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const reset = Math.floor(Date.now() / 1000) + 3600;
const proxy = "http://127.0.0.1:7890";

describe("official subscription quota", () => {
	it("only takes a runtime and a registered profile ID", () => {
		const schema = MethodParamsSchemas["runtime.accountQuota"];
		expect(schema.safeParse({ runtime: "codex", id: "host" }).success).toBe(true);
		expect(schema.safeParse({ runtime: "codex", id: "host", mode: "display" }).success).toBe(true);
		for (const params of [
			{ runtime: "codex", id: "host", mode: "invalid" },
			{ runtime: "codex", id: "../profile" },
			{ runtime: "pi", id: "host" },
			{ runtime: "claude-code", id: randomUUID(), proxy },
		])
			expect(schema.safeParse(params).success).toBe(false);
	});

	it("prefers the Codex bucket, preserves actual periods and ignores model-specific limits", () => {
		const other = { limitId: "other", primary: { usedPercent: 100 } };
		expect(
			codexQuota({
				rateLimits: other,
				rateLimitsByLimitId: {
					other,
					codex: {
						primary: { usedPercent: 0, windowDurationMins: 15, resetsAt: reset },
						secondary: { usedPercent: 99.75, windowDurationMins: 10080 },
					},
				},
			}),
		).toEqual([
			{ remainingPercent: 100, windowMinutes: 15, resetsAt: reset * 1000 },
			{ remainingPercent: 0.25, windowMinutes: 10080 },
		]);
		expect(codexQuota({ rateLimits: other })).toEqual([]);
		expect(
			codexQuota({ rateLimits: { primary: null, secondary: { usedPercent: 100, windowDurationMins: 10080 } } }),
		).toEqual([{ remainingPercent: 0, windowMinutes: 10080 }]);
	});

	it("does not turn absent, malformed, model-only or expired usage into an empty subscription", () => {
		expect(
			codexQuota({ rateLimits: { primary: { usedPercent: -1 }, secondary: { usedPercent: Number.NaN } } }),
		).toEqual([]);
		expect(
			claudeQuota({
				rate_limits_available: true,
				rate_limits: {
					five_hour: { utilization: null, resets_at: null },
					seven_day: { utilization: 100, resets_at: "2001-01-01T00:00:00Z" },
					seven_day_opus: { utilization: 100, resets_at: null },
				},
			}),
		).toEqual([]);
		expect(claudeQuota({ rate_limits_available: false, rate_limits: null })).toEqual([]);
	});

	it("bounds a stalled CLI probe", async () => {
		vi.useFakeTimers();
		try {
			const read = quotaTimeout(new Promise<never>(() => {}));
			const result = expect(read).rejects.toThrow("timed out");
			await vi.advanceTimersByTimeAsync(10_000);
			await result;
		} finally {
			vi.useRealTimers();
		}
	});

	it("uses the selected Codex home and proxy, rejects removed accounts and hides raw errors", async () => {
		const root = mkdtempSync(join(tmpdir(), "pier-quota-"));
		const runtime = "codex";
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
			const { accounts } = await client.request("runtime.updateAccount", {
				runtime,
				change: { action: "create", name: "work", proxy },
			});
			const account = accounts.at(-1);
			if (!account?.directory) throw new Error("missing profile");
			const file = join(root, "config.json");
			const params = { runtime, id: account.id } as const;
			writeFileSync(
				file,
				JSON.stringify({
					quotas: {
						[account.directory]: {
							proxy,
							limits: {
								primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: reset },
							},
						},
					},
				}),
			);
			expect(await client.request("runtime.accountQuota", params)).toEqual({
				windows: [{ remainingPercent: 82, windowMinutes: 300, resetsAt: reset * 1000 }],
			});
			await expect(client.request("runtime.accountQuota", { runtime, id: "host" })).rejects.toMatchObject({
				code: "INTERNAL",
				message: expect.not.stringContaining("private"),
			});
			writeFileSync(file, JSON.stringify({ accountType: "apiKey" }));
			expect(await client.request("runtime.accountQuota", params)).toEqual({ windows: [] });
			await client.request("runtime.updateAccount", { runtime, change: { action: "remove", id: account.id } });
			await expect(client.request("runtime.accountQuota", params)).rejects.toMatchObject({ code: "NOT_FOUND" });
		} finally {
			await t.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("broadcasts sanitized Codex updates to other windows and forgets them when the login changes", async () => {
		const root = mkdtempSync(join(tmpdir(), "pier-quota-events-"));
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
			const second = await t.connect();
			const { accounts } = await client.request("runtime.updateAccount", {
				runtime: "codex",
				change: { action: "create", name: "work", proxy },
			});
			const account = accounts.find((a) => a.name === "work");
			if (!account) throw new Error("missing profile");
			const agent = t.host.pool.accountRuntime("codex", account.id) as CodexRuntime;
			const app = agent.server(proxy);
			const probe = vi.spyOn(agent, "accountQuota").mockResolvedValue([{ remainingPercent: 33 }]);
			const events = new Recorder();
			second.onEvent(events.handler);
			const params = { runtime: "codex", id: account.id, mode: "display" } as const;
			const windows = [{ remainingPercent: 84, windowMinutes: 300 }];
			await app.request("fake/limits", {
				limits: { limitId: "codex", primary: { usedPercent: 16, windowDurationMins: 300 } },
			});
			const event = await events.waitForType("runtime.accountQuotaUpdated");
			expect(event.event).toEqual({
				type: "runtime.accountQuotaUpdated",
				runtime: "codex",
				id: account.id,
				quota: { windows, updatedAt: expect.any(Number) },
			});
			await app.request("fake/limits", { limits: { limitId: "other", primary: { usedPercent: 100 } } });
			expect(await second.request("runtime.accountQuota", params)).toMatchObject({ windows, cached: true });
			expect(probe).not.toHaveBeenCalled();
			const mark = events.mark();
			await app.request("fake/limits", {});
			expect((await events.waitForType("runtime.accountQuotaUpdated", mark)).event.quota).toBeUndefined();
			const results = await Promise.all([
				client.request("runtime.accountQuota", params),
				second.request("runtime.accountQuota", params),
			]);
			expect(results.map((q) => q.windows)).toEqual([[{ remainingPercent: 33 }], [{ remainingPercent: 33 }]]);
			expect(probe).toHaveBeenCalledTimes(1);
		} finally {
			await t.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("only asks Claude for plan usage, without prompts, transcript scans or persistent sessions", async () => {
		const root = mkdtempSync(join(tmpdir(), "pier-claude-quota-"));
		const fake = new FakeClaude(root);
		const read = vi.fn(async (_options: { skipBehaviors?: boolean }) => ({
			rate_limits_available: true,
			rate_limits: {
				five_hour: { utilization: 25, resets_at: new Date(reset * 1000).toISOString() },
				seven_day: { utilization: 100, resets_at: null },
			},
			session: { private: "never returned" },
		}));
		fake.readUsage = read;
		const runtime = "claude-code";
		const t = await startTestHost({
			agents: { claudeCode: { executable: process.execPath, sdk: fake.sdk, configDir: root } },
		});
		try {
			const client = await t.connect();
			const { accounts } = await client.request("runtime.updateAccount", {
				runtime,
				change: { action: "create", name: "work", proxy },
			});
			const account = accounts.at(-1);
			if (!account?.directory) throw new Error("missing profile");
			expect(await client.request("runtime.accountQuota", { runtime, id: account.id })).toEqual({
				windows: [
					{ remainingPercent: 75, windowMinutes: 300, resetsAt: reset * 1000 },
					{ remainingPercent: 0, windowMinutes: 10080 },
				],
			});
			expect(read).toHaveBeenCalledWith({ skipBehaviors: true });
			expect(fake.options.at(-1)).toMatchObject({
				persistSession: false,
				tools: [],
				settingSources: [],
				strictMcpConfig: true,
				env: { CLAUDE_CONFIG_DIR: account.directory, HTTPS_PROXY: proxy },
				settings: { disableAllHooks: true, env: { HTTPS_PROXY: proxy } },
			});
			expect(fake.calls).toEqual([]);
			expect(fake.oneShots).toEqual([]);
			expect(fake.closes).toBe(1);
		} finally {
			await t.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
