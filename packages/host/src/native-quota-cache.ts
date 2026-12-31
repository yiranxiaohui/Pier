import {
	failedNativeQuota,
	type MethodResult,
	type NativeAgentRuntime,
	type NativeQuotaSnapshot,
	type NativeQuotaWindow,
	type ParsedMethodParams,
	reuseNativeQuota,
} from "@pier/protocol";

interface Entry {
	snapshot?: NativeQuotaSnapshot;
	pending?: Promise<NativeQuotaWindow[] | undefined>;
	lastRefresh?: number;
	failures: number;
}

type Query = ParsedMethodParams<"runtime.accountQuota">;
type Probe = () => Promise<NativeQuotaWindow[]>;

/** One instance per Host. The CLI is never started by a timer on the Host. */
export class NativeQuotaCache {
	private readonly entries: Record<NativeAgentRuntime, Map<string, Entry>> = {
		codex: new Map(),
		"claude-code": new Map(),
	};

	constructor(
		private readonly changed: (runtime: NativeAgentRuntime, id: string, quota?: NativeQuotaSnapshot) => void,
	) {}

	private entry(runtime: NativeAgentRuntime, id: string): Entry {
		let entry = this.entries[runtime].get(id);
		if (!entry) {
			entry = { failures: 0 };
			this.entries[runtime].set(id, entry);
		}
		return entry;
	}

	invalidate(runtime: NativeAgentRuntime, id?: string) {
		const entries = this.entries[runtime];
		for (const key of id ? [id] : entries.keys()) {
			if (entries.delete(key)) this.changed(runtime, key);
		}
	}

	update(runtime: NativeAgentRuntime, id: string, windows: NativeQuotaWindow[]) {
		const entry = this.entry(runtime, id);
		entry.failures = 0;
		entry.snapshot = { windows, updatedAt: Date.now() };
		this.changed(runtime, id, entry.snapshot);
		return entry.snapshot;
	}

	async read({ runtime, id, mode }: Query, probe: Probe): Promise<MethodResult<"runtime.accountQuota">> {
		const entry = this.entry(runtime, id);
		const now = Date.now();
		const last = entry.snapshot;
		if (mode && last && reuseNativeQuota(last, mode, entry.lastRefresh, now)) return { ...last, cached: true };
		if (mode === "refresh" || mode === "afterTurn") entry.lastRefresh = now;
		entry.pending ??= this.probe(runtime, id, entry, probe).finally(() => {
			entry.pending = undefined;
		});
		const windows = await entry.pending;
		if (this.entries[runtime].get(id) !== entry || !entry.snapshot) throw new Error("Account changed");
		if (mode) {
			if (entry.snapshot.retryAt || windows === entry.snapshot.windows) return entry.snapshot;
			return { ...entry.snapshot, cached: true };
		}
		// Legacy clients and automatic routing require a live answer, including on failure.
		if (!windows) throw new Error("Quota unavailable");
		return { windows };
	}

	private async probe(runtime: NativeAgentRuntime, id: string, entry: Entry, probe: Probe) {
		const before = entry.snapshot;
		const windows = await probe().catch(() => undefined);
		// A running Codex may have supplied newer limits while the standalone CLI was starting.
		if (this.entries[runtime].get(id) === entry && entry.snapshot === before) {
			if (windows) this.update(runtime, id, windows);
			else {
				entry.snapshot = failedNativeQuota(before, entry.failures++);
				this.changed(runtime, id, entry.snapshot);
			}
		}
		return windows;
	}
}
