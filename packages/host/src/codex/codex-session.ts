import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	type AgentRuntimeCapabilities,
	type CodexSpeed,
	type ImageInput,
	type ModelInfo,
	PierProtocolError,
	type QueueState,
	type SessionContextInfo,
	type SessionSummary,
	type StreamingBehavior,
	type SubagentInfo,
	type ThinkingLevel,
	type WireEvent,
} from "@pier/protocol";
import {
	errorMessage,
	ManagedSession,
	type ManagedSessionOptions,
	MIN_CONTEXT_LIMIT,
	type SessionContent,
	type SessionDescription,
} from "../managed-session.ts";
import { compareVersions } from "../peers/ssh/remote.ts";
import {
	firstPromptOf,
	type ImagePart,
	LiveTranscript,
	subscriptionExhausted,
	type TextPart,
	type TranscriptMessage,
	type Usage,
	type UserMessage,
	usageFrom,
	userContentText,
} from "../runtimes/live-transcript.ts";
import type { ProgressRequest } from "../runtimes/progress.ts";
import { SUGGESTION_INSTRUCTION } from "../runtimes/prompt-suggestion.ts";
import { clip, type SubagentPatch, type SubagentRuntimeHooks } from "../runtimes/subagents.ts";
import { ExternalChangeGuard } from "../session-lock.ts";
import type { CodexAppServer } from "./app-server.ts";
import { CommandOutput } from "./command-output.ts";
import {
	agentName,
	CODEX_PROVIDER,
	codexPolicy,
	collabStatus,
	convertTurns,
	effortToLevel,
	levelToEffort,
	reasoningText,
	storedSubagents,
	toolCallFor,
	toolResultFor,
	userInputContent,
} from "./convert.ts";
import { isYunlianGroup } from "./provider-models.ts";

export const CODEX_CAPABILITIES: AgentRuntimeCapabilities = {
	steer: true,
	followUp: true,
	compact: true,
	fork: true,
	rewind: true,
	handoff: true,
	nativeHandoff: true,
	rename: true,
	setModel: true,
	thinking: true,
	fastMode: true,
	reload: false,
	images: true,
	piExtensions: false,
	contextLimit: { min: MIN_CONTEXT_LIMIT, enforcement: "request" },
	sessionContextWindow: true,
	progress: true,
};

/** Fork and handoff create separate conversations. Only an explicit reload retries the writer. */
const READER_CAPABILITIES: AgentRuntimeCapabilities = {
	steer: false,
	followUp: false,
	compact: false,
	fork: true,
	handoff: true,
	rename: false,
	setModel: false,
	thinking: false,
	reload: true,
	images: false,
	piExtensions: false,
};

const READER_REFRESH_MS = 3000;

type Json = Record<string, unknown>;

/** How long a thread may take to unload before it is resumed with a new context limit. */
const UNLOAD_TIMEOUT_MS = 5000;
/**
 * How long a turn may still look running after Codex reported the thread idle (or after stop was
 * pressed, or after an event of a turn Pier did not see start began a run) before Pier asks Codex
 * again and ends it: `turn/completed` normally comes right away.
 */
const IDLE_CONFIRM_MS = 1500;
/**
 * Ended turns remembered, so their late events do not start the session running again. A command
 * the agent left running in a background terminal reports its end with the id of the turn that
 * started it, which may be many turns later.
 */
const FINISHED_TURNS_KEPT = 1024;

/** Oldest Codex whose `thread/fork` has prediction mode (`experimentalPredictionMode`). */
export const MIN_PREDICTION_VERSION = "0.165.0";
/** Longest a prompt prediction may take before it is given up. */
const PREDICTION_TIMEOUT_MS = 60_000;
/** Items a prediction or a progress update may produce; any other (a tool call) stops it. */
const PREDICTION_ITEMS = new Set(["userMessage", "agentMessage", "reasoning", "hookPrompt", "plan"]);
/** Longest a progress update may take before it is given up. */
const PROGRESS_TIMEOUT_MS = 2 * 60_000;

/**
 * Native settings for starting, resuming or forking a Pier conversation. Codex reads them on load.
 */
export function codexContextConfig(
	limit: number | undefined,
	window: number | undefined,
	overrides?: Json,
): { config: Json } {
	return {
		config: {
			...overrides,
			// Codex otherwise keeps an unsubscribed thread loaded for 60 s and ignores new overrides.
			thread_unload_delay_secs: 0,
			...(limit !== undefined ? { model_auto_compact_token_limit: limit } : {}),
			...(window !== undefined ? { model_context_window: window } : {}),
		},
	};
}

/** What a Codex session needs from its runtime. */
export interface CodexSessionHost {
	server(): CodexAppServer;
	configGeneration(): number;
	groupOverrides(provider: unknown): Promise<Json>;
	model(id: string): ModelInfo | undefined;
	/** Model changes require the provider's list, even while a stored session is opening. */
	selectableModel(id: string): Promise<ModelInfo | undefined>;
	defaultModel(): ModelInfo | undefined;
	/** Route the app server's requests for this thread to the session; returns the unregister function. */
	register(session: CodexSession): () => void;
	/** Route the app server's requests for a sub-agent thread to the session that started it. */
	adopt(threadId: string, session: CodexSession): () => void;
	/** Every turn of a thread with full items, oldest first. */
	turns(threadId: string): Promise<Json[]>;
	/** Version of the Codex CLI, when known. */
	version(): Promise<string | undefined>;
	log(message: string): void;
}

export interface CodexThreadStart {
	thread: Json;
	/** History opened without loading the archived thread for writing. */
	archived?: boolean;
	/** Another Codex owns this thread. Retry uses the original account, server and thread id. */
	reader?: { changes: ExternalChangeGuard; retry(): Promise<CodexThreadStart> };
	generation: number;
	/** Model and effort the app server reported for the thread. */
	model?: string;
	effort?: string | null;
	serviceTier?: string | null;
	messages?: TranscriptMessage[];
	/** Sub-agents of a stored thread. */
	subagents?: SubagentInfo[];
	/** Token usage Codex replayed for a resumed or forked thread (`ThreadTokenUsage`). */
	tokenUsage?: Json;
}

/** A sub-agent thread the session's agent started. */
interface ChildThread {
	threadId: string;
	turnId?: string;
	/** Tool items that started and did not complete yet. */
	toolItems: Map<string, Json>;
	/** Tool items whose result is in the conversation (late completions are ignored). */
	finished: Set<string>;
	/** Text of the last agent message, the sub-agent's report. */
	lastText?: string;
	error?: string;
	unadopt?: () => void;
}

interface QueuedPrompt {
	clientId: string;
	text: string;
	images?: ImageInput[];
	content: UserMessage["content"];
	steer: boolean;
}

function toInput(text: string, images: ImageInput[] | undefined): Json[] {
	return [
		{ type: "text", text, text_elements: [] },
		...(images ?? []).map((image) => ({ type: "image", url: `data:${image.mimeType};base64,${image.data}` })),
	];
}

function userContent(text: string, images: ImageInput[] | undefined): UserMessage["content"] {
	if (!images?.length) return text;
	const parts: Array<TextPart | ImagePart> = [{ type: "text", text }];
	for (const image of images) parts.push({ type: "image", data: image.data, mimeType: image.mimeType });
	return parts;
}

/** A token count Codex reported, or 0. */
function tokenCount(value: unknown): number {
	const count = Number(value ?? 0);
	return Number.isFinite(count) && count > 0 ? count : 0;
}

/** A Codex `TokenUsageBreakdown` as Pier usage: cache reads and writes are part of its `inputTokens`. */
function codexUsage(breakdown: Json): Usage {
	const cacheRead = tokenCount(breakdown.cachedInputTokens);
	const cacheWrite = tokenCount(breakdown.cacheWriteInputTokens);
	return usageFrom({
		input: Math.max(0, tokenCount(breakdown.inputTokens) - cacheRead - cacheWrite),
		output: tokenCount(breakdown.outputTokens),
		cacheRead,
		cacheWrite,
	});
}

/** Tokens in the context after the request a `TokenUsageBreakdown` describes, as pi counts them. */
function contextTokensOf(breakdown: Json): number {
	return codexUsage(breakdown).totalTokens || tokenCount(breakdown.totalTokens);
}

/** Thread totals already include cached input and reasoning output. */
function threadUsage(total: Json | undefined): SessionContextInfo["totalUsage"] {
	if (!total || !Number.isFinite(total.inputTokens) || !Number.isFinite(total.outputTokens)) return;
	return {
		input: tokenCount(total.inputTokens),
		output: tokenCount(total.outputTokens),
		cacheRead: tokenCount(total.cachedInputTokens),
		cacheWrite: tokenCount(total.cacheWriteInputTokens),
	};
}

/** A Codex thread driven through `codex app-server`. */
export class CodexSession extends ManagedSession {
	readonly runtimeId = "codex";
	private reader: CodexThreadStart["reader"];
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly threadId: string;
	private readonly groupProvider: string | undefined;
	private loadedGeneration = 0;
	private readonly transcript: LiveTranscript;
	private path: string | undefined;
	private archiveState: "loaded" | "archived" | "restored";
	private name: string | undefined;
	private readonly createdAt: string;
	private readonly forkedFrom: string | undefined;
	private modelId: string | undefined;
	private effort: ThinkingLevel | undefined;
	private serviceTier: string | null | undefined;
	/** Changes of thread settings (Fast mode, reloading for a context limit), one after another. */
	private settingsChange: Promise<unknown> = Promise.resolve();
	/** The context limit changed while the thread was busy: reload it once it is idle. */
	private reloadForLimit = false;
	private loadedLimit: number | undefined;
	private loadedWindow: number | undefined;
	private turnId: string | undefined;
	/** Turns that ended, oldest first: Codex may still send events of a turn after `turn/completed`. */
	private readonly finishedTurns = new Set<string>();
	/** `turn/start` requests not answered yet; the turn runs before Codex reports it active. */
	private starting = 0;
	/** Stop was pressed while `turn/start` was not answered: interrupt the turn once its id is known. */
	private abortRequested = false;
	/** Pending check whether Codex still runs the turn Pier shows running. */
	private idleCheck: ReturnType<typeof setTimeout> | undefined;
	/** Stops waiting for the running turn to end here (`finishTurn`). */
	private turnEndWaiters: Array<() => void> = [];
	/** Content index of streamed text and reasoning items. */
	private readonly itemIndex = new Map<string, number>();
	private readonly commandOutput = new CommandOutput((id, text) => this.transcript.toolUpdate(id, text));
	/** Latest item of each tool call, for approvals that only carry the item id. */
	private readonly toolItems = new Map<string, Json>();
	private queued: QueuedPrompt[] = [];
	private readonly ownClientIds = new Set<string>();
	private pendingError: string | undefined;
	private pendingErrorCode: unknown;
	private retrying = false;
	private compacting = false;
	/** Why the running compaction started, for its `compaction_end`. */
	private compactionReason: "manual" | "threshold" = "manual";
	private compactWaiters: Array<() => void> = [];
	private totalUsage: SessionContextInfo["totalUsage"];
	private turnOutput: SessionContextInfo["turnOutput"];
	private turnStartedAt = 0;
	/** Reported by Codex after the first turn; model/list does not always include it. */
	private contextWindow: number | undefined;
	/** Tokens in the context after the latest model request, as Codex reported them. */
	private contextTokens: number | undefined;
	private offNotifications: (() => void) | undefined;
	private offExit: (() => void) | undefined;
	private unregister: (() => void) | undefined;
	/** Sub-agent threads by thread id. */
	private readonly children = new Map<string, ChildThread>();
	/** Turns of this thread; sub-agent turns carry the id of the turn that started them. */
	private readonly rootTurns = new Set<string>();

	private constructor(
		options: ManagedSessionOptions,
		private readonly host: CodexSessionHost,
		start: CodexThreadStart,
	) {
		super(options);
		this.loadedLimit = options.contextLimit;
		this.loadedWindow = options.contextWindow;
		const thread = start.thread;
		this.threadId = String(thread.id);
		this.groupProvider = isYunlianGroup(thread.modelProvider) ? thread.modelProvider : undefined;
		this.archiveState = start.archived ? "archived" : "loaded";
		this.createdAt = new Date(
			typeof thread.createdAt === "number" ? thread.createdAt * 1000 : Date.now(),
		).toISOString();
		this.forkedFrom = typeof thread.forkedFromId === "string" ? thread.forkedFromId : undefined;
		this.transcript = new LiveTranscript(
			(event) => this.emit(event),
			() => ({ provider: CODEX_PROVIDER, api: "openai-responses", ...(this.modelId ? { model: this.modelId } : {}) }),
			"text",
		);
		this.subagents.provider = CODEX_PROVIDER;
		this.loadSettings(start);
		if (start.messages) this.transcript.load(start.messages);
		if (start.subagents) this.subagents.load(start.subagents);
	}

	private loadSettings(start: CodexThreadStart): void {
		const { thread } = start;
		this.reader = start.reader;
		this.loadedGeneration = start.generation;
		this.path = typeof thread.path === "string" ? thread.path : undefined;
		this.name = typeof thread.name === "string" && thread.name ? thread.name : undefined;
		this.modelId = start.model ?? (typeof thread.model === "string" ? thread.model : undefined);
		this.serviceTier = start.serviceTier;
		this.effort = effortToLevel(start.effort ?? thread.reasoningEffort) ?? this.defaultEffort();
		if (start.tokenUsage) this.recordTokenUsage(start.tokenUsage);
	}

	static start(options: ManagedSessionOptions, host: CodexSessionHost, start: CodexThreadStart): CodexSession {
		const session = new CodexSession(options, host, start);
		// Archiving moves the rollout between directories without changing the thread id.
		if (!session.reader) session.acquireLock(`codex-thread:${session.threadId}`);
		session.unregister = host.register(session);
		const server = host.server();
		session.offNotifications = server.onNotification((method, params) => {
			if (session.reader) return;
			const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
			if (threadId === session.threadId) session.onNotification(method, params);
			else if (threadId) session.onOtherThread(threadId, method, params);
		});
		if (!session.reader) {
			for (const subagent of start.subagents ?? []) session.trackChild(subagent.id);
		}
		void session.describeChildren(start.subagents ?? [], true);
		session.scheduleRefresh();
		session.offExit = server.onExit((reason) => {
			if (session.transcript.isRunning) session.finishTurn(reason);
			for (const subagent of session.subagents.running()) session.finishChild(subagent.id, "stopped");
		});
		return session;
	}

	get id(): string {
		return this.threadId;
	}

	get sessionFile(): string | undefined {
		return this.path;
	}

	override get externalWriter(): boolean {
		return !!this.reader;
	}

	get capabilities(): AgentRuntimeCapabilities {
		return this.reader ? READER_CAPABILITIES : CODEX_CAPABILITIES;
	}

	/** An independent app-server cannot stream the other writer's events. Check the saved rollout
	 * only while subscribed, and never try to take the writer as a side effect of watching. */
	private scheduleRefresh(): void {
		if (!this.reader || !this.path || this.disposed) return;
		this.refreshTimer = setTimeout(async () => {
			try {
				const reader = this.reader;
				if (!this.subscriberCount || !reader?.changes.changedExternally()) return;
				const changes = new ExternalChangeGuard(this.path);
				const turns = await this.host.turns(this.id);
				// A manual retry or an archive may have replaced this view during the read.
				if (this.disposed || this.reader !== reader) return;
				this.publishHistory(convertTurns(turns), storedSubagents(turns));
				reader.changes = changes;
			} catch (error) {
				this.host.log(`refreshing Codex history failed: ${errorMessage(error)}`);
			} finally {
				this.scheduleRefresh();
			}
		}, READER_REFRESH_MS);
		this.refreshTimer.unref?.();
	}

	private publishHistory(messages: TranscriptMessage[], agents: SubagentInfo[], force = false): void {
		const previous = this.transcript.messages;
		let prefix = 0;
		while (
			prefix < previous.length &&
			prefix < messages.length &&
			isDeepStrictEqual(previous[prefix], messages[prefix])
		)
			prefix++;
		// Reading a stored child's steps requires its own full history. Reuse descriptions
		// for unchanged children instead of fetching every child for each new parent message.
		const changed = agents.filter((agent) => this.subagents.get(agent.id)?.status !== agent.status);
		if (
			!force &&
			prefix === messages.length &&
			prefix === previous.length &&
			!changed.length &&
			this.subagents.size === agents.length
		)
			return;
		this.transcript.load(messages);
		this.subagents.load(
			agents.map((agent) => {
				const current = this.subagents.get(agent.id);
				return current?.status === agent.status ? current : agent;
			}),
		);
		if (!this.reader) {
			for (const agent of agents) this.trackChild(agent.id);
		}
		this.resetLog();
		this.sendSnapshotToAll(prefix);
		void this.describeChildren(changed, true);
	}

	override reload(): Promise<void> {
		if (!this.reader) return super.reload();
		return this.changeSettings(async () => {
			const reader = this.reader;
			if (!reader || this.disposed) return;
			this.acquireLock(`codex-thread:${this.threadId}`);
			try {
				const start = await reader.retry();
				if (this.reader !== reader) {
					if (!start.reader)
						await this.host
							.server()
							.request("thread/unsubscribe", { threadId: this.id })
							.catch(() => {});
					return;
				}
				this.loadSettings(start);
				if (this.disposed) return;
				if (!this.reader) clearTimeout(this.refreshTimer);
				this.lastActivity = Date.now();
				this.publishHistory(start.messages ?? [], start.subagents ?? [], true);
			} finally {
				if (this.reader) this.releaseLock();
			}
		});
	}

	/** Called on list refresh as well as after Pier's own archive requests. */
	syncArchive(archived: boolean, path: string | undefined): void {
		if (archived !== (this.archiveState === "archived")) {
			this.archiveState = archived ? "archived" : "restored";
			this.path = path;
			if (archived) this.clearSuggestion();
			if (archived && this.reader) {
				clearTimeout(this.refreshTimer);
				this.reader = undefined;
				this.resetLog();
				this.sendSnapshotToAll(this.transcript.messages.length);
			}
		} else if (path) this.path = path;
	}

	changeArchive(archived: boolean, change: () => Promise<string | undefined>): Promise<string | undefined> {
		return this.changeSettings(async () => {
			this.requireNoExternalWriter();
			if (archived === (this.archiveState === "archived")) return this.path;
			if (this.busy) throw new PierProtocolError("CONFLICT", "请等待 Codex 运行结束后再归档");
			const path = await change();
			this.syncArchive(archived, path);
			return path;
		});
	}

	private requireNoExternalWriter(): void {
		if (this.reader) {
			throw new PierProtocolError(
				"CONFLICT",
				"其他 Codex 客户端正在使用此会话。当前为只读，请先在其他客户端关闭此会话，再重试。",
			);
		}
	}

	private requireWritable(): void {
		this.requireNoExternalWriter();
		if (this.archiveState === "archived") {
			throw new PierProtocolError("CONFLICT", "此 Codex 会话已归档，请先取消归档再继续");
		}
	}

	private get running(): boolean {
		return this.transcript.isRunning;
	}

	private currentModel(): ModelInfo | undefined {
		return this.modelId ? this.host.model(this.modelId) : this.host.defaultModel();
	}

	/** Resolve an unspecified effort once the local catalog describes the thread's model. */
	private defaultEffort(): ThinkingLevel | undefined {
		const model = this.currentModel();
		if (!model) return undefined;
		return model.thinkingLevels?.includes("medium") ? "medium" : "off";
	}

	private get thinkingLevel(): ThinkingLevel {
		return this.effort ?? "off";
	}

	private displayModel(): ModelInfo | undefined {
		return (
			this.currentModel() ??
			(this.modelId
				? {
						provider: CODEX_PROVIDER,
						id: this.modelId,
						name: this.modelId,
						reasoning: true,
						input: ["text", "image"],
					}
				: undefined)
		);
	}

	private contextInfo(model = this.currentModel()): SessionContextInfo {
		// Codex reports the usable window after its model maximum and reserved headroom.
		const contextWindow = this.contextWindow ?? model?.contextWindow;
		const limit = this.contextLimit;
		return this.withContextLimit({
			// With a limit Codex compacts once the context reaches it (`model_auto_compact_token_limit`).
			autoCompaction: limit === undefined ? "runtime" : "configured",
			...(contextWindow ? { contextWindow } : {}),
			...(this.contextTokens ? { contextTokens: this.contextTokens } : {}),
			...(this.totalUsage ? { totalUsage: this.totalUsage } : {}),
			...(this.turnOutput ? { turnOutput: this.turnOutput } : {}),
			...(limit !== undefined ? { compactionThreshold: contextWindow ? Math.min(limit, contextWindow) : limit } : {}),
		});
	}

	/**
	 * Record a `ThreadTokenUsage` report; returns whether the context or counters changed. Codex
	 * sends one after every model request (also in the middle of a turn, between tool calls) and
	 * replays the latest one when a thread is resumed or forked, so the context size is known right
	 * away instead of only with the reply that ends a turn.
	 */
	private recordTokenUsage(usage: Json, live = false): boolean {
		const last = usage.last as Json | undefined;
		const total = threadUsage(usage.total as Json | undefined);
		const previous = this.totalUsage;
		const totalsChanged =
			total &&
			(!previous ||
				total.input !== previous.input ||
				total.output !== previous.output ||
				total.cacheRead !== previous.cacheRead ||
				total.cacheWrite !== previous.cacheWrite);
		if (total) this.totalUsage = total;
		const previousSample = this.turnOutput;
		if (!live && totalsChanged) this.turnOutput = undefined;
		// Tool calls may have closed their assistant message before this notification. Keep the
		// counters independent of those messages and never attach a tool's usage to a later reply.
		if (live && last && (totalsChanged || !total)) {
			if (this.transcript.streaming) {
				const usage = codexUsage(last);
				const reasoning = last.reasoningOutputTokens;
				// Missing reasoning data is not a report of zero. Keep the full usage for accounting.
				const textTokens =
					typeof reasoning === "number" &&
					Number.isSafeInteger(reasoning) &&
					reasoning >= 0 &&
					reasoning <= usage.output
						? usage.output - reasoning
						: undefined;
				this.transcript.setUsage(usage, textTokens);
			}
			// Sample at the report, not on a timer during a tool. Replayed totals add no output.
			const added = total && previous ? total.output - previous.output : tokenCount(last.outputTokens);
			if (added > 0) {
				this.turnOutput = {
					tokens: (this.turnOutput?.tokens ?? 0) + added,
					durationMs: Math.round(performance.now() - this.turnStartedAt),
				};
			}
		}
		const reported = Number(usage.modelContextWindow);
		const contextWindow = Number.isSafeInteger(reported) && reported > 0 ? reported : this.contextWindow;
		const contextTokens = (last && contextTokensOf(last)) || this.contextTokens;
		const changed =
			totalsChanged ||
			this.turnOutput !== previousSample ||
			contextWindow !== this.contextWindow ||
			contextTokens !== this.contextTokens;
		this.contextWindow = contextWindow;
		this.contextTokens = contextTokens;
		return changed;
	}

	private clearTurnOutput(): void {
		if (!this.turnOutput) return;
		this.turnOutput = undefined;
		this.modelsChanged();
	}

	/** Refresh just the model controls, keeping the live transcript and any user choices. */
	modelsChanged(): void {
		this.effort ??= this.defaultEffort();
		const model = this.displayModel();
		this.emit({
			type: "session.model",
			...(model ? { model } : {}),
			contextInfo: this.contextInfo(model),
			thinkingLevel: this.thinkingLevel,
		});
	}

	// ---------------------------------------------------------------- app-server events

	/** Answer an approval or question the app server asked for this thread. */
	async handleServerRequest(method: string, params: Json): Promise<unknown> {
		this.requireNoExternalWriter();
		this.lastActivity = Date.now();
		switch (method) {
			case "item/commandExecution/requestApproval": {
				const itemId = String(params.itemId ?? "");
				const item = this.toolItem(itemId);
				const command = String(params.command ?? item?.command ?? "");
				const result = await this.approveToolCall({
					toolName: "bash",
					toolCallId: itemId,
					input: { command, ...(params.cwd ? { cwd: params.cwd } : {}) },
					runtimeAsked: {
						reason: this.fromChild(
							params,
							String(params.reason ?? "Codex asks to run this command outside its sandbox"),
						),
						summary: command,
					},
				});
				return { decision: result.allowed ? (result.scope === "session" ? "acceptForSession" : "accept") : "decline" };
			}
			case "item/fileChange/requestApproval": {
				const itemId = String(params.itemId ?? "");
				const item = this.toolItem(itemId);
				const call = item ? toolCallFor(item) : undefined;
				const path = String(call?.arguments.path ?? params.grantRoot ?? "");
				const result = await this.approveToolCall({
					toolName: call?.name ?? "edit",
					toolCallId: itemId,
					input: { path, ...(params.grantRoot ? { grantRoot: params.grantRoot } : {}) },
					runtimeAsked: {
						reason: this.fromChild(params, String(params.reason ?? "Codex asks to change files")),
						summary: path,
					},
				});
				return { decision: result.allowed ? (result.scope === "session" ? "acceptForSession" : "accept") : "decline" };
			}
			case "item/permissions/requestApproval": {
				const permissions = (params.permissions ?? {}) as Json;
				const result = await this.approveToolCall({
					toolName: "permissions",
					toolCallId: String(params.itemId ?? randomUUID()),
					input: permissions,
					runtimeAsked: {
						reason: this.fromChild(params, String(params.reason ?? "Codex asks for more permissions")),
						summary: JSON.stringify(permissions).slice(0, 200),
						severity: "high",
					},
				});
				if (!result.allowed) return { permissions: {}, scope: "turn" };
				const granted: Json = {};
				if (permissions.network) granted.network = permissions.network;
				if (permissions.fileSystem) granted.fileSystem = permissions.fileSystem;
				return { permissions: granted, scope: result.scope === "session" ? "session" : "turn" };
			}
			case "item/tool/requestUserInput": {
				const questions = Array.isArray(params.questions) ? (params.questions as Json[]) : [];
				const answers: Record<string, { answers: string[] }> = {};
				for (const question of questions) {
					const options = Array.isArray(question.options)
						? (question.options as Json[]).map((o) => String(o.label ?? "")).filter(Boolean)
						: [];
					const title = String(question.header ?? question.question ?? "Codex");
					const message = String(question.question ?? "");
					const response = options.length
						? await this.bridge.request({ kind: "select", title, message, options })
						: await this.bridge.request({ kind: "input", title, message });
					answers[String(question.id)] = { answers: response?.value !== undefined ? [response.value] : [] };
				}
				return { answers };
			}
			case "mcpServer/elicitation/request":
				return { action: "decline", content: null, _meta: null };
			default:
				throw new Error(`Pier does not support ${method}`);
		}
	}

	private onNotification(method: string, params: Json): void {
		this.lastActivity = Date.now();
		const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
		// Codex can still report items (a tool call that finished late) or errors of a turn after its
		// `turn/completed`; they must not start the session running again, nothing would end it.
		if (turnId && this.finishedTurns.has(turnId) && (method.startsWith("item/") || method === "error")) return;
		const wasRunning = this.running;
		this.handleNotification(method, params);
		// Events of a turn Pier did not see start: remember it, so stop and `turn/completed` find it.
		if (turnId && !this.turnId && this.running && !this.finishedTurns.has(turnId)) {
			this.turnId = turnId;
			// They began the run: a late event of a turn that ended before Pier remembers (a background
			// command that finished long after its turn) leaves Codex running nothing, and nothing would
			// end the run. Ask Codex soon whether the thread runs at all.
			if (!wasRunning) this.scheduleIdleCheck();
		}
	}

	private handleNotification(method: string, params: Json): void {
		const t = this.transcript;
		switch (method) {
			case "thread/settings/updated": {
				const tier = (params.threadSettings as Json | undefined)?.serviceTier;
				if (tier === null || typeof tier === "string") this.updateServiceTier(tier);
				return;
			}
			case "turn/started": {
				const turn = (params.turn ?? {}) as Json;
				this.turnId = String(turn.id ?? "");
				this.rootTurns.add(this.turnId);
				this.ensureRunning();
				return;
			}
			case "item/started": {
				const item = (params.item ?? {}) as Json;
				this.onItemStarted(item);
				return;
			}
			case "item/agentMessage/delta": {
				this.ensureRunning();
				const itemId = String(params.itemId ?? "");
				let index = this.itemIndex.get(itemId);
				if (index === undefined) {
					index = t.textStart();
					this.itemIndex.set(itemId, index);
				}
				t.textDelta(index, String(params.delta ?? ""));
				return;
			}
			case "item/reasoning/summaryTextDelta":
			case "item/reasoning/textDelta": {
				this.ensureRunning();
				const itemId = String(params.itemId ?? "");
				let index = this.itemIndex.get(itemId);
				if (index === undefined) {
					index = t.thinkingStart();
					this.itemIndex.set(itemId, index);
				}
				t.thinkingDelta(index, String(params.delta ?? ""));
				return;
			}
			case "item/reasoning/summaryPartAdded": {
				const index = this.itemIndex.get(String(params.itemId ?? ""));
				if (index !== undefined && Number(params.summaryIndex ?? 0) > 0) t.thinkingDelta(index, "\n\n");
				return;
			}
			case "item/commandExecution/outputDelta": {
				this.commandOutput.append(String(params.itemId ?? ""), String(params.delta ?? ""));
				return;
			}
			case "item/completed": {
				const item = (params.item ?? {}) as Json;
				this.onItemCompleted(item);
				return;
			}
			case "thread/status/changed": {
				const status = (params.status ?? {}) as Json;
				if (status.type === "active") this.cancelIdleCheck();
				else this.scheduleIdleCheck();
				return;
			}
			case "turn/completed": {
				const turn = (params.turn ?? {}) as Json;
				// Already ended here (stopped locally, or ended because Codex reported the thread idle).
				if (typeof turn.id === "string" && this.finishedTurns.has(turn.id)) return;
				if (typeof turn.id === "string") this.rememberFinished(turn.id);
				const error = (turn.error as Json | null | undefined)?.message;
				const failure = turn.status === "failed" ? String(error ?? this.pendingError ?? "The turn failed") : undefined;
				// Not after a compaction, nor when a queued prompt starts the next turn right away.
				const followed = this.queued.length > 0 || this.compacting;
				const code = (turn.error as Json | undefined)?.codexErrorInfo ?? this.pendingErrorCode;
				this.finishTurn(failure, turn.status === "completed", subscriptionExhausted(failure, code));
				if (turn.status === "completed" && !followed && !this.reloadForLimit) {
					this.suggestNext((signal) => this.predictNextPrompt(signal));
				}
				return;
			}
			case "thread/tokenUsage/updated": {
				if (this.turnId && params.turnId && params.turnId !== this.turnId) return;
				const live = this.running && !!this.turnId;
				if (this.recordTokenUsage((params.tokenUsage ?? {}) as Json, live)) this.modelsChanged();
				return;
			}
			case "thread/name/updated": {
				const name = typeof params.threadName === "string" ? params.threadName : undefined;
				if (name && name !== this.name) {
					this.name = name;
					this.emit({ type: "session_info_changed", name });
				}
				return;
			}
			case "thread/compacted":
				this.endCompaction();
				return;
			case "error": {
				const error = (params.error ?? {}) as Json;
				const message = String(error.message ?? "Codex reported an error");
				if (params.willRetry === true) {
					// A retry shows the session running, which only the end of a run clears.
					if (!this.running) this.ensureRunning();
					// The response broke off and Codex requests it again. Codex drops the items it had not
					// finished (the retry starts over), so the reply drops what they streamed too.
					t.discard(this.itemIndex.values());
					this.itemIndex.clear();
					this.retrying = true;
					this.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 0, delayMs: 0, errorMessage: message });
					this.setRunState("retrying");
				} else {
					this.pendingError = message;
					this.pendingErrorCode = error.codexErrorInfo;
				}
				return;
			}
			default:
				return;
		}
	}

	/**
	 * Predict the user's next prompt (1.76) the way Codex's own clients do: on an ephemeral fork of
	 * the thread in prediction mode, which starts from the loaded thread's config, tools and history
	 * to reuse its prompt cache. The fork's turn runs read-only without approvals and stops at its
	 * first tool call; the fork is dropped afterwards and never shows in the thread list.
	 */
	private async predictNextPrompt(signal: AbortSignal): Promise<string | undefined> {
		const version = await this.host.version();
		if (version && compareVersions(version, MIN_PREDICTION_VERSION) < 0) return undefined;
		if (signal.aborted) return undefined;
		const server = this.host.server();
		let forkId: string | undefined;
		let off: (() => void) | undefined;
		try {
			const fork = await server.request<{ thread?: Json }>("thread/fork", {
				threadId: this.threadId,
				experimentalPredictionMode: true,
				ephemeral: true,
				excludeTurns: true,
			});
			forkId = typeof fork.thread?.id === "string" ? fork.thread.id : undefined;
			if (!forkId || signal.aborted) return undefined;
			const threadId = forkId;
			let turnId: string | undefined;
			let text: string | undefined;
			const finished = new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(false), PREDICTION_TIMEOUT_MS);
				timer.unref?.();
				const end = (completed: boolean) => {
					clearTimeout(timer);
					resolve(completed);
				};
				signal.addEventListener("abort", () => end(false), { once: true });
				off = server.onNotification((method, params) => {
					if (params.threadId !== threadId) return;
					if (method === "turn/started") {
						const id = ((params.turn ?? {}) as Json).id;
						if (typeof id === "string") turnId = id;
					} else if (method === "item/started" || method === "item/completed") {
						const item = (params.item ?? {}) as Json;
						if (!PREDICTION_ITEMS.has(String(item.type))) end(false);
						else if (method === "item/completed" && item.type === "agentMessage") text = String(item.text ?? "");
					} else if (method === "turn/completed") {
						end(((params.turn ?? {}) as Json).status === "completed");
					}
				});
			});
			const low = this.currentModel()?.thinkingLevels?.includes("low");
			const started = await server.request<{ turn?: Json }>("turn/start", {
				threadId,
				input: toInput(SUGGESTION_INSTRUCTION, undefined),
				// Prediction mode lets the fork think less than the thread.
				...(low ? { effort: "low" } : {}),
				approvalPolicy: "never",
				sandboxPolicy: { type: "readOnly", networkAccess: false },
			});
			if (typeof started.turn?.id === "string") turnId ??= started.turn.id;
			if (await finished) return text;
			if (turnId) await server.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
			return undefined;
		} catch (error) {
			if (!signal.aborted)
				this.host.log(`codex ${this.threadId.slice(0, 8)}: prompt suggestion failed: ${errorMessage(error)}`);
			return undefined;
		} finally {
			off?.();
			if (forkId) void server.request("thread/unsubscribe", { threadId: forkId }).catch(() => undefined);
		}
	}

	/**
	 * Write a progress update (1.78) in a thread of its own: ephemeral (never stored or listed),
	 * outside the workspace, with the session's model at low effort, read-only without approvals,
	 * and stopped at its first tool call. Codex's own instructions stay; the progress instructions
	 * come as developer instructions.
	 */
	protected override async summarizeProgress(request: ProgressRequest, signal: AbortSignal): Promise<string> {
		const server = this.host.server();
		const model = this.modelId ?? this.currentModel()?.id;
		let threadId: string | undefined;
		let off: (() => void) | undefined;
		try {
			const started = await server.request<{ thread?: Json }>("thread/start", {
				cwd: tmpdir(),
				ephemeral: true,
				...(model ? { model } : {}),
				approvalPolicy: "never",
				sandbox: "read-only",
				developerInstructions: request.system,
			});
			threadId = typeof started.thread?.id === "string" ? started.thread.id : undefined;
			if (!threadId) throw new Error("Codex did not start a thread for the progress update");
			if (signal.aborted) throw new Error("aborted");
			const id = threadId;
			let turnId: string | undefined;
			let text = "";
			let failure: string | undefined;
			const finished = new Promise<boolean>((resolve) => {
				const end = (completed: boolean) => {
					clearTimeout(timer);
					resolve(completed);
				};
				const timer = setTimeout(() => {
					failure = "Codex did not answer within 2 minutes";
					end(false);
				}, PROGRESS_TIMEOUT_MS);
				timer.unref?.();
				signal.addEventListener("abort", () => end(false), { once: true });
				off = server.onNotification((method, params) => {
					if (params.threadId !== id) return;
					if (method === "turn/started") {
						const started = ((params.turn ?? {}) as Json).id;
						if (typeof started === "string") turnId = started;
					} else if (method === "item/started" || method === "item/completed") {
						const item = (params.item ?? {}) as Json;
						if (!PREDICTION_ITEMS.has(String(item.type))) {
							failure = `Codex started ${String(item.type)} instead of answering`;
							end(false);
						} else if (method === "item/completed" && item.type === "agentMessage") text = String(item.text ?? "");
					} else if (method === "turn/completed") {
						const turn = (params.turn ?? {}) as Json;
						if (turn.status !== "completed") {
							failure = String((turn.error as Json | null | undefined)?.message ?? `The turn ended ${turn.status}`);
						}
						end(turn.status === "completed");
					}
				});
			});
			const low = this.currentModel()?.thinkingLevels?.includes("low");
			const turn = await server.request<{ turn?: Json }>("turn/start", {
				threadId: id,
				input: toInput(request.prompt, undefined),
				...(low ? { effort: "low" } : {}),
				approvalPolicy: "never",
				sandboxPolicy: { type: "readOnly", networkAccess: false },
			});
			if (typeof turn.turn?.id === "string") turnId ??= turn.turn.id;
			if (await finished) return text;
			if (turnId) await server.request("turn/interrupt", { threadId: id, turnId }).catch(() => undefined);
			throw new Error(signal.aborted ? "aborted" : (failure ?? "Codex did not finish the progress update"));
		} finally {
			off?.();
			if (threadId) void server.request("thread/unsubscribe", { threadId }).catch(() => undefined);
		}
	}

	private ensureRunning(): void {
		if (this.retrying) {
			this.retrying = false;
			this.emit({ type: "auto_retry_end", success: true });
		}
		if (!this.running) {
			this.turnStartedAt = performance.now();
			this.clearTurnOutput();
			this.transcript.startRun();
		}
		if (!this.compacting) this.setRunState("streaming");
	}

	private onItemStarted(item: Json): void {
		const t = this.transcript;
		const id = String(item.id ?? "");
		switch (item.type) {
			case "userMessage": {
				const clientId = typeof item.clientId === "string" ? item.clientId : undefined;
				if (clientId && this.ownClientIds.has(clientId)) {
					this.ownClientIds.delete(clientId);
					const queued = this.queued.findIndex((q) => q.clientId === clientId);
					if (queued !== -1) {
						const [prompt] = this.queued.splice(queued, 1);
						this.ensureRunning();
						t.endAssistant();
						// Steering joins the running turn, so it is not a fork point of its own.
						if (prompt) t.addUser(prompt.content);
						this.emitQueue();
					}
				}
				return;
			}
			case "agentMessage":
				this.ensureRunning();
				if (!this.itemIndex.has(id)) this.itemIndex.set(id, t.textStart());
				return;
			case "reasoning":
				this.ensureRunning();
				if (!this.itemIndex.has(id)) this.itemIndex.set(id, t.thinkingStart());
				return;
			case "contextCompaction":
				if (!this.compacting) {
					// Codex compacts within a turn; ending the run ends the compaction too.
					if (!this.running) this.ensureRunning();
					this.compacting = true;
					this.compactionReason = "threshold";
					this.emit({ type: "compaction_start", reason: "threshold" });
					this.setRunState("compacting");
				}
				return;
			default: {
				this.onAgentItem(item);
				const call = toolCallFor(item);
				if (!call) return;
				this.ensureRunning();
				this.toolItems.set(id, item);
				t.toolCall(call);
				t.endAssistant();
				return;
			}
		}
	}

	private onItemCompleted(item: Json): void {
		const t = this.transcript;
		const id = String(item.id ?? "");
		switch (item.type) {
			case "agentMessage": {
				let index = this.itemIndex.get(id);
				if (index === undefined) {
					this.ensureRunning();
					index = t.textStart();
				}
				t.textEnd(index, String(item.text ?? ""));
				this.itemIndex.delete(id);
				return;
			}
			case "reasoning": {
				const text = reasoningText(item);
				let index = this.itemIndex.get(id);
				if (index === undefined) {
					if (!text) return;
					this.ensureRunning();
					index = t.thinkingStart();
				}
				t.thinkingEnd(index, text || undefined);
				this.itemIndex.delete(id);
				return;
			}
			case "contextCompaction":
				this.endCompaction();
				return;
			case "userMessage":
				return;
			default: {
				this.onAgentItem(item);
				const call = toolCallFor(item);
				if (!call) return;
				if (!this.toolItems.has(id)) {
					// Completed without a start event (e.g. replayed); show the call first.
					this.ensureRunning();
					t.toolCall(call);
					t.endAssistant();
				}
				this.toolItems.delete(id);
				const output = this.commandOutput.finish(id, item.aggregatedOutput);
				t.toolResult(id, toolResultFor(item, output), call.name);
			}
		}
	}

	// ---------------------------------------------------------------- sub-agents

	private toolItem(itemId: string): Json | undefined {
		const own = this.toolItems.get(itemId);
		if (own) return own;
		for (const child of this.children.values()) {
			const item = child.toolItems.get(itemId);
			if (item) return item;
		}
		return undefined;
	}

	/** Name the sub-agent in a request reason when a sub-agent thread asked. */
	private fromChild(params: Json, reason: string): string {
		const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
		if (!threadId || threadId === this.threadId) return reason;
		const name = this.subagents.get(threadId)?.name ?? "Subagent";
		return `[${name}] ${reason}`;
	}

	/** Follow a sub-agent thread: route its notifications and requests to this session. */
	private trackChild(threadId: string): ChildThread {
		let child = this.children.get(threadId);
		if (!child) {
			child = { threadId, toolItems: new Map(), finished: new Set() };
			child.unadopt = this.host.adopt(threadId, this);
			this.children.set(threadId, child);
		}
		return child;
	}

	/** Start following a sub-agent this session's agent (or one of its sub-agents) started. */
	private adoptChild(threadId: string, patch: SubagentPatch): void {
		const known = this.children.has(threadId);
		this.trackChild(threadId);
		const existing = this.subagents.get(threadId);
		this.subagents.update(
			threadId,
			{
				...patch,
				...(existing ? {} : { status: "running" as const, startedAt: Date.now() }),
			},
			{ immediate: true },
		);
		this.subagents.conversation(threadId);
		if (!known) void this.describeChildren([this.subagents.get(threadId) as SubagentInfo]);
	}

	/**
	 * Fill in sub-agent names from `thread/read`; for sub-agents of a stored thread (`stored`) also
	 * whether they still run, and their steps and report.
	 */
	private async describeChildren(subagents: SubagentInfo[], stored = false): Promise<void> {
		for (const subagent of subagents.slice(0, 32)) {
			if (this.disposed) return;
			try {
				const response = await this.host
					.server()
					.request<{ thread?: Json }>("thread/read", { threadId: subagent.id, includeTurns: false });
				const thread = response.thread ?? {};
				const nickname = typeof thread.agentNickname === "string" ? thread.agentNickname : undefined;
				const role = typeof thread.agentRole === "string" ? thread.agentRole : undefined;
				const description = [nickname, role].filter(Boolean).join(" · ");
				const model = typeof thread.model === "string" ? thread.model : undefined;
				const level = effortToLevel(thread.reasoningEffort);
				const current = this.subagents.get(subagent.id);
				if (!current) continue;
				const status = (thread.status as Json | undefined)?.type;
				const stats =
					stored && current.status !== "running" && current.steps === 0 ? await this.storedStats(subagent.id) : {};
				this.subagents.update(
					subagent.id,
					{
						...stats,
						...(current.name === "Subagent" && (role || nickname) ? { name: role ?? nickname } : {}),
						...(description && !current.description ? { description } : {}),
						...(model && !current.model ? { model } : {}),
						...(level && !current.thinkingLevel ? { thinkingLevel: level } : {}),
						...(stored && status === "active" && current.status !== "running" ? { status: "running" as const } : {}),
					},
					{ immediate: true },
				);
			} catch (error) {
				this.host.log(`reading Codex sub-agent ${subagent.id} failed: ${errorMessage(error)}`);
			}
		}
	}

	/** Steps and report of a stored sub-agent, from its thread's turns. */
	private async storedStats(threadId: string): Promise<SubagentPatch> {
		const items = (await this.host.turns(threadId)).flatMap((turn) =>
			Array.isArray(turn.items) ? (turn.items as Json[]) : [],
		);
		const steps = items.filter((item) => toolCallFor(item) !== undefined).length;
		const report = items.filter((item) => item.type === "agentMessage" && typeof item.text === "string").at(-1);
		const result = this.subagents.get(threadId)?.status === "completed" ? clip(String(report?.text ?? "")) : undefined;
		return { steps, ...(result && !this.subagents.get(threadId)?.result ? { result } : {}) };
	}

	/** Sub-agent items of this thread or of a sub-agent thread (`parentId`). */
	private onAgentItem(item: Json, parentId?: string): void {
		if (item.type === "subAgentActivity") {
			const threadId = typeof item.agentThreadId === "string" ? item.agentThreadId : undefined;
			if (!threadId) return;
			switch (item.kind) {
				case "started": {
					const model = typeof item.model === "string" ? item.model : undefined;
					const level = effortToLevel(item.reasoningEffort);
					const name = agentName(typeof item.agentPath === "string" ? item.agentPath : undefined);
					this.adoptChild(threadId, {
						toolCallId: String(item.id ?? ""),
						...(parentId ? { parentId } : {}),
						...(name ? { name } : {}),
						...(model ? { model } : {}),
						...(level ? { thinkingLevel: level } : {}),
					});
					return;
				}
				case "completed":
					this.finishChild(threadId, "completed");
					return;
				case "interrupted":
					this.finishChild(threadId, "stopped");
					return;
				default:
					return;
			}
		}
		if (item.type !== "collabAgentToolCall") return;
		const receivers = Array.isArray(item.receiverThreadIds) ? (item.receiverThreadIds as string[]) : [];
		if (item.tool === "spawnAgent") {
			const task = clip(typeof item.prompt === "string" ? item.prompt : undefined);
			const model = typeof item.model === "string" ? item.model : undefined;
			const level = effortToLevel(item.reasoningEffort);
			for (const threadId of receivers) {
				this.adoptChild(threadId, {
					toolCallId: String(item.id ?? ""),
					...(parentId ? { parentId } : {}),
					...(task ? { task } : {}),
					...(model ? { model } : {}),
					...(level ? { thinkingLevel: level } : {}),
				});
			}
		}
		const states = (item.agentsStates ?? {}) as Record<string, Json | undefined>;
		for (const [threadId, state] of Object.entries(states)) {
			const status = collabStatus(state?.status);
			if (!status || !this.subagents.has(threadId)) continue;
			const message = clip(typeof state?.message === "string" ? state.message : undefined);
			this.finishChild(threadId, status, message);
		}
	}

	private finishChild(threadId: string, status: "completed" | "failed" | "stopped", message?: string): void {
		if (this.subagents.get(threadId)?.status !== "running") return;
		const child = this.children.get(threadId);
		const result = status === "completed" ? clip(message ?? child?.lastText) : undefined;
		const error = status === "failed" ? clip(message ?? child?.error) : undefined;
		this.subagents.finish(threadId, status, {
			stoppable: false,
			...(result ? { result } : {}),
			...(error ? { error } : {}),
		});
	}

	/** A notification of another thread: one of this session's sub-agents, or not ours. */
	private onOtherThread(threadId: string, method: string, params: Json): void {
		let child = this.children.get(threadId);
		if (!child) {
			// Sub-agent turns carry the id of the parent turn that started them.
			const turn = (params.turn ?? {}) as Json;
			if (method !== "turn/started" || typeof turn.rootTurnId !== "string" || !this.rootTurns.has(turn.rootTurnId))
				return;
			this.adoptChild(threadId, {});
			child = this.children.get(threadId);
			if (!child) return;
		}
		this.lastActivity = Date.now();
		this.onChildNotification(child, method, params);
	}

	private onChildNotification(child: ChildThread, method: string, params: Json): void {
		const id = child.threadId;
		if (!this.subagents.has(id)) this.adoptChild(id, {});
		const conversation = this.subagents.conversation(id);
		switch (method) {
			case "turn/started": {
				const turn = (params.turn ?? {}) as Json;
				child.turnId = String(turn.id ?? "");
				delete child.error;
				conversation.startRun();
				this.subagents.update(id, { status: "running", stoppable: true }, { immediate: true });
				return;
			}
			case "item/started": {
				const item = (params.item ?? {}) as Json;
				this.onAgentItem(item, id);
				const call = toolCallFor(item);
				if (!call) return;
				child.toolItems.set(String(item.id ?? ""), item);
				conversation.toolCall(call);
				conversation.endAssistant();
				return;
			}
			case "item/completed": {
				const item = (params.item ?? {}) as Json;
				const itemId = String(item.id ?? "");
				switch (item.type) {
					case "agentMessage": {
						const text = String(item.text ?? "");
						if (text) {
							conversation.text(text);
							child.lastText = text;
						}
						return;
					}
					case "reasoning": {
						const text = reasoningText(item);
						if (text) conversation.thinkingEnd(conversation.thinkingStart(), text);
						return;
					}
					case "userMessage": {
						conversation.endAssistant();
						conversation.addUser(userInputContent(item.content));
						return;
					}
					default: {
						this.onAgentItem(item, id);
						const call = toolCallFor(item);
						if (!call || child.finished.has(itemId)) return;
						if (!child.toolItems.has(itemId)) {
							conversation.toolCall(call);
							conversation.endAssistant();
						}
						child.toolItems.delete(itemId);
						child.finished.add(itemId);
						conversation.endAssistant();
						conversation.toolResult(itemId, toolResultFor(item), call.name);
						return;
					}
				}
			}
			case "thread/tokenUsage/updated": {
				const total = ((params.tokenUsage ?? {}) as Json).total as Json | undefined;
				const tokens = Number(total?.totalTokens);
				if (Number.isFinite(tokens)) this.subagents.update(id, { tokens });
				return;
			}
			case "error": {
				const error = (params.error ?? {}) as Json;
				if (params.willRetry !== true) child.error = String(error.message ?? "Codex reported an error");
				return;
			}
			case "turn/completed": {
				const turn = (params.turn ?? {}) as Json;
				conversation.endAssistant();
				child.turnId = undefined;
				// Ending the turn closes its unfinished tool calls.
				for (const itemId of child.toolItems.keys()) child.finished.add(itemId);
				child.toolItems.clear();
				if (turn.status === "failed") {
					const error = (turn.error as Json | null | undefined)?.message;
					this.finishChild(id, "failed", String(error ?? child.error ?? "The sub-agent's turn failed"));
				} else if (turn.status === "interrupted") this.finishChild(id, "stopped");
				else this.finishChild(id, "completed");
				return;
			}
			default:
				return;
		}
	}

	protected override subagentHooks(): SubagentRuntimeHooks {
		return {
			stop: async (subagent) => {
				const turnId = this.children.get(subagent.id)?.turnId;
				if (!turnId) throw new PierProtocolError("CONFLICT", "The sub-agent is not running a turn");
				await this.host.server().request("turn/interrupt", { threadId: subagent.id, turnId });
			},
			load: async (subagent) => convertTurns(await this.host.turns(subagent.id)),
		};
	}

	private rememberFinished(turnId: string | undefined): void {
		if (!turnId) return;
		this.finishedTurns.delete(turnId);
		this.finishedTurns.add(turnId);
		if (this.finishedTurns.size <= FINISHED_TURNS_KEPT) return;
		const oldest = this.finishedTurns.values().next().value;
		if (oldest !== undefined) this.finishedTurns.delete(oldest);
	}

	/** Codex reported the thread idle (or the turn was interrupted): check again soon whether it runs. */
	private scheduleIdleCheck(): void {
		if (this.idleCheck || !this.running) return;
		this.idleCheck = setTimeout(() => {
			this.idleCheck = undefined;
			void this.confirmIdle();
		}, IDLE_CONFIRM_MS);
		this.idleCheck.unref?.();
	}

	private cancelIdleCheck(): void {
		if (!this.idleCheck) return;
		clearTimeout(this.idleCheck);
		this.idleCheck = undefined;
	}

	/**
	 * End a turn Pier still shows running although Codex runs nothing on the thread: a
	 * `turn/completed` that never came would otherwise leave the session running for good.
	 */
	private async confirmIdle(): Promise<void> {
		if (!this.running || this.starting > 0) return;
		const turnId = this.turnId;
		let status: unknown;
		try {
			const response = await this.host
				.server()
				.request<{ thread?: Json }>("thread/read", { threadId: this.threadId, includeTurns: false });
			status = (response.thread?.status as Json | undefined)?.type;
		} catch (error) {
			this.host.log(`reading the status of Codex thread ${this.threadId} failed: ${errorMessage(error)}`);
			return;
		}
		if (status === "active" || !this.running || this.starting > 0 || this.turnId !== turnId) return;
		this.host.log(`Codex thread ${this.threadId} is ${String(status ?? "not running")}; ending its unfinished turn`);
		this.finishTurn(this.pendingError);
	}

	private finishTurn(failure?: string, completed = false, exhausted = false): void {
		this.cancelIdleCheck();
		this.rememberFinished(this.turnId);
		const t = this.transcript;
		if (!completed) this.clearTurnOutput();
		this.pendingError = undefined;
		this.pendingErrorCode = undefined;
		if (this.retrying) {
			this.retrying = false;
			this.emit({ type: "auto_retry_end", success: failure === undefined });
		}
		this.endCompaction(failure);
		this.itemIndex.clear();
		this.commandOutput.clear();
		this.toolItems.clear();
		this.turnId = undefined;
		// Steering that the finished turn did not take becomes a follow-up.
		for (const q of this.queued) q.steer = false;
		t.endRun(failure, exhausted && !this.queued.length);
		this.setRunState("idle");
		this.releaseTurnEndWaiters();
		// Before the next queued turn, which waits for the thread settings to change.
		if (this.reloadForLimit && !this.compacting) this.reloadLater();
		const next = this.queued.shift();
		if (next) {
			this.emitQueue();
			void this.startTurn(next.text, next.images, next.content).catch((error: unknown) => {
				this.emit({ type: "ui.notify", level: "error", message: `Follow-up failed: ${errorMessage(error)}` });
			});
		}
	}

	private endCompaction(failure?: string): void {
		if (!this.compacting) return;
		this.compacting = false;
		this.emit({
			type: "compaction_end",
			reason: this.compactionReason,
			...(failure ? {} : { result: { summary: "", tokensBefore: 0 } }),
			aborted: false,
			willRetry: false,
			...(failure ? { errorMessage: failure } : {}),
		} as WireEvent);
		if (this.running) this.setRunState("streaming");
		const waiters = this.compactWaiters;
		this.compactWaiters = [];
		for (const resolve of waiters) resolve();
		if (this.reloadForLimit && !this.running) this.reloadLater();
	}

	// ---------------------------------------------------------------- ManagedSession

	protected describe(): SessionDescription {
		const messages = this.transcript.messages.filter((m) => m.role === "user" || m.role === "assistant");
		return {
			archived: this.archiveState === "archived",
			...(this.path ? { path: this.path } : {}),
			...(this.name ? { name: this.name } : {}),
			cwd: this.workspacePath,
			createdAt: this.createdAt,
			messageCount: messages.length,
			firstMessage: firstPromptOf(this.transcript.messages),
			...(this.forkedFrom ? { parentSessionPath: this.forkedFrom } : {}),
		};
	}

	protected content(): SessionContent {
		const t = this.transcript;
		const model = this.displayModel();
		return {
			messages: t.publicMessages(),
			...(t.streaming ? { streamingMessage: structuredClone(t.streaming) } : {}),
			pendingToolCalls: t.pendingToolCalls,
			contextInfo: this.contextInfo(model),
			...(model ? { model } : {}),
			thinkingLevel: this.thinkingLevel,
			speed: this.speed,
			...(t.errorMessage ? { errorMessage: t.errorMessage } : {}),
		};
	}

	queue(): QueueState {
		return {
			steering: this.queued.filter((q) => q.steer).map((q) => q.text),
			followUp: this.queued.filter((q) => !q.steer).map((q) => q.text),
		};
	}

	private emitQueue(): void {
		const queue = this.queue();
		this.emit({ type: "queue_update", steering: queue.steering, followUp: queue.followUp });
	}

	private async startTurn(text: string, images: ImageInput[] | undefined, content: UserMessage["content"]) {
		const policy = codexPolicy(this.options.workspace().policy);
		const clientId = randomUUID();
		this.ownClientIds.add(clientId);
		this.ensureRunning();
		const user = this.transcript.addUser(content);
		this.starting++;
		try {
			await this.ensureThreadConfig();
			const response = await this.host.server().request<{ turn?: Json }>("turn/start", {
				threadId: this.threadId,
				clientUserMessageId: clientId,
				input: toInput(text, images),
				cwd: this.workspacePath,
				approvalPolicy: policy.approvalPolicy,
				sandboxPolicy: policy.sandboxPolicy,
				...(this.modelId ? { model: this.modelId } : {}),
				// Leave Codex's own default intact if its catalog is still unavailable.
				...(this.effort ? { effort: levelToEffort(this.effort) } : {}),
				...(this.serviceTier !== undefined ? { serviceTier: this.serviceTier } : {}),
			});
			const turnId = typeof response.turn?.id === "string" ? response.turn.id : undefined;
			if (turnId) {
				this.turnId ??= turnId;
				user.entryId = turnId;
			}
			if (this.abortRequested) {
				this.abortRequested = false;
				if (turnId) void this.interrupt(turnId);
			}
		} catch (error) {
			this.ownClientIds.delete(clientId);
			this.abortRequested = false;
			this.starting--;
			this.finishTurn(errorMessage(error));
			throw new PierProtocolError("CONFLICT", errorMessage(error));
		}
		this.starting--;
	}

	async prompt(text: string, images?: ImageInput[], streamingBehavior?: StreamingBehavior): Promise<void> {
		await this.settingsChange;
		this.requireWritable();
		this.lastActivity = Date.now();
		if (this.running) {
			if (!streamingBehavior) {
				throw new PierProtocolError("CONFLICT", "Session is busy; pass streamingBehavior `steer` or `followUp`");
			}
			await (streamingBehavior === "steer" ? this.steer(text, images) : this.followUp(text, images));
			return;
		}
		await this.startTurn(text, images, userContent(text, images));
	}

	async steer(text: string, images?: ImageInput[]): Promise<QueueState> {
		this.lastActivity = Date.now();
		if (!this.running) {
			await this.prompt(text, images);
			return this.queue();
		}
		if (!this.turnId) return this.followUp(text, images);
		const clientId = randomUUID();
		this.ownClientIds.add(clientId);
		this.queued.push({
			clientId,
			text,
			...(images ? { images } : {}),
			content: userContent(text, images),
			steer: true,
		});
		this.emitQueue();
		try {
			await this.host.server().request("turn/steer", {
				threadId: this.threadId,
				clientUserMessageId: clientId,
				input: toInput(text, images),
				expectedTurnId: this.turnId,
			});
		} catch (error) {
			// The turn ended meanwhile: keep the message as a follow-up.
			const queued = this.queued.find((q) => q.clientId === clientId);
			if (queued) queued.steer = false;
			this.ownClientIds.delete(clientId);
			this.host.log(`steering Codex failed: ${errorMessage(error)}`);
			this.emitQueue();
			if (!this.running) this.finishIdleQueue();
		}
		return this.queue();
	}

	private finishIdleQueue(): void {
		const next = this.queued.shift();
		if (!next) return;
		this.emitQueue();
		void this.startTurn(next.text, next.images, next.content).catch(() => {});
	}

	async followUp(text: string, images?: ImageInput[]): Promise<QueueState> {
		this.lastActivity = Date.now();
		if (!this.running) {
			await this.prompt(text, images);
			return this.queue();
		}
		this.queued.push({
			clientId: randomUUID(),
			text,
			...(images ? { images } : {}),
			content: userContent(text, images),
			steer: false,
		});
		this.emitQueue();
		return this.queue();
	}

	async abort(): Promise<void> {
		this.requireNoExternalWriter();
		this.lastActivity = Date.now();
		if (!this.running) {
			// Shown running without a run (nothing Codex runs would end it): clear it.
			if (this.state !== "idle" && !this.compacting) this.finishTurn();
			return;
		}
		this.queued = [];
		this.emitQueue();
		this.bridge.cancelAll();
		if (this.turnId) return this.interrupt(this.turnId);
		if (this.starting > 0) {
			// Codex has not named the turn yet: interrupt it once `turn/start` answers.
			this.abortRequested = true;
			return;
		}
		// Running without a turn Codex knows of: nothing will end it but Pier.
		this.finishTurn();
	}

	/**
	 * Interrupt `turnId` and wait until it ended here or Codex answered. Codex answers once the turn
	 * has ended (`turn/completed` comes with it) and fails for a turn it does not run.
	 */
	private async interrupt(turnId: string, retried = false): Promise<void> {
		const answer = this.host
			.server()
			.request("turn/interrupt", { threadId: this.threadId, turnId })
			.then(
				() => "answered" as const,
				(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
			);
		// Meanwhile check whether Codex still runs anything: an older Codex does not answer for a turn
		// that already ended, and the request would only fail after minutes.
		this.scheduleIdleCheck();
		const result = await Promise.race([answer, this.untilTurnEnds().then(() => "ended" as const)]);
		if (result === "ended") return;
		if (result instanceof Error) {
			const message = errorMessage(result);
			// Codex runs another turn than the one Pier shows (it did not see that one start): stop it.
			const active = /\bbut found (\S+)/.exec(message)?.[1];
			if (active && active !== turnId && !retried && this.turnId === turnId && this.running) {
				this.host.log(`Codex thread ${this.threadId} runs turn ${active}, not ${turnId}; interrupting that one`);
				this.rememberFinished(turnId);
				this.turnId = active;
				return this.interrupt(active, true);
			}
			this.host.log(`interrupting Codex failed: ${message}`);
			if (this.turnId === turnId) this.finishTurn();
			return;
		}
		// The interrupted turn ends with `turn/completed` right after the answer; one that had already
		// ended in Codex never does (the idle check ends it). Answer the stop once the run ended here.
		if (this.turnId === turnId) this.scheduleIdleCheck();
		await Promise.race([this.untilTurnEnds(), delay(2 * IDLE_CONFIRM_MS, undefined, { ref: false })]);
	}

	/** Resolves when no run is going on here. */
	private untilTurnEnds(): Promise<void> {
		if (!this.running) return Promise.resolve();
		return new Promise((resolve) => this.turnEndWaiters.push(resolve));
	}

	private releaseTurnEndWaiters(): void {
		const waiters = this.turnEndWaiters;
		this.turnEndWaiters = [];
		for (const resolve of waiters) resolve();
	}

	override async compact(_instructions?: string): Promise<{ summary: string; tokensBefore: number }> {
		if (this.running) throw new PierProtocolError("CONFLICT", "Wait for the agent to finish before compacting");
		await this.ensureThreadConfig();
		const done = new Promise<void>((resolve) => this.compactWaiters.push(resolve));
		this.compacting = true;
		this.compactionReason = "manual";
		this.emit({ type: "compaction_start", reason: "manual" });
		this.setRunState("compacting");
		try {
			await this.host.server().request("thread/compact/start", { threadId: this.threadId });
		} catch (error) {
			this.endCompaction(errorMessage(error));
			if (!this.running) this.setRunState("idle");
			throw new PierProtocolError("CONFLICT", errorMessage(error));
		}
		await done;
		if (!this.running) this.setRunState("idle");
		return { summary: "", tokensBefore: 0 };
	}

	async rename(name: string): Promise<SessionSummary> {
		this.requireWritable();
		await this.host.server().request("thread/name/set", { threadId: this.threadId, name });
		this.name = name;
		this.emit({ type: "session_info_changed", name });
		return this.summary();
	}

	async setModel(provider: string, modelId: string, _persist: boolean): Promise<ModelInfo> {
		this.requireNoExternalWriter();
		if (provider !== CODEX_PROVIDER)
			throw new PierProtocolError("BAD_REQUEST", "Codex sessions can only use Codex models");
		return this.changeSettings(async () => {
			const info = await this.host.selectableModel(modelId);
			if (!info) throw new PierProtocolError("NOT_FOUND", `Unknown model ${provider}/${modelId}`);
			if (this.speed === "ultrafast" && !info.supportsUltrafast) await this.writeSpeed("standard");
			const effort = this.thinkingLevel;
			if (modelId !== this.modelId) this.contextWindow = undefined;
			this.modelId = modelId;
			const levels = info.thinkingLevels ?? ["off"];
			this.effort = levels.includes(effort) ? effort : levels.includes("medium") ? "medium" : (levels.at(-1) ?? "off");
			this.emit({
				type: "session.model",
				model: info,
				contextInfo: this.contextInfo(info),
				thinkingLevel: this.thinkingLevel,
			});
			return info;
		});
	}

	setThinking(level: ThinkingLevel, _persist: boolean): string {
		this.requireNoExternalWriter();
		const levels = this.currentModel()?.thinkingLevels ?? ["off", "minimal", "low", "medium", "high", "xhigh"];
		let next = level;
		if (!levels.includes(next)) {
			const order: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
			const wanted = order.indexOf(level);
			next = levels.reduce((best, l) =>
				Math.abs(order.indexOf(l) - wanted) < Math.abs(order.indexOf(best) - wanted) ? l : best,
			);
		}
		this.effort = next;
		this.emit({ type: "thinking_level_changed", level: next });
		return next;
	}

	private get speed(): CodexSpeed {
		if (this.serviceTier === "ultrafast") return "ultrafast";
		return this.serviceTier === "priority" || this.serviceTier === "fast" ? "fast" : "standard";
	}

	private updateServiceTier(tier: string | null): void {
		if (this.serviceTier === tier) return;
		this.serviceTier = tier;
		this.emit({ type: "session.fast", speed: this.speed, enabled: this.speed !== "standard" });
	}

	private changeSettings<T>(apply: () => Promise<T>): Promise<T> {
		const change = this.settingsChange.then(apply);
		this.settingsChange = change.catch(() => {});
		return change;
	}

	private async writeSpeed(speed: CodexSpeed): Promise<CodexSpeed> {
		this.requireWritable();
		if (this.archiveState === "restored") await this.resumeWithConfig();
		const serviceTier = speed === "standard" ? null : speed === "fast" ? "priority" : "ultrafast";
		await this.host.server().request("thread/settings/update", { threadId: this.threadId, serviceTier });
		this.updateServiceTier(serviceTier);
		return this.speed;
	}

	override setSpeed(speed?: CodexSpeed): Promise<CodexSpeed> {
		return this.changeSettings(() => {
			if (speed === "ultrafast" && !this.currentModel()?.supportsUltrafast) {
				throw new PierProtocolError("UNSUPPORTED", "当前 Codex 模型未提供 Ultrafast");
			}
			return this.writeSpeed(speed ?? (this.speed === "standard" ? "fast" : "standard"));
		});
	}

	/**
	 * Codex takes the context limit only when it loads a thread (`thread/resume` with `config`), so a
	 * new limit reloads the thread: right away when it is idle, otherwise after the running turn.
	 * Prompts sent meanwhile wait for the reload.
	 */
	protected override async applyContextLimit(): Promise<void> {
		if (this.running || this.compacting) {
			this.reloadForLimit = true;
			return;
		}
		await this.reloadThread();
	}

	/** Reload the thread for a context limit set during the turn that just ended. */
	private reloadLater(): void {
		void this.reloadThread().catch((error: unknown) => {
			this.emit({ type: "ui.notify", level: "error", message: errorMessage(error) });
		});
	}

	/** Reload only between turns, serialized with changes to the thread's other settings. */
	private reloadThread(): Promise<void> {
		this.reloadForLimit = false;
		return this.changeSettings(() => this.resumeWithConfig());
	}

	private async ensureThreadConfig(): Promise<void> {
		await this.settingsChange;
		this.requireWritable();
		if (
			this.archiveState === "restored" ||
			this.loadedLimit !== this.contextLimit ||
			this.loadedWindow !== this.requestedWindow ||
			(this.groupProvider && this.loadedGeneration !== this.host.configGeneration())
		)
			await this.reloadThread();
	}

	private async resumeWithConfig(): Promise<void> {
		this.requireWritable();
		// The thread may have been archived outside Pier while this was a read-only view.
		if (!this.lock) this.acquireLock(`codex-thread:${this.threadId}`);
		const server = this.host.server();
		const threadId = this.threadId;
		const generation = this.host.configGeneration();
		// Resolve credentials before unsubscribing so an unavailable group leaves the thread intact.
		const overrides = await this.host.groupOverrides(this.groupProvider);
		// A new Codex thread gets its rollout on its first turn. Confirm its current
		// (empty) section to persist it before unsubscribing, keeping the same id and title.
		// The first prompt may already be visible in Pier without a Codex turn id.
		if (this.path && !existsSync(this.path) && !this.turnIds().length) {
			await server.request("thread/section/move", { threadId, sectionId: null });
		}
		const policy = codexPolicy(this.options.workspace().policy);
		const params = {
			threadId,
			cwd: this.workspacePath,
			approvalPolicy: policy.approvalPolicy,
			sandbox: policy.sandbox,
			excludeTurns: true,
		};
		const limit = this.contextLimit;
		const window = this.requestedWindow;
		// thread/unarchive moves the file back but leaves the thread unloaded.
		const restored = this.archiveState === "restored";
		try {
			if (!restored) {
				const left = await server.request<Json>("thread/unsubscribe", { threadId });
				if (left?.status !== "notLoaded") {
					// The connection that just unsubscribed may receive no thread/closed notification.
					const deadline = Date.now() + UNLOAD_TIMEOUT_MS;
					while (await this.threadIsLoaded(server)) {
						if (Date.now() >= deadline) throw new Error("Codex 线程仍被占用，未能重新加载窗口");
						await delay(50);
					}
				}
			}
			const response = await server.request<Json>("thread/resume", {
				...params,
				...codexContextConfig(limit, window, overrides),
			});
			if (restored) {
				this.archiveState = "loaded";
				const tier = response.serviceTier;
				if (tier === null || typeof tier === "string") this.updateServiceTier(tier);
			}
			this.loadedGeneration = generation;
			this.loadedLimit = limit;
			this.loadedWindow = window;
		} catch (error) {
			if (restored) throw error;
			// A failed override must leave the original conversation usable with its last accepted settings.
			await server.request("thread/resume", {
				...params,
				...codexContextConfig(this.loadedLimit, this.loadedWindow, overrides),
			});
			throw new PierProtocolError("CONFLICT", `Codex 未能应用会话设置：${errorMessage(error)}`);
		}
	}

	private async threadIsLoaded(server: CodexAppServer): Promise<boolean> {
		let cursor: string | null = null;
		do {
			const page: { data: string[]; nextCursor?: string | null } = await server.request("thread/loaded/list", {
				cursor,
				limit: 100,
			});
			if (page.data.includes(this.threadId)) return true;
			cursor = page.nextCursor ?? null;
		} while (cursor);
		return false;
	}

	override forkPoints(): Array<{ entryId: string; text: string }> {
		return this.transcript.messages
			.filter((m): m is UserMessage => m.role === "user" && typeof m.entryId === "string" && m.entryId !== "")
			.map((m) => ({ entryId: m.entryId as string, text: userContentText(m.content) }));
	}

	/** Turn ids in order, for forking. */
	turnIds(): string[] {
		return this.forkPoints().map((p) => p.entryId);
	}

	/**
	 * Codex replaces the thread's stored history with the turns before the message's turn
	 * (`thread/revert`, which needs a thread with paginated history) and continues from there.
	 * Files the dropped turns changed stay as they are.
	 */
	protected override async rewindTo(entryId: string): Promise<void> {
		await this.ensureThreadConfig();
		if (!this.turnIds().includes(entryId)) {
			throw new PierProtocolError("BAD_REQUEST", "Invalid entry ID for rewinding");
		}
		const before = this.totalUsage;
		try {
			await this.host.server().request("thread/revert", { threadId: this.threadId, beforeTurnId: entryId });
		} catch (error) {
			throw new PierProtocolError("CONFLICT", `Codex could not go back in this thread: ${errorMessage(error)}`);
		}
		const turns = await this.host.turns(this.threadId);
		this.transcript.load(convertTurns(turns));
		// Keep a new usage report that arrived during revert, never the counters of removed turns.
		if (this.totalUsage === before) {
			this.totalUsage = undefined;
			this.contextTokens = undefined;
		}
		this.turnOutput = undefined;
		// Forget the sub-agents the dropped turns started.
		const stored = storedSubagents(turns);
		const kept = new Set(stored.map((subagent) => subagent.id));
		for (const [threadId, child] of this.children) {
			if (kept.has(threadId)) continue;
			child.unadopt?.();
			this.children.delete(threadId);
		}
		this.subagents.load(stored.map((subagent) => this.subagents.get(subagent.id) ?? subagent));
	}

	protected async disposeRuntime(): Promise<void> {
		clearTimeout(this.refreshTimer);
		if (this.reader) await this.settingsChange;
		this.cancelIdleCheck();
		this.commandOutput.clear();
		this.releaseTurnEndWaiters();
		this.offNotifications?.();
		this.offExit?.();
		this.unregister?.();
		for (const child of this.children.values()) child.unadopt?.();
		this.children.clear();
		const waiters = this.compactWaiters;
		this.compactWaiters = [];
		for (const resolve of waiters) resolve();
		const server = this.host.server();
		if (this.running && this.turnId) {
			await server.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }).catch(() => undefined);
		}
		if (server.running && !this.reader) {
			await server.request("thread/unsubscribe", { threadId: this.threadId }).catch(() => undefined);
		}
	}
}
