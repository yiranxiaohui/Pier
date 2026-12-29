import { constants, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { stripTrailingImageHints } from "@pier/chat-state";
import {
	type AgentRuntimeId,
	type AgentRuntimeInfo,
	DEFAULT_AGENT_RUNTIME,
	handoffDisplayText,
	PierProtocolError,
	type ProgressSettings,
	type SessionCleanupResult,
	type SessionCleanupScope,
	type SessionContextInfo,
	type SessionSummary,
	type WorkspaceInfo,
} from "@pier/protocol";
import type { ConfigStore } from "./config.ts";
import type { ContextLimitStore } from "./context-limits.ts";
import type { ManagedSession, ManagedSessionOptions } from "./managed-session.ts";
import { type NativeAccounts, nativeRuntime } from "./native-accounts.ts";
import type { ImportConversation } from "./native-handoff/conversation.ts";
import type { ProgressStore } from "./progress-store.ts";
import type { AgentRuntime, SessionPreview, StoredSession } from "./runtimes/types.ts";
import type { SessionArchiveStore } from "./session-archive.ts";
import { SessionLock } from "./session-lock.ts";

export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export interface SessionCleanupOptions {
	action: "archive" | "delete";
	/** Only sessions last modified before this time. */
	modifiedBefore?: Date;
	scope?: SessionCleanupScope;
	dryRun?: boolean;
	/** Called with the number of targets handled so far: first with 0, then after each one. */
	onProgress?: (done: number, total: number) => void;
}

export interface SessionPoolOptions {
	/** Agent runtimes; the first one is the default for new sessions. */
	runtimes: AgentRuntime[];
	accounts?: NativeAccounts;
	config: ConfigStore;
	locksDir: string;
	/** Where deleted session files are moved. */
	trashDir: string;
	/** Archived session ids. */
	archive: SessionArchiveStore;
	/** Context limits of sessions and the defaults of each runtime (1.64). */
	contextLimits?: ContextLimitStore;
	contextWindows?: ContextLimitStore;
	/** Progress updates of sessions (1.78). */
	progress?: ProgressStore;
	uiTimeoutMs?: number;
	idleTimeoutMs?: number;
	eventLogCapacity?: number;
	/** Interval of the idle sweeper. */
	sweepIntervalMs?: number;
	onSessionListChanged?: (session: ManagedSession) => void;
	onSessionClosed?: (session: ManagedSession) => void;
	onSessionActivity?: (session: ManagedSession) => void;
	log?: (message: string) => void;
}

export interface StoredEntry {
	runtime: AgentRuntime;
	stored: StoredSession;
}

type OpenTarget = { sessionId: string } | { path: string };

/**
 * How long `open` trusts the last listing of a workspace's sessions to find a session's file.
 * Listing reads every session of every runtime (hundreds of milliseconds on a busy computer),
 * and clients open sessions they just listed. A session missing from it, or whose file is
 * gone, is looked up again.
 */
const STORED_LIST_TTL_MS = 5 * 60 * 1000;

function findEntry(entries: StoredEntry[], target: OpenTarget): StoredEntry | undefined {
	return "sessionId" in target
		? entries.find((e) => e.stored.id === target.sessionId)
		: entries.find((e) => e.stored.path && resolve(e.stored.path) === resolve(target.path));
}

/** Active session pool keyed by session id, loaded on demand and evicted when idle. */
export class SessionPool {
	private readonly sessions = new Map<string, ManagedSession>();
	private readonly opening = new Map<string, Promise<ManagedSession>>();
	/** Resolved paths of session files being deleted; they cannot be opened meanwhile. */
	private readonly deleting = new Set<string>();
	/** The last listing of each workspace's stored sessions (see {@link STORED_LIST_TTL_MS}). */
	private readonly storedLists = new Map<string, { at: number; entries: StoredEntry[] }>();
	private sweeper: ReturnType<typeof setInterval> | undefined;

	constructor(private readonly options: SessionPoolOptions) {
		if (options.runtimes.length === 0) throw new Error("SessionPool needs at least one runtime");
	}

	get runtimes(): readonly AgentRuntime[] {
		return this.options.runtimes;
	}

	runtime(id: AgentRuntimeId = DEFAULT_AGENT_RUNTIME): AgentRuntime {
		const runtime = this.options.runtimes.find((r) => r.id === id);
		if (!runtime) throw new PierProtocolError("NOT_FOUND", `Unknown agent runtime ${id}`);
		return runtime;
	}

	/** New sessions follow the selected default. Existing sessions supply their exact account, including "host". */
	accountRuntime(id?: AgentRuntimeId, accountId?: string) {
		const base = this.runtime(id);
		if (accountId === "host" && nativeRuntime(base.id)) return base;
		return this.options.accounts?.runtime(base, accountId) ?? base;
	}

	private register(runtime: AgentRuntime, start: () => Promise<ManagedSession>) {
		const run = async () => this.add(await start());
		return this.options.accounts?.whileOpening(runtime, run) ?? run();
	}

	clearStoredLists() {
		this.storedLists.clear();
	}

	async runtimeInfos(): Promise<AgentRuntimeInfo[]> {
		const limits = this.options.contextLimits;
		return Promise.all(
			this.options.runtimes.map(async (r) => {
				const info = await r.info();
				const limit = info.capabilities.contextLimit ? limits?.defaultFor(r.id) : undefined;
				const window = info.capabilities.sessionContextWindow
					? this.options.contextWindows?.defaultFor(r.id)
					: undefined;
				return {
					...info,
					...(nativeRuntime(r.id) && this.options.accounts
						? {
								accounts: this.options.accounts.list(r.id).map(({ id, name, isDefault }) => ({ id, name, isDefault })),
							}
						: {}),
					...(limit === undefined ? {} : { contextLimitDefault: limit }),
					...(window === undefined ? {} : { contextWindowDefault: window }),
				};
			}),
		);
	}

	/** Sessions every runtime stored for the workspace. A failing runtime is skipped (and logged). */
	private async listStored(workspace: WorkspaceInfo): Promise<StoredEntry[]> {
		const lists = await Promise.all(
			this.options.runtimes
				.flatMap((r) => this.options.accounts?.all(r) ?? [r])
				.map(async (runtime) => {
					try {
						return (await runtime.listSessions(workspace)).map((stored) => ({ runtime, stored }));
					} catch (error) {
						if (runtime.id === DEFAULT_AGENT_RUNTIME) throw error;
						this.options.log?.(
							`listing ${runtime.id} sessions failed: ${error instanceof Error ? error.message : String(error)}`,
						);
						return [];
					}
				}),
		);
		const entries = lists.flat();
		this.storedLists.set(workspace.id, { at: Date.now(), entries });
		return entries;
	}

	isArchived(sessionId: string): boolean {
		return this.options.archive.has(sessionId);
	}

	/** Every session the runtimes stored for the workspace, with the runtime of each (`usage.stats`, 1.68). */
	storedSessions(workspace: WorkspaceInfo): Promise<StoredEntry[]> {
		return this.listStored(workspace);
	}

	/** The session `target` from the workspace's recent listing, when it is there and its file still exists. */
	private recentStored(workspace: WorkspaceInfo, target: OpenTarget): StoredEntry | undefined {
		const recent = this.storedLists.get(workspace.id);
		if (!recent || Date.now() - recent.at > STORED_LIST_TTL_MS) return undefined;
		const entry = findEntry(recent.entries, target);
		return entry && (!entry.stored.path || existsSync(entry.stored.path)) ? entry : undefined;
	}

	get size(): number {
		return this.sessions.size;
	}

	all(): ManagedSession[] {
		return [...this.sessions.values()];
	}

	get(sessionId: string): ManagedSession | undefined {
		return this.sessions.get(sessionId);
	}

	require(sessionId: string): ManagedSession {
		const session = this.sessions.get(sessionId);
		if (!session) throw new PierProtocolError("NOT_FOUND", `Session ${sessionId} is not open`);
		return session;
	}

	private workspaceAccessor(workspace: WorkspaceInfo): () => WorkspaceInfo {
		let last = workspace;
		return () => {
			const current = this.options.config.getWorkspace(workspace.id);
			if (current) last = current;
			return last;
		};
	}

	/** Existing sessions without an account id belong to the host, even after changing defaults. */
	sessionRuntime(session: ManagedSession | SessionSummary) {
		const id = "runtimeId" in session ? session.runtimeId : session.runtime;
		return session.accountId ? this.accountRuntime(id, session.accountId) : this.runtime(id);
	}

	private accountName(runtime: AgentRuntime) {
		return nativeRuntime(runtime.id)
			? this.options.config.nativeAccounts(runtime.id).find((a) => a.id === runtime.accountId)?.name
			: undefined;
	}

	private sessionOptions(
		runtime: AgentRuntime,
		workspace: WorkspaceInfo,
		contextLimit?: number,
		contextWindow?: number,
	): ManagedSessionOptions {
		return {
			...(runtime.accountId ? { accountId: runtime.accountId, accountName: () => this.accountName(runtime) } : {}),
			workspace: this.workspaceAccessor(workspace),
			locksDir: this.options.locksDir,
			...(this.options.uiTimeoutMs === undefined ? {} : { uiTimeoutMs: this.options.uiTimeoutMs }),
			...(this.options.eventLogCapacity === undefined ? {} : { eventLogCapacity: this.options.eventLogCapacity }),
			...(contextLimit === undefined ? {} : { contextLimit }),
			...(contextWindow === undefined ? {} : { contextWindow }),
			onReplaced: (session, previousId) => {
				// The record of a handoff belongs to the conversation that was replaced.
				session.setPendingHandoff(undefined);
				this.sessions.delete(previousId);
				this.sessions.set(session.id, session);
				// The new session (pi's `/new`, `/fork`, ...) keeps the limit the old one had.
				this.rememberLimit(session);
				this.options.onSessionListChanged?.(session);
			},
			onActivity: (session) => this.options.onSessionActivity?.(session),
			isArchived: (sessionId) => this.options.archive.has(sessionId),
			trashFile: (file) => moveToTrash(file, this.options.trashDir),
			promptSuggestions: () => this.options.config.promptSuggestions,
			progressSettings: () => this.options.config.progressUpdates,
			...(this.options.progress ? { progressStore: this.options.progress } : {}),
		};
	}

	/** Turn prompt suggestions on or off (`suggestions.set`, 1.76); open sessions follow at once. */
	setPromptSuggestions(enabled: boolean): void {
		this.options.config.setPromptSuggestions(enabled);
		for (const session of this.sessions.values()) session.promptSuggestionsChanged(enabled);
	}

	/** Change how sessions write progress updates (`progress.set`, 1.78); open sessions follow at once. */
	setProgressUpdates(patch: Partial<ProgressSettings>): ProgressSettings {
		const settings = this.options.config.setProgressUpdates(patch);
		for (const session of this.sessions.values()) session.progressSettingsChanged(settings);
		return settings;
	}

	private add(session: ManagedSession): ManagedSession {
		this.sessions.set(session.id, session);
		// The initial stored listing cannot identify another client's writer.
		if (session.externalWriter) this.options.onSessionListChanged?.(session);
		return session;
	}

	/** Store the session's context limit under its (possibly new) id. */
	private rememberLimit(session: ManagedSession): void {
		if (session.limit !== undefined) this.options.contextLimits?.set(session.runtimeId, session.id, session.limit);
		if (session.windowOverride !== undefined)
			this.options.contextWindows?.set(session.runtimeId, session.id, session.windowOverride);
	}

	/** The context limit a stored session of `runtime` has (1.64). */
	private storedLimit(runtime: AgentRuntime, sessionId: string): number | undefined {
		return runtime.capabilities.contextLimit ? this.options.contextLimits?.get(runtime.id, sessionId) : undefined;
	}

	/**
	 * Set an open session's context limit (`contextLimit.set`, 1.64); `asDefault` also makes it the
	 * limit new sessions of its runtime start with. Returns the session's context state and the
	 * runtime's default.
	 */
	async setContextLimit(
		sessionId: string,
		limit: number | undefined,
		asDefault = false,
	): Promise<{ contextInfo: SessionContextInfo; defaultLimit?: number }> {
		const session = this.require(sessionId);
		const contextInfo = await session.setContextLimit(limit);
		const store = this.options.contextLimits;
		store?.set(session.runtimeId, session.id, session.limit);
		if (asDefault) store?.setDefault(session.runtimeId, limit);
		const defaultLimit = store?.defaultFor(session.runtimeId);
		return defaultLimit === undefined ? { contextInfo } : { contextInfo, defaultLimit };
	}

	async setContextWindow(sessionId: string, window: number | undefined, asDefault = false) {
		const session = this.require(sessionId);
		const contextInfo = await session.setContextWindow(window);
		const { contextLimits, contextWindows } = this.options;
		contextWindows?.set(session.runtimeId, session.id, window);
		contextLimits?.set(session.runtimeId, session.id, undefined);
		if (asDefault) {
			contextWindows?.setDefault(session.runtimeId, window);
			contextLimits?.setDefault(session.runtimeId, undefined);
		}
		const defaultWindow = contextWindows?.defaultFor(session.runtimeId);
		return { contextInfo, ...(defaultWindow === undefined ? {} : { defaultWindow }) };
	}

	async create(
		workspace: WorkspaceInfo,
		name?: string,
		runtimeId?: AgentRuntimeId,
		accountId?: string,
	): Promise<ManagedSession> {
		const runtime = this.accountRuntime(runtimeId, accountId);
		const info = await runtime.info();
		if (!info.available) {
			throw new PierProtocolError("CONFLICT", info.reason ?? `${runtime.name} is not available on this computer`);
		}
		const limit = runtime.capabilities.contextLimit ? this.options.contextLimits?.defaultFor(runtime.id) : undefined;
		const window = runtime.capabilities.sessionContextWindow
			? this.options.contextWindows?.defaultFor(runtime.id)
			: undefined;
		const session = await this.register(runtime, () =>
			runtime.create(this.sessionOptions(runtime, workspace, limit, window)),
		);
		this.rememberLimit(session);
		if (name) {
			try {
				await session.rename(name);
			} catch (error) {
				this.options.log?.(`naming the new session failed: ${error instanceof Error ? error.message : error}`);
			}
		}
		return session;
	}

	/**
	 * A new session of `runtimeId` holding `conversation` in the runtime's own format (`session.handoff`,
	 * 1.87). Throws `UNSUPPORTED` for runtimes that cannot, and whatever the runtime throws.
	 */
	async importConversation(
		workspace: WorkspaceInfo,
		runtimeId: AgentRuntimeId,
		conversation: ImportConversation,
		name?: string,
		accountId?: string,
	): Promise<ManagedSession> {
		const runtime = this.accountRuntime(runtimeId, accountId);
		if (!runtime.importConversation || !runtime.capabilities.nativeHandoff) {
			throw new PierProtocolError("UNSUPPORTED", `${runtime.name} cannot take a conversation in its own format`);
		}
		const info = await runtime.info();
		if (!info.available) {
			throw new PierProtocolError("CONFLICT", info.reason ?? `${runtime.name} is not available on this computer`);
		}
		const limit = runtime.capabilities.contextLimit ? this.options.contextLimits?.defaultFor(runtime.id) : undefined;
		const window = runtime.capabilities.sessionContextWindow
			? this.options.contextWindows?.defaultFor(runtime.id)
			: undefined;
		const importConversation = runtime.importConversation.bind(runtime);
		const session = await this.register(runtime, () =>
			importConversation(this.sessionOptions(runtime, workspace, limit, window), conversation),
		);
		this.rememberLimit(session);
		this.storedLists.delete(workspace.id);
		if (name) {
			try {
				await session.rename(name);
			} catch (error) {
				this.options.log?.(`naming the converted session failed: ${error instanceof Error ? error.message : error}`);
			}
		}
		return session;
	}

	private findActiveByPath(path: string): ManagedSession | undefined {
		return this.all().find((s) => s.sessionFile && resolve(s.sessionFile) === resolve(path));
	}

	/**
	 * Open a session that belongs to `workspace`. Paths must come from the workspace's
	 * session list, so clients cannot make the host parse arbitrary files.
	 */
	async open(workspace: WorkspaceInfo, target: OpenTarget, preview?: SessionPreview): Promise<ManagedSession> {
		if ("sessionId" in target) {
			const active = this.sessions.get(target.sessionId);
			if (active) {
				if (active.workspaceId !== workspace.id) throw new PierProtocolError("NOT_FOUND", "Session not in workspace");
				return active;
			}
		}
		const recent = this.recentStored(workspace, target);
		if (recent) {
			try {
				return await this.openStored(workspace, recent, preview);
			} catch (error) {
				// Listed a while ago: when it is gone since, say so instead of how opening it failed.
				this.storedLists.delete(workspace.id);
				const entries = await this.listStored(workspace).catch(() => undefined);
				if (entries && !findEntry(entries, target)) {
					throw new PierProtocolError("NOT_FOUND", "Session not found in this workspace");
				}
				throw error;
			}
		}
		const entry = findEntry(await this.listStored(workspace), target);
		if (!entry) throw new PierProtocolError("NOT_FOUND", "Session not found in this workspace");
		return this.openStored(workspace, entry, preview);
	}

	private async openStored(
		workspace: WorkspaceInfo,
		entry: StoredEntry,
		preview?: SessionPreview,
	): Promise<ManagedSession> {
		const { runtime, stored } = entry;
		const active = (stored.path ? this.findActiveByPath(stored.path) : undefined) ?? this.sessions.get(stored.id);
		if (active) return active;

		const key = stored.path ? resolve(stored.path) : `${runtime.id}:${stored.id}`;
		if (this.deleting.has(key)) throw new PierProtocolError("NOT_FOUND", "Session is being deleted");
		const pending = this.opening.get(key);
		if (pending) return pending;
		const limit = this.storedLimit(runtime, stored.id);
		const window = runtime.capabilities.sessionContextWindow
			? this.options.contextWindows?.get(runtime.id, stored.id)
			: undefined;
		const promise = this.register(runtime, () =>
			runtime.open(this.sessionOptions(runtime, workspace, limit, window), stored, preview),
		);
		this.opening.set(key, promise);
		try {
			return await promise;
		} finally {
			this.opening.delete(key);
		}
	}

	async fork(
		source: ManagedSession,
		entryId: string,
		position: "before" | "at",
	): Promise<{ session: ManagedSession; selectedText?: string }> {
		const workspace = this.options.config.getWorkspace(source.workspaceId);
		if (!workspace) throw new PierProtocolError("NOT_FOUND", "Workspace no longer exists");
		if (!source.capabilities.fork) throw new PierProtocolError("UNSUPPORTED", "This session cannot be forked");
		const runtime = this.sessionRuntime(source);
		// A fork continues the same conversation, so it keeps the limit.
		const forked = await runtime.fork(
			source,
			entryId,
			position,
			this.sessionOptions(runtime, workspace, source.limit, source.windowOverride),
		);
		this.add(forked.session);
		this.rememberLimit(forked.session);
		return forked;
	}

	async list(workspace: WorkspaceInfo): Promise<SessionSummary[]> {
		const entries = await this.listStored(workspace);
		const summaries = new Map<string, SessionSummary>();
		for (const { runtime, stored: info } of entries) {
			summaries.set(info.id, {
				id: info.id,
				workspaceId: workspace.id,
				...(info.path ? { path: info.path } : {}),
				...(info.name ? { name: info.name } : {}),
				cwd: info.cwd,
				createdAt: info.created.toISOString(),
				modifiedAt: info.modified.toISOString(),
				messageCount: info.messageCount,
				firstMessage: handoffDisplayText(stripTrailingImageHints(info.firstMessage)).slice(0, 200),
				...(info.parentSessionPath ? { parentSessionPath: info.parentSessionPath } : {}),
				active: false,
				state: "inactive",
				...((info.archived ?? this.options.archive.has(info.id)) ? { archived: true } : {}),
				runtime: runtime.id,
				...(runtime.accountId ? { accountId: runtime.accountId, accountName: this.accountName(runtime) } : {}),
			});
		}
		for (const session of this.all()) {
			if (session.workspaceId !== workspace.id) continue;
			const listed = summaries.get(session.id);
			const live = session.summary();
			summaries.set(session.id, listed ? { ...listed, ...live, createdAt: listed.createdAt } : live);
		}
		return [...summaries.values()].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
	}

	/**
	 * Close a session of `workspace` (if active) and move its file to the trash. Resolves to
	 * false when the workspace has no such session. The file is taken from the active session
	 * or the workspace's session list, so clients cannot make the host move arbitrary files.
	 */
	async delete(workspace: WorkspaceInfo, sessionId: string, force = false): Promise<boolean> {
		let active = this.sessions.get(sessionId);
		if (active && active.workspaceId !== workspace.id) {
			throw new PierProtocolError("NOT_FOUND", "Session not in workspace");
		}
		let file = active?.sessionFile;
		let entry: StoredEntry | undefined;
		if (!active || active.runtimeId !== DEFAULT_AGENT_RUNTIME) {
			entry = (await this.listStored(workspace)).find((e) => e.stored.id === sessionId);
			if (!active && !entry) return false;
			file ??= entry?.stored.path;
		}
		// A Codex delete is a recoverable native archive. Never move a rollout to Pier's
		// trash if the native listing failed or the thread has already been archived.
		if (entry?.runtime.id === "codex" && entry.stored.archived) return false;
		if (!entry && active?.runtimeId === "codex") {
			if (active.summary().messageCount) {
				throw new PierProtocolError("CONFLICT", "无法确认 Codex 会话的归档状态，请刷新后重试");
			}
			file = undefined;
		}
		const key = file ? resolve(file) : entry ? `${entry.runtime.id}:${sessionId}` : undefined;
		if (key && this.deleting.has(key)) throw new PierProtocolError("CONFLICT", "Session is already being deleted");
		const runtimeId = active?.runtimeId ?? entry?.runtime.id ?? DEFAULT_AGENT_RUNTIME;
		const forget = () => {
			if (runtimeId !== "codex") this.options.archive.set([sessionId], false);
			this.options.contextLimits?.set(runtimeId, sessionId, undefined);
			this.options.contextWindows?.set(runtimeId, sessionId, undefined);
			this.options.progress?.delete(sessionId);
		};
		if (key) this.deleting.add(key);
		this.storedLists.delete(workspace.id);
		try {
			const opening = key ? this.opening.get(key) : undefined;
			if (opening) await opening.catch(() => undefined);
			active = this.sessions.get(sessionId) ?? (file ? this.findActiveByPath(file) : undefined);
			// A failed native archive must not close the read-only view for every subscriber.
			if (active?.externalWriter)
				throw new PierProtocolError("CONFLICT", "其他 Codex 客户端正在使用此会话，暂时无法删除");
			if (active) await this.close(active.id, force, "deleted");
			if (entry?.runtime.deleteStored && (await entry.runtime.deleteStored(workspace, entry.stored))) {
				forget();
				return true;
			}
			if (!file || !existsSync(file)) {
				forget();
				return active !== undefined;
			}
			// Refuses when another Pier host has the session open.
			const lock = SessionLock.acquire(this.options.locksDir, file);
			try {
				moveToTrash(file, this.options.trashDir);
			} finally {
				lock.release();
			}
			forget();
			return true;
		} finally {
			if (key) this.deleting.delete(key);
		}
	}

	/**
	 * Archive or unarchive one session of `workspace`. The session must be open or listed in
	 * the workspace.
	 */
	async setArchived(workspace: WorkspaceInfo, sessionId: string, archived: boolean): Promise<SessionSummary> {
		const active = this.sessions.get(sessionId);
		if (active && active.workspaceId !== workspace.id) {
			throw new PierProtocolError("NOT_FOUND", "Session not in workspace");
		}
		const summary = active?.summary() ?? (await this.list(workspace)).find((s) => s.id === sessionId);
		if (!summary) throw new PierProtocolError("NOT_FOUND", "Session not found in this workspace");
		const runtime = this.sessionRuntime(summary);
		let path = summary.path;
		if (runtime.setArchived) {
			if (!!summary.archived === archived) return summary;
			path = await runtime.setArchived(workspace, sessionId, archived);
			this.storedLists.delete(workspace.id);
		} else {
			this.options.archive.set([sessionId], archived);
		}
		if (active) return active.summary();
		const { archived: _previous, path: _oldPath, ...rest } = summary;
		return { ...rest, ...(path ? { path } : {}), ...(archived ? { archived: true } : {}) };
	}

	/** Archive or delete the sessions of `workspace` matching `options`, skipping busy ones. */
	async cleanup(workspace: WorkspaceInfo, options: SessionCleanupOptions): Promise<SessionCleanupResult> {
		const scope = options.scope ?? "all";
		const cutoff = options.modifiedBefore?.getTime();
		const result: SessionCleanupResult = { sessionIds: [], skipped: [] };
		const selected = (await this.list(workspace)).filter((s) => {
			if (scope === "archived" && !s.archived) return false;
			if (scope === "unarchived" && s.archived) return false;
			if ((options.action === "archive" || s.runtime === "codex") && s.archived) return false;
			return cutoff === undefined || Date.parse(s.modifiedAt) < cutoff;
		});
		const targets: string[] = [];
		const native = new Map<string, AgentRuntime>();
		for (const summary of selected) {
			const active = this.sessions.get(summary.id);
			const runtime = this.sessionRuntime(summary);
			// A native archive unloads the thread. Pier's local markers can still be set mid-turn.
			if (active?.externalWriter) {
				result.skipped.push({ sessionId: summary.id, reason: "locked" });
			} else if ((options.action === "delete" || runtime.setArchived) && active?.busy) {
				result.skipped.push({ sessionId: summary.id, reason: "running" });
			} else {
				targets.push(summary.id);
				if (runtime.setArchived) native.set(summary.id, runtime);
			}
		}
		if (options.dryRun) return { ...result, sessionIds: targets };
		const total = targets.length;
		options.onProgress?.(0, total);
		if (options.action === "archive") {
			this.options.archive.set(
				targets.filter((id) => !native.has(id)),
				true,
			);
			if (!native.size) {
				options.onProgress?.(total, total);
				return { ...result, sessionIds: targets };
			}
			this.storedLists.delete(workspace.id);
		}
		for (const [index, id] of targets.entries()) {
			if (index > 0) options.onProgress?.(index, total);
			try {
				if (options.action === "archive") {
					await native.get(id)?.setArchived?.(workspace, id, true);
					result.sessionIds.push(id);
				} else if (await this.delete(workspace, id)) result.sessionIds.push(id);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const conflict = error instanceof PierProtocolError && error.code === "CONFLICT";
				result.skipped.push({
					sessionId: id,
					reason: conflict ? (/another Pier host|其他 Codex 客户端/.test(message) ? "locked" : "running") : "error",
					message,
				});
			}
		}
		if (total) options.onProgress?.(total, total);
		return result;
	}

	async close(sessionId: string, force = false, reason: "closed" | "idle" | "deleted" = "closed"): Promise<boolean> {
		const session = this.sessions.get(sessionId);
		if (!session) return false;
		if (session.state !== "idle" && !force) {
			throw new PierProtocolError("CONFLICT", "Session is running; abort it first or pass force");
		}
		this.sessions.delete(sessionId);
		await session.dispose(reason);
		this.options.onSessionClosed?.(session);
		return true;
	}

	startSweeper(): void {
		if (this.sweeper) return;
		const interval = this.options.sweepIntervalMs ?? 60_000;
		this.sweeper = setInterval(() => void this.sweep(), interval);
		this.sweeper.unref?.();
	}

	/** Dispose sessions with no subscribers, no running work, and no activity for the idle timeout. */
	async sweep(now = Date.now()): Promise<string[]> {
		const timeout = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
		const evicted: string[] = [];
		for (const session of this.all()) {
			if (session.subscriberCount > 0 || session.busy) continue;
			if (now - session.lastActivity < timeout) continue;
			const id = session.id;
			await this.close(id, false, "idle").catch(() => false);
			evicted.push(id);
		}
		return evicted;
	}

	async disposeAll(timeoutMs = 5000): Promise<void> {
		if (this.sweeper) clearInterval(this.sweeper);
		this.sweeper = undefined;
		const sessions = this.all();
		this.sessions.clear();
		// An extension's session_shutdown handler must not be able to block host shutdown.
		await Promise.allSettled(
			sessions.map((s) =>
				Promise.race([
					s.dispose("host_shutdown"),
					new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref?.()),
				]),
			),
		);
		await this.options.accounts?.dispose();
		await Promise.allSettled(this.options.runtimes.map((runtime) => runtime.dispose()));
	}
}

/** Move a session file into `trashDir` under a unique name (copying across file systems). */
function moveToTrash(file: string, trashDir: string): string {
	mkdirSync(trashDir, { recursive: true, mode: 0o700 });
	const target = join(trashDir, `${Date.now()}-${basename(file)}`);
	try {
		renameSync(file, target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
		copyFileSync(file, target, constants.COPYFILE_EXCL);
		rmSync(file);
	}
	return target;
}
