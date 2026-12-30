import type { NativeQuotaWindow } from "@pier/protocol";
import { useSyncExternalStore } from "react";

/** A suspension affects the desktop's automatic routing only, never the vendor login. */
export interface AccountPause {
	checkAt: number;
	/** Avoid clearing a weekly suspension on a partial five-hour reading. */
	periods?: number[];
	/** A due recheck failed. Don't choose a paid API on the strength of an unknown quota. */
	unconfirmed?: boolean;
}

const retryMs = 15 * 60_000;
const listeners = new Set<() => void>();
let version = 0;

export function routingChanged() {
	version++;
	for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
	listeners.add(notify);
	return () => listeners.delete(notify);
}

/** Storage writes in this same window do not generate a browser storage event. */
export function useRoutingVersion() {
	return useSyncExternalStore(
		subscribe,
		() => version,
		() => 0,
	);
}

function storageKey(key: string, id: string) {
	return `${key}.pause.${id}`;
}

export function accountPause(key: string, id: string): AccountPause | undefined {
	try {
		const value = JSON.parse(localStorage.getItem(storageKey(key, id)) ?? "null");
		if (Number.isSafeInteger(value?.checkAt) && value.checkAt > 0) return value;
	} catch {
		// An unreadable entry is never evidence of exhaustion.
	}
	return undefined;
}

export function setPause(key: string, id: string, pause?: AccountPause) {
	if (id === "host") return;
	const previous = accountPause(key, id);
	if (JSON.stringify(previous) === JSON.stringify(pause)) return;
	if (pause) localStorage.setItem(storageKey(key, id), JSON.stringify(pause));
	else localStorage.removeItem(storageKey(key, id));
	routingChanged();
}

/** The last exhausted window must reset before a subscription is usable again. */
export function updateAvailability(key: string, id: string, windows: NativeQuotaWindow[], exhausted = false) {
	const now = Date.now();
	const active = windows.filter((w) => w.resetsAt === undefined || w.resetsAt > now);
	const empty = active.filter((w) => w.remainingPercent === 0);
	const previous = accountPause(key, id);
	const missing =
		previous && previous.checkAt > now && Array.isArray(previous.periods)
			? previous.periods.filter((period) => !active.some((w) => w.windowMinutes === period))
			: [];
	if (empty.length || exhausted) {
		const checkAt = empty.length ? Math.max(...empty.map((w) => w.resetsAt ?? now + retryMs)) : now + retryMs;
		const periods = [...missing, ...empty.flatMap((w) => (w.windowMinutes ? [w.windowMinutes] : []))];
		setPause(key, id, {
			checkAt: missing.length && previous ? Math.max(previous.checkAt, checkAt) : checkAt,
			...(periods.length ? { periods } : {}),
		});
	} else if (!missing.length && active.length && active.every((w) => w.remainingPercent > 0)) {
		setPause(key, id);
	} else if (previous && previous.checkAt <= now) {
		setPause(key, id, { checkAt: now + retryMs, unconfirmed: true });
	}
}
