import type { BrowserCommand, BrowserPopup, BrowserPreparationProgress } from "./browser.ts";
import type {
	AgentConfigRuntime,
	AgentConfigScope,
	AgentRuntimeId,
	AppUpdateStatus,
	AuthNotice,
	AuthPromptInfo,
	CodexSpeed,
	DefaultModelRef,
	ModelInfo,
	NativeAgentRuntime,
	NativeQuotaSnapshot,
	PairingRequest,
	PairingResolution,
	ProgressEntry,
	RemoteAccessStatus,
	SessionContextInfo,
	SessionProgressState,
	SessionRunState,
	SessionSnapshot,
	SessionSummary,
	SubagentInfo,
	UiRequest,
	UiResolution,
	UiResponse,
} from "./domain.ts";
import type { ResourceRuntime } from "./resources.ts";
import type { SshAddStep } from "./ssh.ts";

/**
 * Pi session events forwarded verbatim (after pi's JSON wire transformation, which
 * strips cumulative `partial` snapshots from `message_update`).
 *
 * The protocol package intentionally does not depend on the pi SDK so it can be used
 * by the React Native client; these types document the fields clients rely on.
 */
export const PI_EVENT_TYPES = [
	"agent_start",
	"agent_end",
	"agent_settled",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"queue_update",
	"compaction_start",
	"compaction_end",
	"auto_retry_start",
	"auto_retry_end",
	"session_info_changed",
	"thinking_level_changed",
	"entry_appended",
	"summarization_retry_scheduled",
	"summarization_retry_attempt_start",
	"summarization_retry_finished",
	"bash_execution_update",
] as const;

export type PiEventType = (typeof PI_EVENT_TYPES)[number];

export interface PiEvent {
	type: PiEventType;
	[key: string]: unknown;
}

/** Pier-specific session events. All carry a `seq` except `session.snapshot` and `session.preview`. */
export type PierSessionEvent =
	/** Recent text only, replaced by the first snapshot. Never part of the replay log (1.88). */
	| { type: "session.preview"; messages: unknown[] }
	| { type: "session.snapshot"; snapshot: SessionSnapshot }
	| { type: "session.status"; state: SessionRunState }
	| { type: "session.replaced"; previousSessionId: string; session: SessionSummary }
	| { type: "session.closed"; reason: "idle" | "closed" | "deleted" | "host_shutdown" }
	| { type: "session.model"; model?: ModelInfo; contextInfo?: SessionContextInfo; thinkingLevel: string }
	| { type: "session.fast"; enabled: boolean; speed?: CodexSpeed }
	/**
	 * The predicted next prompt (1.76): set after a reply when prompt suggestions are on
	 * (`suggestions.set`), absent when it was cleared (a new run started, or the setting went off).
	 */
	| { type: "session.suggestion"; text?: string }
	/**
	 * The session's progress updates changed (1.78): one started or failed to be written, or `entry`
	 * was just written. `progress` is the whole current state; `progress.list` returns the updates.
	 */
	| { type: "session.progress"; progress: SessionProgressState; entry?: ProgressEntry }
	/** A subagent started or changed (1.54); carries its whole current state. */
	| { type: "subagent.update"; subagent: SubagentInfo }
	| { type: "ui.request"; request: UiRequest }
	| {
			type: "ui.resolved";
			requestId: string;
			resolution: UiResolution;
			response?: UiResponse;
			/** Connection id of the client that answered, when answered. */
			by?: string;
	  }
	| { type: "ui.notify"; message: string; level: "info" | "warning" | "error" }
	| { type: "ui.status"; key: string; text?: string }
	| { type: "ui.widget"; key: string; lines?: string[]; placement?: string }
	| { type: "ui.title"; title: string }
	| { type: "ui.editorText"; text: string }
	| { type: "extension.error"; extensionPath: string; event: string; error: string };

/** Host-scoped events (no `sessionId`, no `seq`). */
export type PierHostEvent =
	| { type: "resources.changed"; runtime: ResourceRuntime; workspaceId?: string }
	| {
			type: "browser.preparing";
			browserId: string;
			workspaceId: string;
			peerId?: string;
			progress: BrowserPreparationProgress;
	  }
	| { type: "browser.remoteClosed"; browserId: string }
	/**
	 * A frame of the page an embedded browser shows (1.69), sent only to the connection that opened
	 * it while `screencast` is on: a base64 JPEG of `width` × `height` CSS pixels (the image itself
	 * is at the device pixel ratio asked for).
	 */
	| { type: "browser.frame"; browserId: string; tabId: string; data: string; width: number; height: number }
	/** A select list, dialog or file chooser opened on the page on screen, or closed (no `popup`) (1.69). */
	| { type: "browser.popup"; browserId: string; tabId: string; popup?: BrowserPopup }
	| { type: "browser.command"; browserId: string; requestId: string; command: BrowserCommand }
	| { type: "task.changed" }
	| { type: "host.notice"; level: "info" | "warning" | "error"; message: string; sessionId?: string }
	| { type: "workspace.changed" }
	| { type: "session.listChanged"; workspaceId: string }
	/** An active session's run state or number of pending UI requests changed (1.1). */
	| {
			type: "session.activity";
			workspaceId: string;
			sessionId: string;
			state: SessionRunState;
			pendingUi: number;
	  }
	/**
	 * Progress of a `session.cleanup` called with `operationId` (1.52), sent only to the
	 * connection that called it: `done` of `total` sessions handled so far.
	 */
	| {
			type: "session.cleanupProgress";
			operationId: string;
			workspaceId: string;
			action: "archive" | "delete";
			done: number;
			total: number;
	  }
	// The following are only sent to local (desktop) connections; `pairing.*` also to the remote
	// connection that generated the pairing code (1.84).
	| { type: "remote.changed"; status: RemoteAccessStatus }
	| { type: "device.changed" }
	| { type: "pairing.request"; request: PairingRequest }
	| { type: "pairing.resolved"; requestId: string; resolution: PairingResolution; deviceId?: string }
	/** Paired peer computers were added, removed, renamed or (dis)connected (1.9). Local only. */
	| { type: "peer.changed" }
	/** Progress of `peer.sshAdd` (1.49), sent only to the connection that called it. */
	| {
			type: "peer.sshProgress";
			operationId: string;
			step: SshAddStep;
			message: string;
			transferred?: number;
			total?: number;
	  }
	/** Providers, credentials, models.json or the default model changed (1.2). Sent to every connection. */
	| { type: "provider.changed" }
	/**
	 * pi extension or package settings changed (1.8). `workspaceId` is set when only that
	 * workspace's project settings changed. Sent to every connection.
	 */
	| { type: "extension.changed"; workspaceId?: string }
	/**
	 * The desktop app's updater on the host's computer changed state or made progress (1.13).
	 * Sent to every connection.
	 */
	| { type: "update.status"; status: AppUpdateStatus }
	/**
	 * A pi settings file was changed through `settings.update` / `settings.write` (1.15).
	 * `workspaceId` is set for a workspace's project settings. Sent to every connection.
	 */
	| { type: "settings.changed"; scope: "user" | "project"; workspaceId?: string }
	/**
	 * A Claude Code, Codex or OpenCode configuration file was changed through `agentConfig.update` /
	 * `agentConfig.write` (1.23; OpenCode 1.62). `workspaceId` is set for a workspace's files. Sent to every connection.
	 */
	| { type: "agentConfig.changed"; runtime: AgentConfigRuntime; scope: AgentConfigScope; workspaceId?: string }
	/** A CLI was installed or updated (1.32); refresh runtime availability and models. */
	| { type: "runtime.changed"; runtime: AgentRuntimeId }
	/** Account-wide limits from a probe or a running CLI. An absent quota invalidates the display (1.103). */
	| { type: "runtime.accountQuotaUpdated"; runtime: NativeAgentRuntime; id: string; quota?: NativeQuotaSnapshot }
	// Terminals (1.18), sent only to the connection that opened the terminal.
	/** Output of a terminal: raw bytes, base64-encoded (UTF-8 sequences may be split across events). */
	| { type: "terminal.output"; terminalId: string; data: string }
	/**
	 * A terminal ended; no more events follow for it. `code` is the shell's exit code (null when
	 * unknown or killed by a signal). `error` is set when the host lost it (the desktop app went away).
	 */
	| { type: "terminal.exit"; terminalId: string; code: number | null; error?: string }
	/** Progress of `extension.install` / `remove` / `update` (1.8). Local connections only. */
	| {
			type: "extension.progress";
			action: "install" | "remove" | "update" | "clone" | "pull";
			phase: "start" | "progress" | "complete" | "error";
			source: string;
			message?: string;
	  }
	// Sign-in progress (1.2), sent only to the connection that called `provider.login`.
	| { type: "auth.prompt"; flowId: string; prompt: AuthPromptInfo }
	/** A prompt was answered elsewhere (e.g. the browser callback arrived first) and should be closed. */
	| { type: "auth.promptClosed"; flowId: string; promptId: string }
	| { type: "auth.notice"; flowId: string; notice: AuthNotice }
	| {
			type: "auth.done";
			flowId: string;
			providerId: string;
			ok: boolean;
			cancelled?: boolean;
			error?: string;
			/** Set when the host picked a default model because none was usable. */
			defaultModel?: DefaultModelRef;
	  };

/**
 * Host events delivered only to local connections (who can reach this computer). The pairing
 * events of a code a paired device generated also reach that device's connection (1.84).
 */
export const LOCAL_ONLY_EVENTS: ReadonlySet<string> = new Set([
	"remote.changed",
	"device.changed",
	"pairing.request",
	"pairing.resolved",
	"peer.changed",
]);

export type PierEvent = PierSessionEvent | PierHostEvent;
export type PierEventType = PierEvent["type"];
