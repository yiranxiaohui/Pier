import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NativeQuotaCache } from "../src/native-quota-cache.ts";

const account = { runtime: "codex", id: "host" } as const;
const display = { ...account, mode: "display" } as const;
const refresh = { ...account, mode: "refresh" } as const;
const windows = [{ remainingPercent: 75, windowMinutes: 300 }];

describe("Host subscription quota cache", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("shares a cold read, serves twenty warm views and expires at fifteen minutes", async () => {
		const changed = vi.fn();
		const cache = new NativeQuotaCache(changed);
		const read = vi.fn(async () => windows);
		const at = Date.now();
		const replies = await Promise.all(Array.from({ length: 20 }, () => cache.read(display, read)));
		expect(replies.every((r) => r.updatedAt === at)).toBe(true);
		vi.setSystemTime(at + 899_999);
		for (let i = 0; i < 20; i++)
			expect(await cache.read(display, read)).toEqual({ windows, updatedAt: at, cached: true });
		expect(read).toHaveBeenCalledTimes(1);
		expect(changed).toHaveBeenCalledTimes(1);
		vi.setSystemTime(at + 900_000);
		await cache.read(display, read);
		expect(read).toHaveBeenCalledTimes(2);
	});

	it("isolates hosts, runtimes and profiles, and always reads live for routing", async () => {
		const cache = new NativeQuotaCache(vi.fn());
		const other = new NativeQuotaCache(vi.fn());
		const read = vi.fn(async () => windows);
		await cache.read(display, read);
		await cache.read({ ...display, runtime: "claude-code" }, read);
		await cache.read({ ...display, id: "work" }, read);
		await other.read(display, read);
		expect(read).toHaveBeenCalledTimes(4);
		expect(await cache.read(account, read)).toEqual({ windows });
		expect(read).toHaveBeenCalledTimes(5);
	});

	it("bypasses a fresh display for manual and turn refreshes but suppresses rapid repeats", async () => {
		const cache = new NativeQuotaCache(vi.fn());
		const read = vi.fn(async () => windows);
		await cache.read(display, read);
		await cache.read(refresh, read);
		await cache.read(refresh, read);
		expect(read).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(5000);
		await cache.read({ ...account, mode: "afterTurn" }, read);
		expect(read).toHaveBeenCalledTimes(3);
	});

	it("rechecks on reset, keeps other periods, backs off and never supplies stale data to routing", async () => {
		const cache = new NativeQuotaCache(vi.fn());
		const at = Date.now();
		const weekly = { remainingPercent: 50, windowMinutes: 10080 };
		cache.update("codex", "host", [{ remainingPercent: 0, resetsAt: at + 1000 }, weekly]);
		const offline = vi.fn(async () => {
			throw new Error("private details");
		});
		vi.advanceTimersByTime(1000);
		for (const delay of [1, 2, 4, 8, 15, 15]) {
			const retryAt = Date.now() + delay * 60_000;
			const failed = await cache.read(display, offline);
			expect(failed).toEqual({ windows: [weekly], updatedAt: at, retryAt });
			expect(await cache.read({ ...account, mode: "afterTurn" }, offline)).toEqual({ ...failed, cached: true });
			vi.setSystemTime(retryAt);
		}
		expect(offline).toHaveBeenCalledTimes(6);
		await expect(cache.read(account, offline)).rejects.toThrow("Quota unavailable");
		await cache.read(refresh, async () => windows);
		expect(await cache.read(display, offline)).toEqual({ windows, updatedAt: Date.now(), cached: true });
	});

	it("keeps a newer notification, and ignores completions from a previous login", async () => {
		const changed = vi.fn();
		const cache = new NativeQuotaCache(changed);
		const read = vi.fn(async () => windows);
		const pending = cache.read(display, read);
		const newer = [{ remainingPercent: 40 }];
		cache.update("codex", "host", newer);
		expect((await pending).windows).toEqual(newer);
		expect(changed).toHaveBeenCalledTimes(1);
		const previous = cache.read(refresh, read);
		cache.invalidate("codex", "host");
		await expect(previous).rejects.toThrow("Account changed");
		expect(changed).toHaveBeenLastCalledWith("codex", "host");
		expect((await cache.read(display, read)).windows).toEqual(windows);
		expect(read).toHaveBeenCalledTimes(3);
	});
});
