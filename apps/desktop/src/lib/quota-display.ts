import type { PierClient } from "@pier/client";
import {
	failedNativeQuota,
	type NativeAgentRuntime,
	type NativeQuotaSnapshot,
	nativeQuotaDueAt,
	type QuotaDisplayMode,
	reuseNativeQuota,
} from "@pier/protocol";

/** Keep a synchronous copy across view changes, including when connected to a pre-1.103 Host. */
export class QuotaDisplay {
	private readonly listeners = new Set<() => void>();
	private value?: NativeQuotaSnapshot;
	private revision = 0;
	private failures = 0;
	private lastRefresh = -Infinity;

	get = () => this.value;
	subscribe = (notify: () => void) => {
		this.listeners.add(notify);
		return () => this.listeners.delete(notify);
	};

	publish(quota?: NativeQuotaSnapshot) {
		this.revision++;
		// A peer's clock can lag behind ours. Don't immediately poll again if even the
		// snapshot we just received has expired on this computer.
		if (quota && nativeQuotaDueAt(quota) <= Date.now()) quota = failedNativeQuota(quota, this.failures++);
		this.value = quota;
		if (!quota?.retryAt) this.failures = 0;
		if (!quota) this.lastRefresh = -Infinity;
		for (const notify of this.listeners) notify();
	}

	async read(mode: QuotaDisplayMode, request: () => Promise<NativeQuotaSnapshot>) {
		const before = this.value;
		const now = Date.now();
		if (before && reuseNativeQuota(before, mode, this.lastRefresh, now)) return before.windows;
		if (mode !== "display") this.lastRefresh = now;
		const revision = this.revision;
		try {
			const result = await request();
			// A broadcast or a login change may precede the response to our own request.
			if (this.revision === revision) {
				this.publish(result.updatedAt !== undefined || result.retryAt ? result : { ...result, updatedAt: Date.now() });
			}
			return this.value?.windows ?? [];
		} catch (error) {
			if (this.revision === revision) {
				this.publish(failedNativeQuota(before, this.failures++));
			}
			throw error;
		}
	}
}

// A client belongs to exactly one computer. Never persist quota or attach it to chat history.
const displays = new WeakMap<PierClient, Map<string, QuotaDisplay>>();

export function quotaDisplay(client: PierClient, runtime: NativeAgentRuntime, id: string) {
	let slots = displays.get(client);
	if (!slots) {
		slots = new Map();
		displays.set(client, slots);
	}
	const key = `${runtime}.${id}`;
	let display = slots.get(key);
	if (!display) {
		display = new QuotaDisplay();
		slots.set(key, display);
	}
	return display;
}

export function clearQuotaDisplays(client: PierClient, runtime?: NativeAgentRuntime) {
	for (const [key, display] of displays.get(client) ?? []) {
		if (!runtime || key.startsWith(`${runtime}.`)) display.publish();
	}
}

/** Wait out quick switches. A newer snapshot cancels this read, including the post-turn fallback. */
export function scheduleQuotaRead(
	display: QuotaDisplay,
	expected: NativeQuotaSnapshot | undefined,
	mode: "display" | "afterTurn",
	read: (mode: QuotaDisplayMode, signal: AbortSignal) => void,
) {
	const controller = new AbortController();
	const due = Math.max(Date.now() + 350, mode === "display" && expected ? nativeQuotaDueAt(expected) : 0);
	let timer: number;
	function detach() {
		window.clearTimeout(timer);
		document.removeEventListener("visibilitychange", check);
		window.removeEventListener("focus", check);
	}
	function check() {
		if (document.hidden) return;
		if (display.get() !== expected) return detach();
		if (Date.now() < due) {
			window.clearTimeout(timer);
			timer = window.setTimeout(check, due - Date.now());
			return;
		}
		detach();
		read(mode, controller.signal);
	}
	timer = window.setTimeout(check, due - Date.now());
	document.addEventListener("visibilitychange", check);
	window.addEventListener("focus", check);
	return () => {
		controller.abort();
		detach();
	};
}
