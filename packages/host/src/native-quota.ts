import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import type { NativeQuotaWindow } from "@pier/protocol";

interface CodexWindow {
	usedPercent?: number;
	windowDurationMins?: number | null;
	resetsAt?: number | null;
}

interface CodexLimits {
	limitId?: string | null;
	primary?: CodexWindow | null;
	secondary?: CodexWindow | null;
}

export interface CodexRateLimits {
	rateLimits?: CodexLimits | null;
	rateLimitsByLimitId?: Record<string, CodexLimits> | null;
}

function windowOf(used: unknown, minutes?: number | null, reset?: number): NativeQuotaWindow[] {
	if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return [];
	const window: NativeQuotaWindow = { remainingPercent: 100 - used };
	if (minutes && Number.isSafeInteger(minutes) && minutes > 0) window.windowMinutes = minutes;
	if (reset !== undefined) {
		if (!Number.isFinite(new Date(reset).getTime()) || reset <= Date.now()) return [];
		window.resetsAt = reset;
	}
	return [window];
}

/** Other Codex buckets can be model-specific. Do not treat them as account-wide limits. */
export function codexQuota(result: CodexRateLimits): NativeQuotaWindow[] {
	const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
	if (!limits || (limits.limitId && limits.limitId !== "codex")) return [];
	return [limits.primary, limits.secondary].flatMap((item) =>
		windowOf(
			item?.usedPercent,
			item?.windowDurationMins,
			typeof item?.resetsAt === "number" ? item.resetsAt * 1000 : undefined,
		),
	);
}

export function claudeQuota(
	result: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">,
): NativeQuotaWindow[] {
	if (!result.rate_limits_available || !result.rate_limits) return [];
	const { five_hour, seven_day } = result.rate_limits;
	return [
		...windowOf(five_hour?.utilization, 300, five_hour?.resets_at ? Date.parse(five_hour.resets_at) : undefined),
		...windowOf(seven_day?.utilization, 10080, seven_day?.resets_at ? Date.parse(seven_day.resets_at) : undefined),
	];
}

/** Bound the entire probe including CLI initialization. The caller closes its private process in finally. */
export async function quotaTimeout(read: Promise<NativeQuotaWindow[]>) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			read,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("Quota request timed out")), 10_000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
