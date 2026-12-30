import type { NativeAgentRuntime, NativeQuotaWindow } from "@pier/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "./store.tsx";

const POLL_MS = 5 * 60_000;
const STALE_MS = 60_000;

/** Used by a header keyed by computer, agent and account. No polling in a hidden window. */
export function useActiveQuota(node: string, runtime: NativeAgentRuntime, id: string, running: boolean) {
	const store = useStore();
	const [windows, setWindows] = useState<NativeQuotaWindow[]>([]);
	const [busy, setBusy] = useState(true);
	const [failed, setFailed] = useState(false);
	const [revision, setRevision] = useState(0);
	const refresh = useCallback(() => setRevision((n) => n + 1), []);
	const wasRunning = useRef(running);

	useEffect(() => {
		if (wasRunning.current && !running) refresh();
		wasRunning.current = running;
	}, [running, refresh]);

	// Each request starts a CLI. Wait out quick session switches and share in-flight reads with routing.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a manual refresh or completed turn restarts the timer.
	useEffect(() => {
		const controller = new AbortController();
		let due = 0;
		let timer: number;
		const read = async () => {
			if (document.hidden) return;
			due = Infinity;
			window.clearTimeout(timer);
			setBusy(true);
			const result = await store.nativeAccountQuota(runtime, id, controller.signal, node).catch(() => undefined);
			if (controller.signal.aborted) return;
			const now = Date.now();
			const active = result?.filter((w) => w.resetsAt === undefined || w.resetsAt > now) ?? [];
			setFailed(!result);
			setWindows(active);
			setBusy(false);
			const reset = Math.min(...active.map((w) => w.resetsAt ?? Infinity));
			due = Math.min(now + STALE_MS, reset);
			timer = window.setTimeout(read, Math.min(POLL_MS, reset - now));
		};
		const back = () => {
			if (Date.now() >= due) void read();
		};
		timer = window.setTimeout(read, 350);
		document.addEventListener("visibilitychange", back);
		window.addEventListener("focus", back);
		return () => {
			controller.abort();
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", back);
			window.removeEventListener("focus", back);
		};
	}, [store, node, runtime, id, revision]);

	return { windows, busy, failed, refresh };
}
