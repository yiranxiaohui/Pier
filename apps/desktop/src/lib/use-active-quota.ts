import type { NativeAgentRuntime, QuotaDisplayMode } from "@pier/protocol";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { quotaDisplay, scheduleQuotaRead } from "./quota-display.ts";
import { useStore } from "./store.tsx";

const empty = () => undefined;
const noSubscription = () => empty;

/** Used by visible account rows and conversation headers. A warm display needs no RPC on mount. */
export function useActiveQuota(node: string, runtime: NativeAgentRuntime, id: string, running: boolean) {
	const store = useStore();
	const client = store.nodeClient(node);
	const display = client && quotaDisplay(client, runtime, id);
	const quota = useSyncExternalStore(display?.subscribe ?? noSubscription, display?.get ?? empty, empty);
	const [manual, setManual] = useState(false);
	const [loading, setLoading] = useState(false);
	const refresh = useCallback(() => setManual(true), []);
	const read = useCallback(
		(mode: QuotaDisplayMode, signal: AbortSignal) =>
			store.nativeAccountQuota(runtime, id, signal, node, mode).catch(() => undefined),
		[store, node, runtime, id],
	);

	useEffect(() => {
		if (!manual) return;
		const controller = new AbortController();
		void read("refresh", controller.signal).finally(() => {
			if (!controller.signal.aborted) setManual(false);
		});
		return () => controller.abort();
	}, [manual, read]);

	// A notification during the turn (or just after its completion) replaces the fallback probe.
	const turn = useRef<{ start: typeof quota } | undefined>(undefined);
	useEffect(() => {
		if (!display) return;
		if (running) {
			turn.current = { start: display.get() };
			return;
		}
		if (!turn.current) return;
		const { start } = turn.current;
		turn.current = undefined;
		return scheduleQuotaRead(display, start, "afterTurn", read);
	}, [display, running, read]);

	useEffect(() => {
		if (!display) return;
		setLoading(false);
		return scheduleQuotaRead(display, quota, "display", async (mode, signal) => {
			// A different window may already have populated the Host cache.
			const timer = window.setTimeout(() => {
				if (!signal.aborted) setLoading(true);
			}, 300);
			await read(mode, signal);
			window.clearTimeout(timer);
			if (!signal.aborted) setLoading(false);
		});
	}, [display, quota, read]);

	const windows = quota?.windows.filter((w) => w.resetsAt === undefined || w.resetsAt > Date.now()) ?? [];
	return {
		windows,
		updatedAt: quota?.updatedAt,
		busy: manual || (loading && !windows.length),
		pending: !quota,
		failed: !!quota?.retryAt,
		refresh,
	};
}
