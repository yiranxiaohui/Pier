import { randomUUID } from "node:crypto";
import {
	type AgentRuntimeCapabilities,
	type AgentRuntimeId,
	type CodexSpeed,
	type EventFrame,
	formatHandoffPrompt,
	type HandoffBlock,
	type HandoffSource,
	handoffDisplayText,
	type ImageInput,
	type KnownMessages,
	type ModelInfo,
	messageFingerprint,
	PierProtocolError,
	type PierSessionEvent,
	type ProgressEntry,
	type ProgressSettings,
	type QueueState,
	type SessionCommandInfo,
	type SessionContextInfo,
	type SessionImage,
	type SessionProgressState,
	type SessionRunState,
	type SessionSnapshot,
	type SessionSummary,
	type StreamingBehavior,
	type SubscribeResult,
	type ThinkingLevel,
	type TranscriptPage,
	transcriptUsage,
	type UiResponse,
	type WireEvent,
	type WorkspaceInfo,
	withoutThinkingTags,
} from "@pier/protocol";
import { evaluateToolCall } from "./approval/policy.ts";
import { clientEvent, clientMessage, clientMessages } from "./client-messages.ts";
import type { ConnectionKind } from "./connection.ts";
import { DEFAULT_EVENT_LOG_CAPACITY, EventLog } from "./event-log.ts";
import { truncateInput } from "./pi/approval-extension.ts";
import type { ProgressStore } from "./progress-store.ts";
import { type ProgressRequest, parseProgress, progressRequest } from "./runtimes/progress.ts";
import { cleanSuggestion } from "./runtimes/prompt-suggestion.ts";
import { type SubagentRuntimeHooks, SubagentTracker, type SubagentTranscript } from "./runtimes/subagents.ts";
import { SessionLock } from "./session-lock.ts";
import { TranscriptImages, transcriptPageStart, transcriptTailStart } from "./transcript-view.ts";
import { UiBridge } from "./ui-bridge.ts";

export interface SessionSubscriber {
	readonly connectionId: string;
	readonly kind?: ConnectionKind;
	/** Whether it takes larger transcript images as references (`host.hello` `imageRefs`, 1.85). */
	readonly imageRefs?: boolean;
	send(frame: EventFrame): void;
}

/** Limit a remote catch-up burst before compression. A snapshot sends finished tools only
 * once and can reuse the client's known transcript prefix and requested window. */
const MAX_REPLAY_BYTES = 4 * 1024 * 1024;

/** How a client gets a session's transcript (1.85). */
export interface TranscriptView {
	/** Prefix already delivered on this subscription and verified unchanged on refresh. */
	unchangedPrefix?: number;
	/** Recent messages a snapshot needs at least; the ones before are left out (`omittedMessages`). */
	tail?: number;
	/** Larger images as references (`ImageRef`). */
	imageRefs?: boolean;
}

/**
 * Smallest context limit (1.64) of most runtimes: below it the system prompt, tools and the recent
 * conversation kept by a compaction leave too little room, and every turn would compact again.
 */
export const MIN_CONTEXT_LIMIT = 64_000;

interface SubscriberEntry {
	subscriber: SessionSubscriber;
	/** Until `start()` runs, live frames are buffered so they follow the replay/snapshot. */
	ready: boolean;
	buffer: EventFrame[];
	/** The subscription's `tail` (1.85), for snapshots sent to it later. */
	tail?: number;
}

export interface PendingSubscription {
	result: SubscribeResult;
	/** Send the replay (or snapshot) followed by buffered live events. Call after the response is sent. */
	start(): void;
}

/** Options every runtime's sessions share (see {@link ManagedSession}). */
export interface ManagedSessionOptions {
	accountId?: string;
	accountName?: () => string | undefined;
	workspace: () => WorkspaceInfo;
	locksDir: string;
	uiTimeoutMs?: number;
	eventLogCapacity?: number;
	/** Called after the runtime replaced the underlying session (pi extension commands: new/fork/switch). */
	onReplaced?: (session: ManagedSession, previousId: string) => void;
	/** Called when the run state or the number of pending UI requests changes. */
	onActivity?: (session: ManagedSession) => void;
	/** Whether a session id is archived (`session.archive`). */
	isArchived?: (sessionId: string) => boolean;
	/** Context limit the session starts with (`contextLimit.set`, 1.64). */
	contextLimit?: number;
	contextWindow?: number;
	/** Move a session file to Pier's trash, as `session.delete` does; returns where it went. */
	trashFile?: (file: string) => string;
	/** Whether to predict the user's next prompt after each reply (`suggestions.set`, 1.76); off without it. */
	promptSuggestions?: () => boolean;
	/** Whether and how often to write progress updates (`progress.set`, 1.78); none without it. */
	progressSettings?: () => ProgressSettings;
	/** Where progress updates are kept (1.78); none without it. */
	progressStore?: ProgressStore;
}

/**
 * Agent steps a progress update covers at least when a run ends before the next update is due
 * (`everySteps`): a short reply waits for the next one.
 */
export const MIN_PROGRESS_STEPS_AT_RUN_END = 3;

/** Summary fields a runtime reports about its session; the base class adds the live state. */
export interface SessionDescription {
	/** Native archive state takes precedence over legacy Pier markers. */
	archived?: boolean;
	path?: string;
	name?: string;
	cwd: string;
	createdAt: string;
	messageCount: number;
	firstMessage: string;
	parentSessionPath?: string;
}

/** Transcript and model state for a snapshot; the base class adds UI and log state. */
export interface SessionContent {
	messages: unknown[];
	streamingMessage?: unknown;
	pendingToolCalls: string[];
	model?: ModelInfo;
	contextInfo?: SessionContextInfo;
	thinkingLevel: ThinkingLevel;
	speed?: CodexSpeed;
	errorMessage?: string;
}

export interface ToolApprovalRequest {
	/** pi tool name (`bash`, `edit`, ...) or the runtime's own name for other tools. */
	toolName: string;
	toolCallId: string;
	input: Record<string, unknown>;
	/**
	 * Set when the runtime itself decided to ask (Codex approvals, Claude Code permission
	 * prompts for tools Pier's policy does not govern): Pier then asks unless the policy is
	 * `auto` or the user allowed such calls for the session.
	 */
	runtimeAsked?: { reason: string; summary?: string; severity?: "normal" | "high" };
}

export type ToolApproval =
	| {
			allowed: true /** `session`: the user allowed such calls for the rest of the session. */;
			scope: "policy" | "once" | "session";
	  }
	| { allowed: false; reason: string };

/**
 * One active session held by the host, independent of the agent runtime that runs it: owns
 * the event log, the UI bridge, per-session approval allowances, the session lock and the
 * subscriber set. Runtimes subclass it and translate their events into the pi-shaped wire
 * events clients render (see `docs/protocol.md`).
 */
export abstract class ManagedSession {
	abstract readonly runtimeId: AgentRuntimeId;
	abstract readonly capabilities: AgentRuntimeCapabilities;
	readonly bridge: UiBridge;
	readonly allowances = new Set<string>();
	protected log: EventLog<WireEvent>;
	private readonly subscribers = new Map<string, SubscriberEntry>();
	protected lock: SessionLock | undefined;
	private runState: SessionRunState = "idle";
	protected disposed = false;
	/** Subagents the session's agent started (1.54). */
	protected readonly subagents: SubagentTracker;
	/** The session's context limit in tokens (`contextLimit.set`, 1.64); the model's window without one. */
	protected contextLimit: number | undefined;
	protected requestedWindow: number | undefined;
	private contextChange: Promise<unknown> = Promise.resolve();
	/** The predicted next prompt (`session.suggestion`, 1.76). */
	private suggestion: string | undefined;
	/** The prediction in progress, if any: aborted when it is no longer wanted. */
	private predicting: AbortController | undefined;
	/** Agent steps (model replies) since the last progress update (1.78). */
	private progressSteps = 0;
	/** The session the progress fields count for: pi's `/new` and `/fork` put another one in its place. */
	private progressFor: string | undefined;
	/** The progress update being written, if any. */
	private progressWriting: AbortController | undefined;
	/** Why the last progress update could not be written. */
	private progressError: string | undefined;
	/** The record `session.handoff` (1.81) puts in front of the first message, until it is sent. */
	private handoff: { source: HandoffSource; block: HandoffBlock } | undefined;
	/** Images of the transcript for clients that take them by reference (1.85). */
	private readonly images = new TranscriptImages();
	lastActivity = Date.now();

	protected constructor(protected readonly options: ManagedSessionOptions) {
		this.contextLimit = options.contextLimit;
		this.requestedWindow = options.contextWindow;
		this.log = new EventLog(options.eventLogCapacity ?? DEFAULT_EVENT_LOG_CAPACITY);
		this.subagents = new SubagentTracker(
			(event) => this.emit(event),
			() => this.subagentHooks(),
		);
		this.bridge = new UiBridge({
			sessionId: () => this.id,
			emit: (event) => {
				this.emit(event);
				if (event.type === "ui.request" || event.type === "ui.resolved") this.options.onActivity?.(this);
			},
			...(options.uiTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.uiTimeoutMs }),
		});
	}

	abstract get id(): string;

	/** File the session is stored in, if any (used for locking and to match session list entries). */
	abstract get sessionFile(): string | undefined;

	get accountId() {
		return this.options.accountId;
	}

	get workspaceId(): string {
		return this.options.workspace().id;
	}

	get workspacePath(): string {
		return this.options.workspace().path;
	}

	get epoch(): string {
		return this.log.epoch;
	}

	get currentSeq(): number {
		return this.log.currentSeq;
	}

	get state(): SessionRunState {
		return this.runState;
	}

	get subscriberCount(): number {
		return this.subscribers.size;
	}

	/** The native runtime lets Pier read the session, but another client holds its writer. */
	get externalWriter(): boolean {
		return false;
	}

	/** Whether the session must stay loaded (running work or waiting for a UI answer). */
	get busy(): boolean {
		return this.runState !== "idle" || this.bridge.pendingRequests.length > 0;
	}

	/** The session whose record waits for this session's next message (`session.handoff`, 1.81). */
	get pendingHandoff(): HandoffSource | undefined {
		return this.handoff?.source;
	}

	/** Put `block` in front of the next message (`session.handoff`, 1.81); undefined drops it. */
	setPendingHandoff(source: HandoffSource, block: HandoffBlock): void;
	setPendingHandoff(source: undefined): void;
	setPendingHandoff(source: HandoffSource | undefined, block?: HandoffBlock): void {
		this.handoff = source && block ? { source, block } : undefined;
	}

	/**
	 * The text to send for a prompt: with the pending handoff record in front (1.81), which `sent`
	 * then drops. Slash commands go as they are and leave the record for the next message.
	 */
	withPendingHandoff(text: string): { text: string; sent: () => void } {
		const pending = this.handoff;
		if (!pending || text.trimStart().startsWith("/")) return { text, sent: () => {} };
		return {
			text: formatHandoffPrompt(pending.block, text),
			sent: () => {
				if (this.handoff === pending) this.handoff = undefined;
			},
		};
	}

	protected acquireLock(file: string | undefined): void {
		this.lock?.release();
		this.lock = file ? SessionLock.acquire(this.options.locksDir, file) : undefined;
	}

	protected releaseLock(): void {
		this.lock?.release();
		this.lock = undefined;
	}

	/** Start a fresh event log (after the runtime replaced the session). */
	protected resetLog(): void {
		this.log = new EventLog(this.options.eventLogCapacity ?? DEFAULT_EVENT_LOG_CAPACITY);
	}

	/** Send a fresh snapshot to every subscriber (after the runtime replaced the session). */
	protected sendSnapshotToAll(unchangedPrefix = 0): void {
		for (const entry of this.subscribers.values()) {
			const view = this.viewOf(entry);
			// A paged client may have scrolled up. Keep the pages it has already read.
			if (entry.ready && entry.tail && unchangedPrefix) view.unchangedPrefix = unchangedPrefix;
			const snapshot = this.snapshot(undefined, view);
			this.deliver(entry, { type: "evt", sessionId: this.id, event: { type: "session.snapshot", snapshot } });
		}
	}

	private viewOf(entry: SubscriberEntry): TranscriptView {
		return {
			...(entry.tail ? { tail: entry.tail } : {}),
			...(entry.subscriber.imageRefs ? { imageRefs: true } : {}),
		};
	}

	protected setRunState(next: SessionRunState): void {
		if (next === this.runState) return;
		this.runState = next;
		this.emit({ type: "session.status", state: next });
		// A new run makes the prediction about the last one stale.
		if (next !== "idle") this.clearSuggestion();
		this.options.onActivity?.(this);
	}

	// ---------------------------------------------------------------- prompt suggestions (1.76)

	/** Whether the user wants the next prompt predicted (`suggestions.set`). */
	protected get suggestionsEnabled(): boolean {
		return this.options.promptSuggestions?.() ?? false;
	}

	/**
	 * Predict the next prompt with `predict`, which resolves to the model's answer (or undefined):
	 * replaces an earlier prediction, and is dropped when a run starts or the session closes first.
	 * Errors are the runtime's to report; the session just shows no suggestion.
	 */
	protected suggestNext(predict: (signal: AbortSignal) => Promise<string | undefined>): void {
		if (!this.suggestionsEnabled || this.disposed || this.runState !== "idle") return;
		this.clearSuggestion();
		const abort = new AbortController();
		this.predicting = abort;
		void predict(abort.signal)
			.then((text) => {
				if (this.predicting === abort && !abort.signal.aborted) this.offerSuggestion(text);
			})
			.catch(() => undefined)
			.finally(() => {
				if (this.predicting === abort) this.predicting = undefined;
			});
	}

	/** Show a predicted next prompt, unless a run started meanwhile or suggestions are off. */
	protected offerSuggestion(text: string | undefined): void {
		const suggestion = cleanSuggestion(text);
		if (!suggestion || !this.suggestionsEnabled || this.disposed || this.runState !== "idle") return;
		if (suggestion === this.suggestion) return;
		this.suggestion = suggestion;
		this.emit({ type: "session.suggestion", text: suggestion });
	}

	/** Drop the current suggestion and stop a prediction in progress. */
	protected clearSuggestion(): void {
		const predicting = this.predicting;
		this.predicting = undefined;
		predicting?.abort();
		if (this.suggestion === undefined) return;
		this.suggestion = undefined;
		this.emit({ type: "session.suggestion" });
	}

	/** The prompt suggestion setting changed (`suggestions.set`). */
	promptSuggestionsChanged(enabled: boolean): void {
		if (!enabled) this.clearSuggestion();
	}

	// ---------------------------------------------------------------- progress updates (1.78)

	/**
	 * Ask the runtime's model to write a progress update and resolve to its answer. Runtimes that
	 * support progress updates (`capabilities.progress`) ask apart from the session: no turn of its
	 * own, no tools, nothing written to the session.
	 */
	protected summarizeProgress(_request: ProgressRequest, _signal: AbortSignal): Promise<string | undefined> {
		return Promise.reject(this.unsupported("progress updates"));
	}

	/** The session's progress updates: how many, and whether one is being written (`session.progress`). */
	progressState(): SessionProgressState {
		return {
			count: this.options.progressStore?.state(this.id).count ?? 0,
			...(this.progressWriting ? { writing: true } : {}),
			...(this.progressError ? { error: this.progressError } : {}),
		};
	}

	private emitProgress(entry?: ProgressEntry): void {
		this.emit({ type: "session.progress", progress: this.progressState(), ...(entry ? { entry } : {}) });
	}

	/**
	 * Count the agent's steps (its model replies): every `everySteps` of them a progress update is
	 * written, and when a run ends after a few more.
	 */
	private countProgress(event: WireEvent | PierSessionEvent): void {
		if (event.type !== "message_end" && event.type !== "agent_settled") return;
		if (this.progressFor !== this.id) {
			// Another session took this one's place (pi's `/new`, `/fork`): it starts from nothing.
			this.progressFor = this.id;
			this.progressSteps = 0;
			this.progressError = undefined;
		}
		const settings = this.options.progressSettings?.();
		if (!settings) return;
		let due: number;
		if (event.type === "message_end") {
			if ((event as { message?: { role?: unknown } }).message?.role !== "assistant") return;
			this.progressSteps++;
			due = settings.everySteps;
		} else {
			due = Math.min(MIN_PROGRESS_STEPS_AT_RUN_END, settings.everySteps);
		}
		// Once the event is handled; the steps are counted again then, as an update may have ended meanwhile.
		if (this.progressSteps >= due) queueMicrotask(() => void this.writeProgress(due));
	}

	/**
	 * Write a progress update about the conversation since the last one, in the background, when
	 * at least `due` steps were taken since, unless progress updates are off or one is being
	 * written. A failure is reported in the session's progress state and tried again after as many
	 * steps as usual.
	 */
	private async writeProgress(due: number): Promise<void> {
		const store = this.options.progressStore;
		const settings = this.options.progressSettings?.();
		if (!store || !settings?.enabled || !this.capabilities.progress || this.disposed || this.progressWriting) return;
		if (this.progressSteps < due) return;
		const sessionId = this.id;
		const steps = this.progressSteps;
		const { latest, until } = store.state(sessionId);
		const request = progressRequest(this.content().messages, until, latest);
		if (!request) {
			this.progressSteps = 0;
			return;
		}
		const abort = new AbortController();
		this.progressWriting = abort;
		this.progressError = undefined;
		this.emitProgress();
		let entry: ProgressEntry | undefined;
		try {
			const update = parseProgress(await this.summarizeProgress(request, abort.signal));
			if (abort.signal.aborted) return;
			if (!update) throw new Error("The model's answer has no progress update");
			entry = { id: randomUUID(), createdAt: new Date().toISOString(), ...update, steps };
			store.append(sessionId, entry, request.until);
			this.progressSteps = Math.max(0, this.progressSteps - steps);
		} catch (error) {
			if (abort.signal.aborted) return;
			this.progressError = errorMessage(error);
			this.progressSteps = 0;
		} finally {
			if (this.progressWriting === abort) {
				this.progressWriting = undefined;
				if (!abort.signal.aborted && sessionId === this.id) this.emitProgress(entry);
			}
		}
	}

	/** Stop writing a progress update (the setting went off, the session closes). */
	private stopProgress(): void {
		const writing = this.progressWriting;
		this.progressWriting = undefined;
		writing?.abort();
	}

	/** The progress update settings changed (`progress.set`): turning them off stops an update being written. */
	progressSettingsChanged(settings: ProgressSettings): void {
		if (settings.enabled || (!this.progressWriting && !this.progressError)) return;
		this.stopProgress();
		this.progressError = undefined;
		this.emitProgress();
	}

	/** Append an event to the log and fan it out to subscribers. */
	protected emit(event: WireEvent | PierSessionEvent, sessionId: string = this.id): void {
		if (this.disposed) return;
		const entry = this.log.append(clientEvent(event as WireEvent));
		const frame: EventFrame = { type: "evt", sessionId, seq: entry.seq, event: entry.event };
		for (const subscriber of this.subscribers.values()) this.deliver(subscriber, frame);
		if (sessionId === this.id) this.countProgress(event);
	}

	private deliver(entry: SubscriberEntry, frame: EventFrame): void {
		if (entry.ready) this.send(entry, frame);
		else entry.buffer.push(frame);
	}

	/** Send a frame to a subscriber, in the form it takes the transcript's images. */
	private send(entry: SubscriberEntry, frame: EventFrame): void {
		if (!entry.subscriber.imageRefs) {
			entry.subscriber.send(frame);
			return;
		}
		const event = this.images.event(frame.event as WireEvent);
		entry.subscriber.send(event === frame.event ? frame : { ...frame, event });
	}

	/** A tool update replaces the previous partialResult, unlike a text delta. Work backwards
	 * so an interleaved command keeps its own latest preview, and a completed one needs none. */
	private replaySince(subscriber: SessionSubscriber, sinceSeq: number): EventFrame[] | undefined {
		const missed = this.log.since(sinceSeq);
		if (!missed) return;
		const covered = new Set<string>();
		const frames: EventFrame[] = [];
		let remaining = MAX_REPLAY_BYTES;
		for (const { seq, event } of missed.reverse()) {
			const id = event.toolCallId;
			if (typeof id === "string" && id) {
				if (event.type === "tool_execution_start") covered.delete(id);
				if (event.type === "tool_execution_update" && covered.has(id)) continue;
				if (event.type === "tool_execution_update" || event.type === "tool_execution_end") covered.add(id);
			}
			const frame: EventFrame = {
				type: "evt",
				sessionId: this.id,
				seq,
				event: subscriber.imageRefs ? this.images.event(event) : event,
			};
			if (subscriber.kind === "remote") {
				remaining -= Buffer.byteLength(JSON.stringify(frame));
				if (remaining < 0) return;
			}
			frames.push(frame);
		}
		return frames.reverse();
	}

	/**
	 * Subscribe a connection: replay what it missed when `sinceSeq` / `epoch` allow it, otherwise
	 * send a snapshot (without the transcript prefix it already has, when `known` matches; with only
	 * the last messages when the transcript is longer than `tail`).
	 */
	subscribe(
		subscriber: SessionSubscriber,
		sinceSeq?: number,
		epoch?: string,
		known?: KnownMessages,
		tail?: number,
	): PendingSubscription {
		this.lastActivity = Date.now();
		const entry: SubscriberEntry = { subscriber, ready: false, buffer: [], ...(tail ? { tail } : {}) };
		this.subscribers.set(subscriber.connectionId, entry);
		const replay =
			sinceSeq !== undefined && epoch === this.log.epoch ? this.replaySince(subscriber, sinceSeq) : undefined;
		const replayEpoch = this.log.epoch;
		const result: SubscribeResult = {
			mode: replay ? "replay" : "snapshot",
			currentSeq: this.log.currentSeq,
			epoch: this.log.epoch,
		};
		const start = () => {
			if (this.subscribers.get(subscriber.connectionId) !== entry || entry.ready) return;
			let buffered = entry.buffer;
			if (replay && replayEpoch === this.log.epoch) {
				for (const frame of replay) subscriber.send(frame);
			} else {
				// The snapshot already reflects every logged event up to its seq.
				const snapshot = this.snapshot(known, this.viewOf(entry));
				subscriber.send({ type: "evt", sessionId: this.id, event: { type: "session.snapshot", snapshot } });
				buffered = buffered.filter((f) => f.seq === undefined || f.seq > snapshot.seq || f.sessionId !== this.id);
			}
			entry.ready = true;
			entry.buffer = [];
			for (const frame of buffered) this.send(entry, frame);
		};
		return { result, start };
	}

	unsubscribe(connectionId: string): boolean {
		this.lastActivity = Date.now();
		return this.subscribers.delete(connectionId);
	}

	protected abstract describe(): SessionDescription;

	protected abstract content(): SessionContent;

	summary(): SessionSummary {
		const d = this.describe();
		return {
			id: this.id,
			workspaceId: this.workspaceId,
			...(d.path ? { path: d.path } : {}),
			...(d.name ? { name: d.name } : {}),
			cwd: d.cwd,
			createdAt: d.createdAt,
			modifiedAt: new Date(this.lastActivity).toISOString(),
			messageCount: d.messageCount,
			firstMessage: handoffDisplayText(d.firstMessage),
			...(d.parentSessionPath ? { parentSessionPath: d.parentSessionPath } : {}),
			active: true,
			state: this.runState,
			pendingUi: this.bridge.pendingRequests.length,
			...((d.archived ?? this.options.isArchived?.(this.id)) ? { archived: true } : {}),
			...(this.externalWriter ? { externalWriter: true } : {}),
			runtime: this.runtimeId,
			...(this.accountId ? { accountId: this.accountId, accountName: this.options.accountName?.() } : {}),
			...(this.handoff ? { pendingHandoff: this.handoff.source } : {}),
		};
	}

	/**
	 * Everything needed to render the session; without the first messages when `known` matches them
	 * or the transcript is longer than `view.tail`. Messages leave out provider data clients never
	 * use (`clientMessage`), here and in events alike, and carry larger images as references for
	 * `view.imageRefs`.
	 */
	snapshot(known?: KnownMessages, view: TranscriptView = {}): SessionSnapshot {
		const c = this.content();
		const messages = clientMessages(c.messages);
		// Only the messages that go out (and the one `known` names) get their images converted.
		const form = (message: unknown) => (view.imageRefs ? this.images.value(message) : message);
		// The prefix the client has (1.27), as `knownPrefix` checks it.
		const last = known && known.count >= 1 && known.count <= messages.length ? messages[known.count - 1] : undefined;
		const from =
			view.unchangedPrefix ??
			(known && last !== undefined && messageFingerprint(form(last)) === known.fingerprint ? known.count : 0);
		// A client far behind gets the tail rather than everything it missed.
		const start = view.tail ? transcriptTailStart(messages, view.tail) : 0;
		const omitted = start > from ? start : 0;
		const progress = this.progressState();
		const streaming = c.streamingMessage ? clientMessage(c.streamingMessage) : undefined;
		return {
			session: this.summary(),
			seq: this.log.currentSeq,
			epoch: this.log.epoch,
			messages: (omitted || from ? messages.slice(omitted || from) : messages).map(form),
			...(omitted
				? { omittedMessages: omitted, omittedUsage: transcriptUsage(messages.slice(0, omitted)) }
				: from
					? { messagesFrom: from }
					: {}),
			...(streaming ? { streamingMessage: form(streaming) } : {}),
			pendingToolCalls: c.pendingToolCalls,
			pendingUi: this.bridge.pendingRequests,
			queue: this.queue(),
			...(c.model ? { model: c.model } : {}),
			...(c.contextInfo ? { contextInfo: c.contextInfo } : {}),
			thinkingLevel: c.thinkingLevel,
			...(c.speed ? { speed: c.speed, fastMode: c.speed !== "standard" } : {}),
			...(this.suggestion !== undefined ? { suggestion: this.suggestion } : {}),
			...(progress.count || progress.writing || progress.error ? { progress } : {}),
			statuses: Object.fromEntries(this.bridge.statuses),
			widgets: Object.fromEntries(this.bridge.widgets),
			...(this.bridge.title ? { title: this.bridge.title } : {}),
			...(c.errorMessage ? { errorMessage: c.errorMessage } : {}),
			capabilities: this.capabilities,
			...(this.subagents.size ? { subagents: this.subagents.list() } : {}),
		};
	}

	/**
	 * Messages before index `before` of the transcript (`session.messages`, 1.85), for a client whose
	 * snapshot left them out. `fingerprint` is that of the message at `before` as the client has it;
	 * when the transcript no longer has that message there, it changed since (`CONFLICT`).
	 */
	messagesBefore(before: number, limit: number, fingerprint?: string, imageRefs?: boolean): TranscriptPage {
		this.lastActivity = Date.now();
		const messages = clientMessages(this.content().messages);
		const form = (message: unknown) => (imageRefs ? this.images.value(message) : message);
		const at = messages[before];
		if (
			before > messages.length ||
			(fingerprint !== undefined && (at === undefined || messageFingerprint(form(at)) !== fingerprint))
		) {
			throw new PierProtocolError("CONFLICT", "The session's conversation changed; load it again");
		}
		const start = transcriptPageStart(messages, before, limit);
		return {
			messages: messages.slice(start, before).map(form),
			start,
			...(start ? { omittedUsage: transcriptUsage(messages.slice(0, start)) } : {}),
		};
	}

	/** An image a message carries as a reference (`session.image`, 1.85). */
	image(ref: string): SessionImage {
		this.lastActivity = Date.now();
		const c = this.content();
		const image = this.images.get(ref, c.streamingMessage ? [...c.messages, c.streamingMessage] : c.messages);
		if (!image) throw new PierProtocolError("NOT_FOUND", "The image is no longer in this session");
		return image;
	}

	/** The current model and thinking level (`model.list` with a session). */
	modelState(): { model?: ModelInfo; thinkingLevel: ThinkingLevel } {
		const c = this.content();
		return c.model ? { model: c.model, thinkingLevel: c.thinkingLevel } : { thinkingLevel: c.thinkingLevel };
	}

	protected unsupported(what: string): PierProtocolError {
		return new PierProtocolError("UNSUPPORTED", `${runtimeName(this.runtimeId)} sessions do not support ${what}`);
	}

	/**
	 * Decide a tool call with the workspace's approval policy, asking the user through the UI
	 * bridge when needed (runtimes other than pi; pi uses the `pier-approval` extension).
	 */
	protected async approveToolCall(call: ToolApprovalRequest, signal?: AbortSignal): Promise<ToolApproval> {
		const workspace = this.options.workspace();
		const verdict = evaluateToolCall(
			{ toolName: call.toolName, input: call.input },
			{ policy: workspace.policy, workspacePath: workspace.path, allowances: this.allowances },
		);
		let ask: Exclude<typeof verdict, { action: "allow" }>;
		if (verdict.action === "allow") {
			// Tools the policy governs follow it; others the runtime asked about need an answer.
			const governed = verdict.reason !== "tool not governed by policy";
			if (!call.runtimeAsked || governed || workspace.policy === "auto") return { allowed: true, scope: "policy" };
			const sessionKey = `${call.toolName}:runtime`;
			if (this.allowances.has(sessionKey)) return { allowed: true, scope: "policy" };
			ask = {
				action: "ask",
				reason: call.runtimeAsked.reason,
				severity: call.runtimeAsked.severity ?? "normal",
				summary: call.runtimeAsked.summary ?? call.toolName,
				sessionKey,
				sessionScope: `${call.toolName} calls`,
			};
		} else {
			ask = call.runtimeAsked ? { ...verdict, reason: `${call.runtimeAsked.reason} (${verdict.reason})` } : verdict;
		}
		const response = await this.bridge.request(
			{
				kind: "approval",
				title: `Allow ${call.toolName}?`,
				message: ask.reason,
				approval: {
					toolName: call.toolName,
					toolCallId: call.toolCallId,
					summary: ask.summary,
					input: truncateInput(call.input),
					reason: ask.reason,
					severity: ask.severity,
					sessionAllowable: ask.sessionKey !== undefined,
					...(ask.sessionScope ? { sessionScope: ask.sessionScope } : {}),
				},
			},
			signal ? { signal } : {},
		);
		if (!response)
			return { allowed: false, reason: "The user did not approve this tool call (no answer or timed out)." };
		if (response.decision === "allow_once") return { allowed: true, scope: "once" };
		if (response.decision === "allow_session" && ask.sessionKey) {
			this.allowances.add(ask.sessionKey);
			return { allowed: true, scope: "session" };
		}
		const reason = response.reason?.trim();
		return { allowed: false, reason: reason ? `Denied by the user: ${reason}` : "Denied by the user." };
	}

	abstract queue(): QueueState;

	/** Start a prompt. Resolves once the runtime accepted it (the run continues in the background). */
	abstract prompt(text: string, images?: ImageInput[], streamingBehavior?: StreamingBehavior): Promise<void>;

	abstract steer(text: string, images?: ImageInput[]): Promise<QueueState>;

	abstract followUp(text: string, images?: ImageInput[]): Promise<QueueState>;

	abstract abort(): Promise<void>;

	compact(_instructions?: string): Promise<{ summary: string; tokensBefore: number }> {
		return Promise.reject(this.unsupported("compaction"));
	}

	abstract rename(name: string): SessionSummary | Promise<SessionSummary>;

	abstract setModel(provider: string, modelId: string, persist: boolean): Promise<ModelInfo>;

	/** Re-resolve the current model after the model catalog changed. */
	refreshModel(): void {}

	abstract setThinking(level: ThinkingLevel, persist: boolean): string | Promise<string>;

	setSpeed(_speed?: CodexSpeed): Promise<CodexSpeed> {
		return Promise.reject(this.unsupported("Fast mode"));
	}

	/** The session's context limit (1.64), or `undefined` when it follows the model's window. */
	get limit(): number | undefined {
		return this.contextLimit;
	}

	/**
	 * Limit the session's context (`contextLimit.set`, 1.64): the runtime compacts the conversation
	 * before it grows past `limit` tokens; `undefined` follows the model's window again. Clients learn
	 * the new state from a `session.model` event.
	 */
	async setContextLimit(limit: number | undefined): Promise<SessionContextInfo> {
		const support = this.capabilities.contextLimit;
		if (!support) throw this.unsupported("context limits");
		if (limit !== undefined && limit < support.min) {
			throw new PierProtocolError(
				"BAD_REQUEST",
				`${runtimeName(this.runtimeId)} needs a context limit of at least ${support.min} tokens`,
			);
		}
		return this.changeContext(() => this.updateContext(limit, this.requestedWindow));
	}

	get windowOverride(): number | undefined {
		return this.requestedWindow;
	}

	setContextWindow(window: number | undefined): Promise<SessionContextInfo> {
		const support = this.capabilities.sessionContextWindow;
		if (!support) throw this.unsupported("session model windows");
		if (window !== undefined && Array.isArray(support) && !support.includes(window)) {
			throw new PierProtocolError("BAD_REQUEST", `此运行时支持的模型窗口为 ${support.join("、")} tokens`);
		}
		// A native window replaces this session's old Pier compaction limit, including on reset.
		return this.changeContext(() => this.updateContext(undefined, window));
	}

	private changeContext(apply: () => Promise<SessionContextInfo>): Promise<SessionContextInfo> {
		const change = this.contextChange.then(apply);
		this.contextChange = change.catch(() => {});
		return change;
	}

	private async updateContext(limit: number | undefined, window: number | undefined): Promise<SessionContextInfo> {
		this.lastActivity = Date.now();
		const previousWindow = this.requestedWindow;
		const previous = this.contextLimit;
		if (limit !== previous || window !== previousWindow) {
			this.contextLimit = limit;
			this.requestedWindow = window;
			try {
				await this.applyContextLimit(previous);
			} catch (error) {
				this.contextLimit = previous;
				this.requestedWindow = previousWindow;
				throw error;
			}
		}
		const c = this.content();
		const contextInfo = c.contextInfo ?? this.withContextLimit({ autoCompaction: "runtime" });
		this.emit({
			type: "session.model",
			...(c.model ? { model: c.model } : {}),
			contextInfo,
			thinkingLevel: c.thinkingLevel,
		});
		return contextInfo;
	}

	/** Make the runtime follow `this.contextLimit`, which was `previous`. Throw to keep `previous`. */
	protected applyContextLimit(_previous: number | undefined): Promise<void> | void {}

	/** `info` with the session's context limit. */
	protected withContextLimit(info: SessionContextInfo): SessionContextInfo {
		const { contextLimit: _previous, ...rest } = info;
		return {
			...rest,
			...(this.contextLimit === undefined ? {} : { contextLimit: this.contextLimit }),
			...(this.requestedWindow === undefined ? {} : { requestedContextWindow: this.requestedWindow }),
		};
	}

	/** Slash commands the runtime handles when they arrive as a prompt. */
	commands(): SessionCommandInfo[] | Promise<SessionCommandInfo[]> {
		return [];
	}

	reload(): Promise<void> {
		return Promise.reject(this.unsupported("reloading"));
	}

	forkPoints(): Array<{ entryId: string; text: string }> | Promise<Array<{ entryId: string; text: string }>> {
		throw this.unsupported("forking");
	}

	/**
	 * Go back in this session to just before the user message `entryId` (one of `forkPoints`, 1.72):
	 * the message and everything after it leave the conversation, the next prompt continues from
	 * the message before it. The conversation changed under every event logged so far, so the log
	 * starts over and subscribers get a new snapshot.
	 */
	async rewind(entryId: string): Promise<void> {
		if (!this.capabilities.rewind) throw this.unsupported("rewinding");
		if (this.busy) throw new PierProtocolError("CONFLICT", "Wait for the agent to finish before rewinding");
		await this.rewindTo(entryId);
		this.lastActivity = Date.now();
		this.clearSuggestion();
		this.resetLog();
		this.sendSnapshotToAll();
		this.options.onActivity?.(this);
	}

	/** Runtime part of `rewind`: drop `entryId` and what follows it from the conversation. */
	protected rewindTo(_entryId: string): Promise<void> {
		return Promise.reject(this.unsupported("rewinding"));
	}

	respondUi(requestId: string, response: UiResponse, by: string): boolean {
		this.lastActivity = Date.now();
		return this.bridge.respond(requestId, response, by);
	}

	/** How the runtime loads and stops its subagents. */
	protected subagentHooks(): SubagentRuntimeHooks {
		return {};
	}

	/** A subagent's conversation from message `from` on (`session.subagentTranscript`, 1.54). */
	async subagentTranscript(id: string, from = 0, imageRefs = false): Promise<SubagentTranscript> {
		this.lastActivity = Date.now();
		const transcript = await this.subagents.transcript(id, from);
		if (!imageRefs) return transcript;
		const { streamingMessage, ...rest } = transcript;
		return {
			...rest,
			messages: this.images.values(transcript.messages),
			...(streamingMessage !== undefined ? { streamingMessage: this.images.value(streamingMessage) } : {}),
		};
	}

	/** Stop one running subagent, or all of them (`session.subagentStop`, 1.54). */
	stopSubagents(id?: string): Promise<number> {
		this.lastActivity = Date.now();
		return this.subagents.stop(id);
	}

	/** Release the runtime's resources (processes, SDK sessions). */
	protected abstract disposeRuntime(): Promise<void>;

	async dispose(reason: "idle" | "closed" | "deleted" | "host_shutdown"): Promise<void> {
		if (this.disposed) return;
		this.bridge.cancelAll();
		this.predicting?.abort();
		this.predicting = undefined;
		this.stopProgress();
		this.emit({ type: "session.closed", reason });
		this.disposed = true;
		this.subagents.dispose();
		this.subscribers.clear();
		try {
			await this.disposeRuntime();
		} finally {
			this.releaseLock();
		}
	}
}

export function runtimeName(id: AgentRuntimeId): string {
	switch (id) {
		case "pi":
			return "pi";
		case "claude-code":
			return "Claude Code";
		case "codex":
			return "Codex";
		case "opencode":
			return "OpenCode";
		case "hermes":
			return "Hermes";
		default:
			return id;
	}
}

/** Text of an assistant reply, without the thinking some models write into it as `<thinking>` tags. */
export function replyText(content: unknown): string {
	if (typeof content === "string") return withoutThinkingTags(content);
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			part && typeof part === "object" && part.type === "text" ? withoutThinkingTags(String(part.text ?? "")) : "",
		)
		.filter(Boolean)
		.join(" ");
}

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (part && typeof part === "object" && part.type === "text" ? String(part.text ?? "") : ""))
			.join(" ");
	}
	return "";
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
