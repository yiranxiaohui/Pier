import type { NativeQuotaSnapshot } from "./domain.ts";
import type { MethodParams } from "./methods.ts";

export type QuotaDisplayMode = NonNullable<MethodParams<"runtime.accountQuota">["mode"]>;
const TTL_MS = 15 * 60_000;

/** A new quota period needs a fresh reading even if the normal TTL hasn't elapsed. */
export function nativeQuotaDueAt(quota: NativeQuotaSnapshot): number {
	return Math.min(
		quota.retryAt ?? (quota.updatedAt ?? 0) + TTL_MS,
		...quota.windows.map((w) => w.resetsAt ?? Infinity),
	);
}

/** Apply the same display policy in the window and on the Host. Live routing never uses it. */
export function reuseNativeQuota(
	quota: NativeQuotaSnapshot,
	mode: QuotaDisplayMode,
	lastRefresh: number | undefined,
	now: number,
): boolean {
	if (now >= nativeQuotaDueAt(quota)) return false;
	if (mode === "display" || (quota.retryAt && mode !== "refresh")) return true;
	return lastRefresh !== undefined && now - lastRefresh < 5000;
}

/** Discard reset periods and back off for 1, 2, 4, 8, then 15 minutes. */
export function failedNativeQuota(previous: NativeQuotaSnapshot | undefined, failures: number): NativeQuotaSnapshot {
	const now = Date.now();
	return {
		windows: previous?.windows.filter((w) => w.resetsAt === undefined || w.resetsAt > now) ?? [],
		updatedAt: previous?.updatedAt,
		retryAt: now + Math.min(TTL_MS, 60_000 * 2 ** failures),
	};
}
