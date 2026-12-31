import {
	ChatController,
	type ChatState,
	type ChatView,
	cacheableChatState,
	hasConversation,
	localTimeZone,
	requestCodexSpeed,
	stripImageHints,
	usageSince,
} from "@pier/chat-state";
import {
	CLOSE_DEVICE_REVOKED,
	type ClientState,
	type DirectoryPage,
	type DirectoryTarget,
	isConnectionLost,
	PierClient,
	readDirectoryPage,
	resourceRequestTimeoutMs,
} from "@pier/client";
import type {
	AgentConfigChangeResult,
	AgentConfigResult,
	AgentConfigRuntime,
	AgentConfigScope,
	AgentInstallRuntime,
	AgentInstallSource,
	AgentRuntimeId,
	AgentRuntimeInfo,
	ApprovalPolicy,
	AppUpdateStatus,
	AuthMethod,
	AuthNotice,
	AuthPromptInfo,
	BrowserControl,
	BrowserControlResult,
	CodexSpeed,
	CustomModel,
	CustomProvider,
	CustomProviderApi,
	DefaultModelRef,
	DeviceInfo,
	EventFrame,
	ExtensionCatalogResult,
	ExtensionCatalogSort,
	ExtensionCatalogType,
	ExtensionListResult,
	ExtensionPackageInfo,
	ExtensionReloadSummary,
	ExtensionResourceInfo,
	ExtensionResourceType,
	ExtensionScope,
	ExtensionUpdateInfo,
	HostInfo,
	HostStats,
	MethodName,
	MethodParams,
	MethodResult,
	ModelInfo,
	NativeQuotaSnapshot,
	PackageManagerInfo,
	PairingRequest,
	PairingResolution,
	PeerInfo,
	PiSettingsChangeResult,
	PiSettingsResult,
	ProgressSettings,
	ProviderInfo,
	ProviderListResult,
	QuotaDisplayMode,
	RemoteAccessStatus,
	ResourceMethod,
	ScheduledTask,
	ScheduledTaskRun,
	SessionCleanupResult,
	SessionRunState,
	SessionSummary,
	SshAddProgress,
	SshAddResult,
	ThinkingLevel,
	UsageStats,
	WorkspaceFileContent,
	WorkspaceFilesResult,
	WorkspaceFileWriteResult,
	WorkspaceInfo,
	WorkspacePathDeleteResult,
	WorkspacePathTransferResult,
} from "@pier/protocol";
import { BROWSER_OPEN_TIMEOUT_MS, PierProtocolError, parseProtocolVersion } from "@pier/protocol";
import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import { accountPause } from "./account-availability.ts";
import {
	automaticNewChat,
	invalidateQuotaReads,
	isAccountRuntime,
	readAccountQuota,
	recoverDueAccounts,
	recoveryPolicy,
	rememberAutoSession,
} from "./account-routing.ts";
import { AccountTransfers } from "./account-transfers.ts";
import type { Bridge, HostStatus, LocalFileSink, UpdateStatus } from "./bridge.ts";
import { remoteServiceUrl } from "./browser-url.ts";
import { fileToken } from "./composer-text.ts";
import { workspaceNameError } from "./file-names.ts";
import { imageFileName, parseDataUrl } from "./image-clipboard.ts";
import { type LoginPrompt, runNativeLogin } from "./native-login.ts";
import { newSessionDefaultsFromSettings } from "./new-session-defaults.ts";
import { clearQuotaDisplays, quotaDisplay } from "./quota-display.ts";
import { withSessionActivity } from "./session-list.ts";
import { type AccountSection, remotePageBlocker } from "./settings-target.ts";
import { beginWorkspacePaste, finishWorkspacePaste, renameWorkspaceClipboardPath } from "./workspace-clipboard.ts";
import { movedToLine } from "./yunlian.ts";

export const APP_VERSION = "0.3.48";

/** Node id of this computer; any other node is a paired computer's host id. */
export const LOCAL_NODE = "local";

/** The status bar follows the selected host tool or the workspace on screen. */
export function statusBarNode(state: AppState): string {
	if (!state.hostHubOpen) return state.node;
	const node = state.hostHubView?.node;
	return node && state.peers.some((p) => p.id === node) ? node : LOCAL_NODE;
}

/** One computer (node) whose workspaces and sessions the sidebar lists. */
export interface NodeState {
	/** Connection to that computer's Pier Host (through this computer's host for paired ones). */
	connection: ClientState | "none";
	hostInfo?: HostInfo;
	connectError?: string;
	/** The computer no longer accepts this one (removed there); pairing again is needed. */
	revoked?: boolean;
	/** Its workspaces; the last known list while a paired computer is offline. */
	workspaces: WorkspaceInfo[];
	/** `workspaces` came from the host in this run (not only from the offline cache). */
	workspacesLoaded: boolean;
}

const EMPTY_NODE: NodeState = { connection: "none", workspaces: [], workspacesLoaded: false };

/** A computer as shown in workspace pickers. */
export interface ComputerInfo {
	id: string;
	name: string;
	local: boolean;
	online: boolean;
	/** Workspaces can be added, removed and configured there from this computer. */
	canManage: boolean;
	state: NodeState;
}

/**
 * Whether a host lets paired devices manage it (workspaces, policies, file edits): hosts
 * speaking protocol 1.10 or later trust paired devices fully.
 */
export function hostAllowsRemoteManagement(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 10);
}

/** Whether a host speaks protocol `1.<minor>` or a later version. */
export function hostSpeaks(info: HostInfo | undefined, minor: number): boolean {
	const version = info ? parseProtocolVersion(info.protocolVersion) : undefined;
	return version !== undefined && (version.major > 1 || (version.major === 1 && version.minor >= minor));
}

/** The user's language for the pages of the panel's browser, when it is a plain BCP 47 tag. */
function browserLocale(): { locale?: string } {
	const locale = typeof navigator === "undefined" ? "" : navigator.language;
	return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/.test(locale) ? { locale } : {};
}

/** Whether the shown host can delete workspace files and directories (`workspace.deletePath`, 1.11). */
export function hostCanDeleteFiles(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 11);
}

/** Whether a host can create workspace files and directories directly (1.40). */
export function hostCanCreateFiles(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 40);
}

/** Whether a host can upload and download workspace files in chunks (`workspace.readBytes` / `upload*`, 1.21). */
export function hostTransfersFiles(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 21);
}

export function hostTransfersWorkspacePaths(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 41);
}

/** Whether a host offers Git source control for workspaces (`git.*`, 1.28). */
export function hostSupportsGit(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 28);
}

/** Whether a host manages Git work trees (`git.worktrees` / `addWorktree` / `removeWorktree`, 1.51). */
export function hostSupportsWorktrees(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 51);
}

/** Whether a host can download a file opened through Markdown preview (1.44). */
export function hostSupportsPreviewDownloads(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 44);
}

export function hostSupportsScheduledTasks(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 36);
}

/** Whether a host runs agents other than pi (`runtime.list`, `session.create` with `runtime`, 1.22). */
export function hostRunsAgents(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 22);
}

/** Whether a host reports its resource usage (`host.stats`, 1.12). */
export function hostReportsStats(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 12);
}

/** Whether a host reports the token usage of its sessions (`usage.stats`, 1.68). */
export function hostReportsUsage(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 68);
}

/** Whether Pier on a computer can be updated from here (`update.*`, 1.13). */
export function hostUpdatesRemotely(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 13);
}

/** Whether a computer can run terminals for this one (`terminal.*`, 1.18, inside its desktop app). */
export function hostRunsTerminals(info: HostInfo | undefined): boolean {
	return info?.terminals === true && hostSpeaks(info, 18);
}

/** Pier's updater on a paired computer, driven through its host. */
export interface PeerUpdateEntry {
	/** The updater's last known status there. */
	status?: AppUpdateStatus;
	/** That computer's Pier is too old to be updated from here. */
	tooOld?: boolean;
	/** A request from this computer is in flight. */
	busy?: "check" | "install";
	/** An install this computer started, announced once the computer is back. */
	installing?: { from: string; to?: string };
}

/** Whether a host can archive and bulk-clean sessions (`session.archive` / `session.cleanup`, 1.14). */
export function hostCanArchiveSessions(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 14);
}

/** Whether a host reports the progress of `session.cleanup` (`session.cleanupProgress`, 1.52). */
export function hostReportsCleanupProgress(info: HostInfo | undefined): boolean {
	return hostSpeaks(info, 52);
}

/** How far a bulk archive or delete has got: `done` of `total` sessions handled. */
export interface SessionCleanupProgress {
	done: number;
	total: number;
}

/** Parameters of `session.cleanup` the desktop chooses. */
export interface SessionCleanupRequest {
	action: "archive" | "delete";
	modifiedBefore?: string;
	scope?: "all" | "archived" | "unarchived";
}

/** How long a bulk archive or delete (`session.cleanup`) may take. */
const CLEANUP_TIMEOUT_MS = 10 * 60_000;

/** How often the status bar samples host usage while the window is visible. */
const HOST_STATS_INTERVAL_MS = 2000;

/** Resource usage of one computer, for the status bar's host status. */
export interface HostStatsEntry {
	/**
	 * `loading` until the first sample; `offline` while the computer cannot be reached;
	 * `unsupported` when its Pier is too old to report usage.
	 */
	state: "loading" | "ok" | "offline" | "unsupported" | "error";
	stats?: HostStats;
	error?: string;
}

/** Subscriptions kept alive for recently viewed sessions (so approvals elsewhere stay visible). */
const MAX_LIVE_CHATS = 8;

/** The pages that take the window's place beside the navigation rail, all closed: at most one is open. */
const NO_PAGE = {
	settings: undefined,
	scheduledTasksOpen: false,
	hostHubOpen: false,
	usageOpen: false,
	studioOpen: false,
	imageStudioOpen: false,
	imageStudioInput: undefined,
} as const;
/**
 * Chats no longer live whose state is kept in memory: opening one again shows it at once and
 * resumes from it, so the host sends only what is new instead of the whole transcript.
 */
const MAX_CACHED_CHATS = 16;
/**
 * Recent messages a session opens with; earlier ones load as the transcript is scrolled up, so a
 * long session (on another computer above all) opens about as fast as a short one.
 */
const TRANSCRIPT_TAIL = 120;
/** Codex tool results can be large even with images deferred. Start with a smaller page. */
const CODEX_TRANSCRIPT_TAIL = 48;
/** How long a live chat may disagree with its host's session list before it follows the session again. */
const CHAT_CHECK_DELAY_MS = 3000;
/** Minimum time between two such attempts for one chat. */
const CHAT_RECOVER_INTERVAL_MS = 30_000;

export interface Toast {
	id: number;
	level: "info" | "warning" | "error";
	message: string;
}

export interface Draft {
	text: string;
	images: Array<{ data: string; mimeType: string; name: string }>;
	/**
	 * What was picked in the workspace browser (an element, a marked-up screenshot): shown as
	 * chips above the text, and sent before it as plain text the Agent can read.
	 */
	contexts?: DraftContext[] | undefined;
}

/** A piece of context attached to a draft from outside the text (see `Draft.contexts`). */
export interface DraftContext {
	id: string;
	kind: "element" | "screenshot";
	/** The chip's text, e.g. `div.card` or 区域截图. */
	label: string;
	/** What the user wrote about it, shown after the label. */
	note?: string | undefined;
	/** What the Agent receives. */
	text: string;
}

/** What the workspace browser adds to a composer. */
export interface ComposerAttachment {
	context?: DraftContext;
	images?: Draft["images"];
}

/** A mounted composer, for the panels that add to it. */
export interface ComposerHandle {
	insertFile(path: string, directory: boolean): void;
	attach(attachment: ComposerAttachment): void;
	/** Put back a message that could not be sent, after what the composer already has. */
	restore(draft: Draft): void;
}

/**
 * The session's fork point for a user message of the transcript, which has no entry ids. The fork
 * points are the same user messages in order (older ones may only be there after a compaction), so
 * count `fromEnd` (the user messages after it) from the end, and check the text: older pi hosts
 * keep pi's image notes in it, and list the messages of every branch.
 */
export function editedMessagePoint<P extends { entryId: string; text: string }>(
	points: readonly P[],
	text: string,
	fromEnd: number,
): P | undefined {
	const same = (point: P | undefined) => point !== undefined && stripImageHints(point.text).trim() === text.trim();
	const counted = points[points.length - 1 - fromEnd];
	return same(counted) ? counted : points.findLast(same);
}

/** `draft` with `restored` (a message that could not be sent) after its text and images. */
export function restoreToDraft(draft: Draft, restored: Draft): Draft {
	const text = draft.text.trim() ? `${draft.text.replace(/\s+$/, "")}\n${restored.text}` : restored.text;
	return { ...draft, text, images: [...draft.images, ...restored.images].slice(0, 16) };
}

/** Add an attachment to a draft; at most 16 images, as when pasting. */
export function attachToDraft(draft: Draft, attachment: ComposerAttachment): Draft {
	return {
		...draft,
		images: [...draft.images, ...(attachment.images ?? [])].slice(0, 16),
		...(attachment.context ? { contexts: [...(draft.contexts ?? []), attachment.context] } : {}),
	};
}

/** Model, thinking level and Codex speed picked for new chats (see `AppState.newChatModel`). */
export interface NewChatModelChoice {
	model?: ModelInfo | undefined;
	thinkingLevel?: ThinkingLevel | undefined;
	speed?: CodexSpeed;
}

/** An interactive provider sign-in shown in the login dialog. */
export interface AuthFlowState {
	/** Undefined until `provider.login` answered. */
	flowId?: string;
	providerId: string;
	providerName: string;
	method: AuthMethod;
	notices: AuthNotice[];
	prompt?: AuthPromptInfo;
	/** Set when the sign-in failed. */
	error?: string;
}

/** Pages of the settings screen. */
export type SettingsSection =
	| AccountSection
	| "general"
	| "models"
	| "workspaces"
	| "extensions"
	| "resources"
	| "pi"
	| "claude"
	| "codex"
	| "opencode"
	| "logs"
	| "about";

/** Progress of the running extension install / remove / update, as reported by the host. */
export interface ExtensionProgressState {
	action: string;
	phase: "start" | "progress" | "complete" | "error";
	source: string;
	message?: string;
}

/** Days the token usage page counts: today, the last 7 or 30 days, or everything. */
export type UsageRange = "today" | "7d" | "30d" | "all";

/** Days each bounded range covers, today included. */
export const USAGE_RANGE_DAYS: Record<Exclude<UsageRange, "all">, number> = { today: 1, "7d": 7, "30d": 30 };

/** Token usage of one computer for the usage page (`usage.stats`, 1.68). */
export interface UsageNodeData {
	state: "loading" | "ok" | "error" | "unsupported" | "offline";
	range: UsageRange;
	/** The latest statistics, kept while newer ones load. */
	stats?: UsageStats;
	error?: string;
}

/** A one-time pairing code shown as a QR code and link (`pairing.start`). */
export type PairingCode = MethodResult<"pairing.start">;

/** A device waiting for confirmation, and the computer (`LOCAL_NODE` or a paired one) it wants to reach. */
export interface NodePairingRequest extends PairingRequest {
	node: string;
}

export interface AppState {
	hostHubOpen: boolean;
	hostHubView?: { node: string; tab: "connection" | "shell" | "files" };
	scheduledTasksOpen: boolean;
	taskData: Record<string, { tasks: ScheduledTask[]; runs: ScheduledTaskRun[]; error?: string }>;
	/** The token usage page is on screen (1.68). */
	usageOpen: boolean;
	/** The Agent studio, an animated view of what every agent does, is on screen. */
	studioOpen: boolean;
	imageStudioOpen: boolean;
	imageStudioInput?: string;
	usageRange: UsageRange;
	/** Token usage of each computer, by node. */
	usageData: Record<string, UsageNodeData>;
	host: HostStatus;
	/**
	 * Every computer whose workspaces the sidebar lists: this one (`LOCAL_NODE`) and each paired
	 * computer, all connected at the same time. Workspaces and sessions are not tied to a shown
	 * computer: each one is driven through its own computer's connection.
	 */
	nodes: Record<string, NodeState>;
	/**
	 * The computer of the workspace on screen (derived from the selection). `connection`,
	 * `hostInfo`, `connectError` and `nodeRevoked` mirror it; the settings screen (models,
	 * extensions, pairing, remote access) always manages this computer.
	 */
	node: string;
	/** Connection to the computer of the workspace on screen (mirrors `nodes[node]`). */
	connection: ClientState | "none";
	hostInfo?: HostInfo;
	connectError?: string;
	nodeRevoked?: boolean;
	/** Connection to this computer's own Pier Host (mirrors `nodes[LOCAL_NODE]`). */
	localConnection: ClientState | "none";
	localHostInfo?: HostInfo;
	/** This computer's workspaces (mirrors `nodes[LOCAL_NODE]`). */
	localWorkspaces: WorkspaceInfo[];
	/** Other computers this one paired with. */
	peers: PeerInfo[];
	/** The "add a computer" (pair with a link) dialog is open. */
	addPeerOpen: boolean;
	/** Workspaces of every computer, in the sidebar's saved display order. */
	workspaces: WorkspaceInfo[];
	/** Preferred sidebar order, including computers whose workspace lists have not loaded yet. */
	workspaceOrder: string[];
	/** The computer each workspace in `workspaces` belongs to. */
	workspaceNodes: Record<string, string>;
	/** This computer's workspaces were loaded (the main area can decide what to show). */
	workspacesLoaded: boolean;
	sessions: Record<string, SessionSummary[] | undefined>;
	expanded: Record<string, boolean>;
	selectedWorkspaceId?: string;
	selectedSessionId?: string;
	/**
	 * The blank "new chat" screen is open. No session exists yet: sending the first message
	 * creates one in `workspaceId` and switches to it.
	 */
	newChat?: { workspaceId?: string };
	/**
	 * The model, thinking level and Codex speed picked on the new-chat screen, per computer (`LOCAL_NODE` or a
	 * paired computer's id). Unset fields use what the host would pick for a new session. Kept
	 * for later new chats until the app restarts.
	 */
	newChatModel: Record<string, NewChatModelChoice | undefined>;
	/** The agent runtime picked on the new-chat screen, per computer (unset: pi). */
	newChatRuntime: Record<string, AgentRuntimeId | undefined>;
	newChatAccount: Record<string, string | undefined>;
	/** A session whose composer should open its agent menu (`/handoff`, the session menu, 1.81). */
	agentMenu?: string;
	toasts: Toast[];
	/** Bumped whenever a live chat changes, so the sidebar can show running / approval badges. */
	chatsVersion: number;
	remote?: RemoteAccessStatus;
	devices: DeviceInfo[];
	/** Devices waiting for the user to allow pairing, with the computer they want to reach. */
	pairingRequests: NodePairingRequest[];
	/** The pairing code currently shown, if any. */
	pairing?: PairingCode;
	/** Pairing codes generated on paired computers from here (1.84), by computer. */
	peerPairings: Record<string, PairingCode>;
	/**
	 * The computer the settings screen manages (`LOCAL_NODE` or a paired computer's id): the
	 * models, account, extensions and pi settings pages read and write that computer's Pier.
	 */
	settingsNode: string;
	/** Bumped when the settings are synced again: the pages of `settingsNode` reload everything. */
	settingsSync: number;
	/** A sync of `settingsNode`'s settings is in flight. */
	settingsSyncing: boolean;
	/** When `settingsNode`'s settings were last read (ms since the epoch). */
	settingsSyncedAt?: number | undefined;
	/** Model providers and credentials of `settingsNode` (undefined until loaded). */
	providers?: ProviderListResult | undefined;
	/**
	 * Why `settingsNode`'s providers could not be read, e.g. pi is not installed there (since
	 * protocol 1.61 pi is the user's own installation). Cleared once they are read.
	 */
	providersError?: string | undefined;
	/** This computer's model providers (the "no models" hints of the main window). */
	localProviders?: ProviderListResult | undefined;
	auth?: AuthFlowState;
	update: UpdateStatus;
	/** The settings screen is open on this page (undefined while closed). */
	settings?: SettingsSection;
	/** The left-hand sidebar (workspaces and sessions) is shown. */
	sidebar: boolean;
	/** Width of the left-hand sidebar in pixels. */
	sidebarWidth: number;
	runningAgentsExpanded: boolean;
	/**
	 * The sidebar lists workspaces and their sessions by latest activity, so a session that starts
	 * running moves to the top of its workspace and the workspace to the top of the list; off (the
	 * default), sessions by creation time and workspaces in the user's own order (`workspaceOrder`,
	 * kept while this is on). Remembered on this device (`pier.sessionSort`).
	 */
	sortSessionsByActivity: boolean;
	/** The right-hand workspace file panel is shown. */
	filesPanel: boolean;
	/** Width of the file panel in pixels. */
	filesPanelWidth: number;
	/**
	 * The views open as tabs in the right-hand panel, in tab order: workspace files, Git source
	 * control, a subagent, the progress updates. They are opened on demand from the panel's
	 * launcher (`+`).
	 */
	rightPanelTabs: RightPanelTab[];
	/**
	 * What the right-hand panel shows when no file tab is on top: one of `rightPanelTabs`, or the
	 * launcher that opens the other views (`launcher`).
	 */
	rightPanelTab: RightPanelView;
	/** The subagent whose conversation the right-hand panel shows (tab `subagent`). */
	subagentView?: { sessionId: string; subagentId: string } | undefined;
	/** Bumped per workspace when its files may have changed (an agent run finished). */
	filesVersion: Record<string, number>;
	/** The files open in the file preview, one tab each, in tab order. */
	filePreviews: FilePreviewTab[];
	/** The id of the file preview tab on screen. */
	activeFilePreview?: string | undefined;
	/** How the file preview shows: a resizable panel on the right, or a full-window dialog. */
	filePreviewMode: FilePreviewMode;
	/** Width of the file preview panel in pixels; undefined follows the window width. */
	filePreviewWidth?: number | undefined;
	/**
	 * The active file tab is on screen: in the right-hand panel instead of its `rightPanelTab`
	 * view (`panel` mode), or in the full-window dialog (`modal` mode). See `isRightPanelOpen`.
	 */
	filePreviewShown: boolean;
	/** Bumped when pi extension or package settings changed, so the extensions page reloads. */
	extensionsVersion: number;
	/** Bumped when a pi settings file may have changed, so the pi settings page reloads. */
	piSettingsVersion: number;
	/** Bumped when a Claude Code or Codex configuration file changed, so their pages reload. */
	agentConfigVersion: number;
	extensionProgress?: ExtensionProgressState | undefined;
	/** The directory picker for a paired computer is open. */
	directoryPicker?: { title: string; node: string } | undefined;
	/** Resource usage per computer (`LOCAL_NODE` or a paired computer's id), while sampled. */
	hostStats: Record<string, HostStatsEntry>;
	/** Pier's updater on each paired computer. */
	peerUpdates: Record<string, PeerUpdateEntry>;
}

/** Recompute the lists that combine every computer (after `nodes` or `peers` changed). */
function deriveWorkspaces(state: AppState): Partial<AppState> {
	const workspaces: WorkspaceInfo[] = [];
	const workspaceNodes: Record<string, string> = {};
	for (const node of [LOCAL_NODE, ...state.peers.map((p) => p.id)]) {
		for (const workspace of state.nodes[node]?.workspaces ?? []) {
			if (workspace.id in workspaceNodes) continue;
			workspaceNodes[workspace.id] = node;
			workspaces.push(workspace);
		}
	}
	const order = new Map(state.workspaceOrder.map((id, index) => [id, index]));
	workspaces.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
	const local = state.nodes[LOCAL_NODE] ?? EMPTY_NODE;
	return {
		workspaces,
		workspaceNodes,
		workspacesLoaded: local.workspacesLoaded,
		localWorkspaces: local.workspaces,
		localConnection: local.connection,
		localHostInfo: local.hostInfo,
	};
}

/** Mirror the computer of the workspace on screen into the top-level connection fields. */
function deriveShown(state: AppState): Partial<AppState> {
	const shown = state.nodes[state.node] ?? EMPTY_NODE;
	return {
		connection: shown.connection,
		hostInfo: shown.hostInfo,
		connectError: shown.connectError,
		nodeRevoked: shown.revoked,
	};
}

const PAIRING_RESULT_TEXT: Record<PairingResolution, string> = {
	accepted: "已配对",
	rejected: "已拒绝配对",
	expired: "配对请求已超时",
	cancelled: "设备取消了配对",
};

const SELECTION_KEY = "pier.selection";
/** Draft key of the new-chat composer (session ids are UUIDs, so no clash). */
export const NEW_CHAT_DRAFT = "#new-chat";
/** The first message of a session that continues another one with another agent (1.81). */
export const HANDOFF_PROMPT = "继续完成上一个会话中未完成的工作。";
const FILES_PANEL_KEY = "pier.filesPanel";
/** The views of the right-hand panel that open as tabs. */
export type RightPanelTab = "files" | "git" | "browser" | "terminal" | "subagent" | "progress";
/** What the right-hand panel shows: a view's tab, or the launcher listing what can be opened. */
export type RightPanelView = RightPanelTab | "launcher";
/** The tabs remembered across restarts (not the terminals, whose shells end, or a subagent's conversation). */
const SAVED_PANEL_TABS: readonly RightPanelTab[] = ["files", "git", "browser", "progress"];

/**
 * The tabs of the right-hand panel from `localStorage[FILES_PANEL_KEY]`. Before tabs were
 * opened on demand only `tab` was saved, and both views were always there: an open panel
 * keeps the view it showed.
 */
function savedPanelTabs(panel: { open?: unknown; tab?: unknown; tabs?: unknown }): {
	tabs: RightPanelTab[];
	tab: RightPanelView;
} {
	const known = (tab: unknown): tab is RightPanelTab => SAVED_PANEL_TABS.includes(tab as RightPanelTab);
	const tabs = Array.isArray(panel.tabs)
		? [...new Set(panel.tabs.filter(known))]
		: panel.open === true
			? [panel.tab === "git" ? ("git" as const) : ("files" as const)]
			: [];
	return {
		tabs,
		tab:
			panel.tab === "launcher"
				? "launcher"
				: known(panel.tab) && tabs.includes(panel.tab)
					? panel.tab
					: (tabs[0] ?? "launcher"),
	};
}
const FILE_PREVIEW_KEY = "pier.filePreview";
/** `panel`: tabs in a resizable panel on the window's right; `modal`: a dialog filling the window. */
export type FilePreviewMode = "panel" | "modal";
/** One file open in the file preview. */
export interface FilePreviewTab {
	/** Stable per file: opening the same file again shows its tab. */
	id: string;
	workspaceId: string;
	path: string;
	/** The composer the preview's "insert" button targets, when there is one. */
	composerKey?: string;
	/** Opened from a link in Markdown: read with the Markdown preview rules, read-only. */
	fromMarkdown?: boolean;
	/** Alternative path for a bare `attachment:` name in the workspace's uploads folder. */
	attachmentPath?: string;
}
export const FILE_PREVIEW_MIN_WIDTH = 360;
export const FILE_PREVIEW_MAX_WIDTH = 2400;

/**
 * Whether the right-hand panel is open beside the conversation: on its files / source control
 * view, or on a file tab in `panel` mode. (A `modal` file dialog does not count.)
 */
export function isRightPanelOpen(state: AppState): boolean {
	return (
		(state.filesPanel && state.workspaces.length > 0) ||
		(state.filePreviewMode === "panel" && state.filePreviewShown && state.filePreviews.length > 0)
	);
}

/** Whether the right-hand panel shows `view`, with no file tab on top of it. */
export function isRightPanelViewShown(state: AppState, view: RightPanelView): boolean {
	return state.filesPanel && state.rightPanelTab === view && !state.filePreviewShown;
}
const SIDEBAR_KEY = "pier.sidebar";
/** `activity` when the sidebar sorts sessions by latest activity (see `sortSessionsByActivity`). */
const SESSION_SORT_KEY = "pier.sessionSort";
const WORKSPACE_ORDER_KEY = "pier.workspaceOrder";
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 480;
export const SIDEBAR_DEFAULT_WIDTH = 228;
export const FILES_PANEL_MIN_WIDTH = 220;
export const FILES_PANEL_MAX_WIDTH = 560;
export const FILES_PANEL_DEFAULT_WIDTH = 280;
/** Opening a subagent's conversation widens the right-hand panel to at least this. */
const SUBAGENT_PANEL_MIN_WIDTH = 440;

function clampSidebarWidth(width: number): number {
	if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
	return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

function clampPanelWidth(width: number): number {
	if (!Number.isFinite(width)) return FILES_PANEL_DEFAULT_WIDTH;
	return Math.round(Math.min(FILES_PANEL_MAX_WIDTH, Math.max(FILES_PANEL_MIN_WIDTH, width)));
}

function clampPreviewWidth(width: unknown): number | undefined {
	if (typeof width !== "number" || !Number.isFinite(width)) return undefined;
	return Math.round(Math.min(FILE_PREVIEW_MAX_WIDTH, Math.max(FILE_PREVIEW_MIN_WIDTH, width)));
}
/** Refresh-timer keys for the device and provider lists (workspace ids are UUIDs, so no clash). */
const DEVICES_KEY = "#devices";
/** Followed by the computer's node id. */
const PROVIDERS_KEY = "#providers:";
const PEERS_KEY = "#peers";
/** Last known workspaces of paired computers, listed while they are offline. */
const NODE_WORKSPACES_KEY = "pier.nodeWorkspaces";

/** Selection remembered per computer (before workspaces of all computers were listed together). */
interface NodeSelection {
	workspaceId?: string;
	sessionId?: string;
}

/** `localStorage[SELECTION_KEY]`: the selection, and the computer of its workspace. */
interface SavedSelection extends NodeSelection {
	expanded?: Record<string, boolean>;
	node?: string;
	/** Written by 0.2.7: the selection of each computer shown then. */
	nodes?: Record<string, NodeSelection>;
}

/** User-facing text for a failed `peer.pair`. */
export function peerPairingErrorText(error: unknown): string {
	const reason =
		error instanceof PierProtocolError ? (error.data as { reason?: string } | undefined)?.reason : undefined;
	const message = errorText(error);
	switch (reason) {
		case "INVALID_LINK":
			return `配对链接无效：${message.replace(/^Invalid pairing link: /, "")}`;
		case "SELF":
			return "这是本机自己的配对链接。请在另一台电脑的「远程主机 → 本机 → 连接管理」中生成配对链接。";
		case "UNREACHABLE":
			return `无法连接到那台电脑（${message}）。请确认两台电脑在同一局域网或 Tailscale 网络中，且那台电脑已开启局域网访问。`;
		case "PAIRING_INVALID":
			return "配对码无效或已过期，请在那台电脑上重新生成配对链接。";
		case "PAIRING_REJECTED":
			return "那台电脑上拒绝了这次配对。";
		case "PAIRING_TIMEOUT":
			return "那台电脑上没有及时确认，请重试。";
		case "BAD_HANDSHAKE":
			return `安全握手失败：${message}`;
		default:
			return message;
	}
}

/** Key of a session of a computer in the chat cache. */
function chatCacheKey(node: string, sessionId: string): string {
	return `${node}\n${sessionId}`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class PierStore {
	private state: AppState;
	private readonly listeners = new Set<() => void>();
	/** One client per computer: this one's Pier Host, and each paired computer through it. */
	private readonly clients = new Map<string, PierClient>();
	private readonly quotaReads = new Set<Promise<MethodResult<"runtime.accountQuota">>>();
	private directoryPickerResolve: ((path: string | null) => void) | undefined;
	private clientKey: string | undefined;
	private localUrl: string | undefined;
	private localToken: string | undefined;
	/** Pending reconnects to offline paired computers, and their attempt counts. */
	private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly retryAttempts = new Map<string, number>();
	/**
	 * Bumped whenever a paired computer's pairing code shown here changes, so a status read that
	 * started earlier cannot hide a newer code.
	 */
	private readonly peerPairingSeq = new Map<string, number>();
	/** `pairing.start` requests to paired computers in flight, by computer; the latest one wins. */
	private readonly peerPairingStarts = new Map<string, object>();
	private readonly chats = new Map<string, ChatController>();
	/** The computer each live chat runs on. */
	private readonly chatNodes = new WeakMap<ChatController, string>();
	/** Pending checks of live chats that disagreed with their host's session list. */
	private readonly chatChecks = new Map<ChatController, ReturnType<typeof setTimeout>>();
	private readonly chatRecoveredAt = new WeakMap<ChatController, number>();
	/** States of chats that were live before, by computer and session (see {@link MAX_CACHED_CHATS}). */
	private readonly chatCache = new Map<string, ChatState>();
	private recent: string[] = [];
	private readonly drafts = new Map<string, Draft>();
	/** Sessions created from the new-chat screen whose draft is sent as soon as they load. */
	private readonly autoSend = new Set<string>();
	readonly accountTransfers = new AccountTransfers(this, (next, draft, send) => {
		this.saveDraft(next.id, draft);
		if (send) this.autoSend.add(next.id);
		this.upsertSession(next);
		this.selectSession(next);
		void this.refreshSessions(next.workspaceId);
	});
	private nextToastId = 1;
	private readonly refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly workspaceLoadSeq = new Map<string, number>();
	private readonly taskLoadSeq = new Map<string, number>();
	private readonly usageLoadSeq = new Map<string, number>();
	/** Sign-in events that arrived before `provider.login` answered with their flow id. */
	private authBacklog: EventFrame[] = [];
	private openedAuthUrls = new Set<string>();
	private authSeq = 0;
	/** The computer whose host runs the sign-in in `state.auth`. */
	private authNode = LOCAL_NODE;
	/** The update version already announced with a toast. */
	private announcedUpdate: string | undefined;
	private updateRequest = 0;
	/** Mounted composers, by session, that accept text inserted from elsewhere (the file panel). */
	private readonly composers = new Map<string, ComposerHandle>();
	/** Mounted views sampling the shown computer (`summary`) or every computer (`detail`). */
	private readonly statsWatchers = { summary: 0, detail: 0 };
	private statsTimer: ReturnType<typeof setInterval> | undefined;
	/** Computers with a `host.stats` request in flight. */
	private readonly statsBusy = new Set<string>();

	constructor(private readonly bridge: Bridge) {
		const saved = (() => {
			try {
				return JSON.parse(localStorage.getItem(SELECTION_KEY) ?? "{}") as SavedSelection;
			} catch {
				return {};
			}
		})();
		const node = typeof saved.node === "string" && saved.node ? saved.node : LOCAL_NODE;
		// 0.2.7 kept a selection per shown computer, with this computer's at the top level.
		const selection: NodeSelection = node !== LOCAL_NODE && saved.nodes?.[node] ? saved.nodes[node] : saved;
		const cached = (() => {
			try {
				return JSON.parse(localStorage.getItem(NODE_WORKSPACES_KEY) ?? "{}") as Record<string, WorkspaceInfo[]>;
			} catch {
				return {};
			}
		})();
		const nodes: Record<string, NodeState> = { [LOCAL_NODE]: EMPTY_NODE };
		for (const [id, workspaces] of Object.entries(cached)) {
			if (id !== LOCAL_NODE && Array.isArray(workspaces)) nodes[id] = { ...EMPTY_NODE, workspaces };
		}
		const panel = (() => {
			try {
				return (JSON.parse(localStorage.getItem(FILES_PANEL_KEY) ?? "{}") ?? {}) as {
					open?: boolean;
					width?: number;
					tab?: unknown;
					tabs?: unknown;
				};
			} catch {
				return {};
			}
		})();
		const sidebar = (() => {
			try {
				return (JSON.parse(localStorage.getItem(SIDEBAR_KEY) ?? "{}") ?? {}) as {
					open?: boolean;
					width?: number;
					runningAgentsExpanded?: boolean;
				};
			} catch {
				return {};
			}
		})();
		const preview = (() => {
			try {
				return (JSON.parse(localStorage.getItem(FILE_PREVIEW_KEY) ?? "{}") ?? {}) as {
					mode?: unknown;
					width?: unknown;
				};
			} catch {
				return {};
			}
		})();
		const previewWidth = clampPreviewWidth(preview.width);
		const panelTabs = savedPanelTabs(panel);
		const workspaceOrder = (() => {
			try {
				const saved: unknown = JSON.parse(localStorage.getItem(WORKSPACE_ORDER_KEY) ?? "[]");
				return Array.isArray(saved) ? [...new Set(saved.filter((id): id is string => typeof id === "string"))] : [];
			} catch {
				return [];
			}
		})();
		const state: AppState = {
			hostHubOpen: false,
			scheduledTasksOpen: false,
			taskData: {},
			usageOpen: false,
			studioOpen: false,
			imageStudioOpen: false,
			usageRange: "7d",
			usageData: {},
			host: { state: "starting", restarts: 0, generation: 0 },
			nodes,
			node,
			connection: "none",
			localConnection: "none",
			localWorkspaces: [],
			peers: [],
			addPeerOpen: false,
			workspaces: [],
			workspaceOrder,
			workspaceNodes: {},
			workspacesLoaded: false,
			sessions: {},
			expanded: saved.expanded ?? {},
			...(selection.workspaceId ? { selectedWorkspaceId: selection.workspaceId } : {}),
			...(selection.sessionId ? { selectedSessionId: selection.sessionId } : {}),
			toasts: [],
			chatsVersion: 0,
			devices: [],
			pairingRequests: [],
			peerPairings: {},
			settingsNode: LOCAL_NODE,
			settingsSync: 0,
			settingsSyncing: false,
			update: { state: "idle", currentVersion: APP_VERSION, autoCheck: true, downloaded: 0 },
			sidebar: sidebar.open !== false,
			sidebarWidth: clampSidebarWidth(sidebar.width ?? SIDEBAR_DEFAULT_WIDTH),
			runningAgentsExpanded: sidebar.runningAgentsExpanded === true,
			sortSessionsByActivity: localStorage.getItem(SESSION_SORT_KEY) === "activity",
			filesPanel: panel.open === true,
			filesPanelWidth: clampPanelWidth(panel.width ?? FILES_PANEL_DEFAULT_WIDTH),
			rightPanelTabs: panelTabs.tabs,
			rightPanelTab: panelTabs.tab,
			filePreviews: [],
			filePreviewShown: false,
			filePreviewMode: preview.mode === "modal" ? "modal" : "panel",
			...(previewWidth ? { filePreviewWidth: previewWidth } : {}),
			filesVersion: {},
			extensionsVersion: 0,
			piSettingsVersion: 0,
			agentConfigVersion: 0,
			hostStats: {},
			peerUpdates: {},
			newChatModel: {},
			newChatRuntime: {},
			newChatAccount: {},
		};
		this.state = { ...state, ...deriveWorkspaces(state), ...deriveShown(state) };
	}

	// ---- external store plumbing -------------------------------------------------------

	getState = (): AppState => this.state;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	private set(patch: Partial<AppState> | ((state: AppState) => Partial<AppState>)): void {
		const next = typeof patch === "function" ? patch(this.state) : patch;
		const previousNode = this.state.node;
		let state: AppState = { ...this.state, ...next };
		if ("nodes" in next || "peers" in next || "workspaceOrder" in next) {
			state = { ...state, ...deriveWorkspaces(state) };
		}
		// The computer on screen follows the workspace on screen.
		const screen = state.newChat ? state.newChat.workspaceId : state.selectedWorkspaceId;
		const owner = screen ? state.workspaceNodes[screen] : undefined;
		if (owner) state.node = owner;
		const nodeChanged = state.node !== previousNode;
		if (nodeChanged || "nodes" in next) state = { ...state, ...deriveShown(state) };
		this.state = state;
		if (
			nodeChanged ||
			"selectedWorkspaceId" in next ||
			"selectedSessionId" in next ||
			"expanded" in next ||
			"newChat" in next
		) {
			localStorage.setItem(
				SELECTION_KEY,
				JSON.stringify({
					...(state.selectedWorkspaceId ? { workspaceId: state.selectedWorkspaceId } : {}),
					...(state.selectedSessionId ? { sessionId: state.selectedSessionId } : {}),
					expanded: state.expanded,
					node: state.node,
				} satisfies SavedSelection),
			);
		}
		if ("sidebar" in next || "sidebarWidth" in next || "runningAgentsExpanded" in next) {
			localStorage.setItem(
				SIDEBAR_KEY,
				JSON.stringify({
					open: state.sidebar,
					width: state.sidebarWidth,
					runningAgentsExpanded: state.runningAgentsExpanded,
				}),
			);
		}
		if ("sortSessionsByActivity" in next) {
			localStorage.setItem(SESSION_SORT_KEY, state.sortSessionsByActivity ? "activity" : "created");
		}
		if ("workspaceOrder" in next) {
			localStorage.setItem(WORKSPACE_ORDER_KEY, JSON.stringify(state.workspaceOrder));
		}
		if ("filesPanel" in next || "filesPanelWidth" in next || "rightPanelTab" in next || "rightPanelTabs" in next) {
			// The terminals and a subagent's conversation are not restored after a restart.
			const tabs = this.state.rightPanelTabs.filter((tab) => SAVED_PANEL_TABS.includes(tab));
			const tab = this.state.rightPanelTab;
			const saved = tab === "launcher" || SAVED_PANEL_TABS.includes(tab);
			localStorage.setItem(
				FILES_PANEL_KEY,
				JSON.stringify({
					open: this.state.filesPanel,
					width: this.state.filesPanelWidth,
					tab: saved ? tab : (tabs[tabs.length - 1] ?? "launcher"),
					tabs,
				}),
			);
		}
		if ("filePreviewMode" in next || "filePreviewWidth" in next) {
			localStorage.setItem(
				FILE_PREVIEW_KEY,
				JSON.stringify({
					mode: this.state.filePreviewMode,
					...(this.state.filePreviewWidth ? { width: this.state.filePreviewWidth } : {}),
				}),
			);
		}
		if (nodeChanged) {
			// Opening a workspace of an offline computer tries to reach it right away.
			const node = this.state.node;
			if (node !== LOCAL_NODE && this.state.nodes[node]?.connection !== "open") {
				queueMicrotask(() => this.retryNode(node));
			}
		}
		for (const listener of [...this.listeners]) listener();
	}

	/** Update one computer's state. */
	private patchNode(node: string, patch: Partial<NodeState>): void {
		if (patch.connection && patch.connection !== "open" && this.state.nodes[node]?.connection === "open") {
			const client = this.clients.get(node);
			if (client) {
				invalidateQuotaReads(client);
				clearQuotaDisplays(client);
			}
		}
		this.set((s) => ({ nodes: { ...s.nodes, [node]: { ...(s.nodes[node] ?? EMPTY_NODE), ...patch } } }));
	}

	get bridgeKind(): Bridge["kind"] {
		return this.bridge.kind;
	}

	start(): () => void {
		const recoveryTimer = setInterval(() => {
			for (const client of this.clients.values()) {
				if (client.state === "open") void recoverDueAccounts(client).catch(() => {});
			}
		}, 60_000);
		const off = this.bridge.onStatus((status) => this.onHostStatus(status));
		void this.bridge.status().then((status) => this.onHostStatus(status));
		const offUpdate = this.bridge.updates.onStatus((status) => this.onUpdateStatus(status));
		// The tray's “check for updates” is about this app: show this computer's page.
		const offOpen = this.bridge.updates.onOpen(() => this.openSettings("about", LOCAL_NODE));
		void this.bridge.updates.status().then((status) => this.onUpdateStatus(status));
		return () => {
			clearInterval(recoveryTimer);
			off();
			offUpdate();
			offOpen();
			if (this.statsTimer) clearInterval(this.statsTimer);
			this.statsTimer = undefined;
			this.teardownAll();
		};
	}

	// ---- host / connections ------------------------------------------------------------

	/** The client of the computer of the workspace on screen. */
	get client(): PierClient | undefined {
		return this.clients.get(this.state.node);
	}

	/** This computer's Pier Host (pairing, remote access, and the proxy to other computers). */
	private get localClient(): PierClient | undefined {
		return this.clients.get(LOCAL_NODE);
	}

	/**
	 * The open connection to the computer the settings screen manages (models, account,
	 * extensions, pi settings), or undefined while it cannot be reached.
	 */
	private get settingsClient(): PierClient | undefined {
		return this.openClient(this.state.settingsNode);
	}

	/** A computer's client, when this computer's host or the paired computer is connected. */
	private openClient(node: string): PierClient | undefined {
		const client = this.clients.get(node);
		if (!client) return undefined;
		return node === LOCAL_NODE || this.state.nodes[node]?.connection === "open" ? client : undefined;
	}

	/** The error for a call to the settings computer while it cannot be reached. */
	private settingsOffline(node = this.state.settingsNode): Error {
		return new Error(
			node === LOCAL_NODE ? "尚未连接到本机的 Pier Host" : `尚未连接到 ${this.nodeName(node)} 上的 Pier Host`,
		);
	}

	/** Whether the workspace on screen is on this computer (not a paired one). */
	get isLocalNode(): boolean {
		return this.state.node === LOCAL_NODE;
	}

	/** The computer a workspace belongs to (the one on screen when unknown). */
	nodeOf(workspaceId: string | undefined): string {
		return (workspaceId && this.state.workspaceNodes[workspaceId]) || this.state.node;
	}

	/** The client of the computer a workspace belongs to. */
	private clientFor(workspaceId: string): PierClient | undefined {
		return this.clients.get(this.nodeOf(workspaceId));
	}

	/** The client of a computer (`LOCAL_NODE` or a paired computer's id), e.g. for its terminals. */
	nodeClient(node: string): PierClient | undefined {
		return this.clients.get(node);
	}

	/** Display name of a computer (the one on screen by default). */
	nodeName(node = this.state.node): string {
		if (node === LOCAL_NODE) return this.state.localHostInfo?.hostName ?? "本机";
		const peer = this.state.peers.find((p) => p.id === node);
		if (peer) return peer.name;
		return this.state.nodes[node]?.hostInfo?.hostName ?? "另一台电脑";
	}

	/** Whether this computer may manage a computer's workspaces, policies and files. */
	canManage(node: string): boolean {
		return node === LOCAL_NODE || hostAllowsRemoteManagement(this.state.nodes[node]?.hostInfo);
	}

	/** This computer and every paired computer, for workspace pickers. */
	computers(): ComputerInfo[] {
		const { nodes, peers } = this.state;
		return [LOCAL_NODE, ...peers.map((p) => p.id)].map((id) => {
			const state = nodes[id] ?? EMPTY_NODE;
			return {
				id,
				name: this.nodeName(id),
				local: id === LOCAL_NODE,
				online: state.connection === "open" && this.state.host.state === "ready",
				canManage: this.canManage(id),
				state,
			};
		});
	}

	private onHostStatus(status: HostStatus): void {
		this.set({ host: status });
		const key = status.state === "ready" && status.url ? `${status.generation}|${status.url}` : undefined;
		if (key === this.clientKey) return;
		// Keep the lists on screen while the host restarts; they reload once it is back.
		this.teardownAll();
		if (key && status.url) {
			this.localUrl = status.url;
			this.localToken = status.token ?? undefined;
			this.clientKey = key;
			void this.connectLocal(status.url, status.token ?? undefined);
		}
	}

	/** Close every connection (the host stopped or restarted), keeping the lists on screen. */
	private teardownAll(): void {
		for (const node of [...this.clients.keys(), ...this.retryTimers.keys()]) this.closeNode(node);
		this.clientKey = undefined;
		this.localUrl = undefined;
		this.localToken = undefined;
		this.set({
			pairingRequests: [],
			pairing: undefined,
			peerPairings: {},
			auth: undefined,
			settingsSyncing: false,
		});
	}

	/** Dispose the live chats running on a computer. */
	private dropNodeChats(node: string): void {
		let dropped = false;
		for (const [id, chat] of this.chats) {
			if (this.chatNodes.get(chat) !== node) continue;
			this.dropChat(id);
			dropped = true;
		}
		if (dropped) this.set((s) => ({ chatsVersion: s.chatsVersion + 1 }));
	}

	/** Drop a computer's connection and live chats; its workspace list stays (last known). */
	private closeNode(node: string): void {
		clearTimeout(this.retryTimers.get(node));
		this.retryTimers.delete(node);
		this.retryAttempts.delete(node);
		this.dropNodeChats(node);
		const client = this.clients.get(node);
		this.clients.delete(node);
		client?.close();
		if (this.state.directoryPicker?.node === node) this.resolveDirectoryPicker(null);
		// A sign-in belongs to the connection that started it.
		if (this.state.auth && this.authNode === node) {
			this.authSeq++;
			this.set({ auth: undefined });
		}
		this.dropPeerPairing(node);
		if (this.state.nodes[node]) this.patchNode(node, { connection: "none" });
	}

	/** Forget a computer that is no longer paired: its connection, workspaces and selection. */
	private forgetNode(node: string): void {
		this.closeNode(node);
		this.forgetCachedChats((key) => key.startsWith(chatCacheKey(node, "")));
		const workspaceIds = new Set((this.state.nodes[node]?.workspaces ?? []).map((w) => w.id));
		this.set((s) => {
			const { [node]: _gone, ...nodes } = s.nodes;
			const selected = s.selectedWorkspaceId !== undefined && workspaceIds.has(s.selectedWorkspaceId);
			const target = s.newChat?.workspaceId !== undefined && workspaceIds.has(s.newChat.workspaceId);
			return {
				nodes,
				workspaceOrder: s.workspaceOrder.filter((id) => !workspaceIds.has(id)),
				...(selected ? { selectedWorkspaceId: undefined, selectedSessionId: undefined } : {}),
				...(target ? { newChat: {} } : {}),
				...(s.node === node ? { node: LOCAL_NODE } : {}),
				...(s.settingsNode === node
					? {
							settingsNode: LOCAL_NODE,
							settingsSync: s.settingsSync + 1,
							providers: s.localProviders,
							providersError: undefined,
							settingsSyncedAt: undefined,
							extensionProgress: undefined,
						}
					: {}),
				peerUpdates: Object.fromEntries(Object.entries(s.peerUpdates).filter(([id]) => id !== node)),
				taskData: Object.fromEntries(Object.entries(s.taskData).filter(([id]) => id !== node)),
				usageData: Object.fromEntries(Object.entries(s.usageData).filter(([id]) => id !== node)),
			};
		});
		this.saveNodeCache();
		this.fixSelection();
	}

	private async connectLocal(url: string, token: string | undefined): Promise<void> {
		const client = new PierClient({
			url,
			...(token ? { token } : {}),
			client: { name: "pier-desktop", version: APP_VERSION, platform: navigator.platform || "desktop" },
			requestTimeoutMs: 60_000,
			imageRefs: true,
		});
		this.clients.set(LOCAL_NODE, client);
		const current = () => this.localClient === client;
		let wasOpen = false;
		client.onState((state) => {
			if (!current()) return;
			// A reconnect re-runs `host.hello`: keep the host's info (version, name) current.
			this.patchNode(
				LOCAL_NODE,
				state === "open" && client.host ? { connection: state, hostInfo: client.host } : { connection: state },
			);
			if (state === "open") {
				if (wasOpen) {
					void this.reloadLocal();
					void this.loadWorkspaces(LOCAL_NODE);
				}
				wasOpen = true;
			}
		});
		client.onEvent((frame) => {
			if (current() && !frame.sessionId) this.onLocalEvent(frame);
		});
		try {
			const hello = await client.connect();
			if (!current()) return;
			this.patchNode(LOCAL_NODE, { hostInfo: hello.host, connectError: undefined });
			void this.reloadLocal();
			await this.loadWorkspaces(LOCAL_NODE);
		} catch (error) {
			if (current()) this.patchNode(LOCAL_NODE, { connectError: errorText(error) });
		}
	}

	/** Connect to every paired computer, and forget the ones no longer paired. */
	private syncPeers(): void {
		if (!this.localUrl || !this.localClient) return;
		const ids = new Set(this.state.peers.map((p) => p.id));
		for (const node of Object.keys(this.state.nodes)) {
			if (node !== LOCAL_NODE && !ids.has(node)) this.forgetNode(node);
		}
		for (const id of ids) {
			if (!this.clients.has(id) && !this.retryTimers.has(id) && !this.state.nodes[id]?.revoked) {
				void this.connectPeer(id);
			}
		}
	}

	/**
	 * Connect to a paired computer through this computer's host (`/peer/<id>` on the local
	 * gateway), which runs the encrypted channel. Retries while the computer is offline.
	 */
	private async connectPeer(node: string): Promise<void> {
		const url = this.localUrl;
		if (!url) return;
		// Chats on an earlier (failed) connection cannot recover: they reopen on the new one.
		this.dropNodeChats(node);
		this.clients.get(node)?.close();
		const client = new PierClient({
			url: `${url.replace(/\/+$/, "")}/peer/${encodeURIComponent(node)}`,
			...(this.localToken ? { token: this.localToken } : {}),
			client: { name: "pier-desktop", version: APP_VERSION, platform: navigator.platform || "desktop" },
			requestTimeoutMs: 60_000,
			imageRefs: true,
			heartbeatMs: 25_000,
			reconnect: { initialDelayMs: 500, maxDelayMs: 10_000 },
		});
		this.clients.set(node, client);
		const current = () => this.clients.get(node) === client;
		let wasOpen = false;
		this.patchNode(node, { connection: "connecting" });
		client.onState((state) => {
			if (!current()) return;
			// A reconnect re-runs `host.hello`: the computer may have been upgraded meanwhile, so
			// refresh its info (protocol version, name) instead of keeping the first answer.
			this.patchNode(
				node,
				state === "open"
					? { connection: state, connectError: undefined, ...(client.host ? { hostInfo: client.host } : {}) }
					: { connection: state },
			);
			if (state === "open") {
				this.retryAttempts.delete(node);
				if (wasOpen) {
					void this.loadWorkspaces(node);
					void this.loadPeerUpdate(node);
					if (node === this.state.settingsNode) void this.loadProviders(node);
				}
				wasOpen = true;
			} else {
				// That computer withdraws the code (and stops asking here) once this connection is gone.
				this.dropPeerPairing(node);
			}
		});
		client.onEvent((frame) => {
			if (current() && !frame.sessionId) this.onNodeEvent(node, frame);
		});
		client.onError(() => {
			if (current() && client.terminalClose?.code === CLOSE_DEVICE_REVOKED) this.markNodeRevoked(node);
		});
		try {
			const hello = await client.connect();
			if (!current()) return;
			this.patchNode(node, { hostInfo: hello.host, revoked: false, connectError: undefined });
			void this.loadPeerUpdate(node);
			if (node === this.state.settingsNode) void this.loadProviders(node);
			await this.loadWorkspaces(node);
		} catch (error) {
			if (!current()) return;
			if (client.terminalClose?.code === CLOSE_DEVICE_REVOKED) {
				this.markNodeRevoked(node);
				return;
			}
			if (error instanceof PierProtocolError && error.code === "NOT_FOUND") {
				// No longer paired on this computer: reloading the list forgets it.
				this.patchNode(node, { connection: "closed", connectError: errorText(error) });
				void this.loadPeers();
				return;
			}
			// The computer may be asleep or offline: keep trying, more often while it is on screen.
			this.patchNode(node, { connection: "reconnecting", connectError: errorText(error) });
			const attempt = this.retryAttempts.get(node) ?? 0;
			const cap = node === this.state.node ? 15_000 : 60_000;
			this.retryAttempts.set(node, attempt + 1);
			this.retryTimers.set(
				node,
				setTimeout(
					() => {
						this.retryTimers.delete(node);
						if (current()) void this.connectPeer(node);
					},
					Math.min(cap, 1000 * 2 ** attempt),
				),
			);
		}
	}

	private markNodeRevoked(node: string): void {
		clearTimeout(this.retryTimers.get(node));
		this.retryTimers.delete(node);
		this.clients.get(node)?.close();
		this.patchNode(node, {
			revoked: true,
			connection: "closed",
			connectError: `${this.nodeName(node)} 已移除这台电脑（或重置了 Pier），需要重新配对。`,
		});
	}

	/** Reconnect to a paired computer right away (the one on screen by default). */
	retryNode(node = this.state.node): void {
		if (node === LOCAL_NODE || !this.localClient || !this.state.peers.some((p) => p.id === node)) return;
		const state = this.state.nodes[node];
		if (state?.connection === "open" || state?.connection === "connecting") return;
		const client = this.clients.get(node);
		if (client && client.state === "reconnecting" && !this.retryTimers.has(node)) {
			client.reconnectNow();
			return;
		}
		clearTimeout(this.retryTimers.get(node));
		this.retryTimers.delete(node);
		this.retryAttempts.delete(node);
		void this.connectPeer(node);
	}

	/** Events of this computer's host. */
	private onLocalEvent(frame: EventFrame): void {
		const event = frame.event;
		this.onNodeEvent(LOCAL_NODE, frame);
		if (event.type === "remote.changed") {
			const remote = event.status as RemoteAccessStatus;
			// The code on screen is gone, or another window or a paired computer replaced it (1.84).
			const replaced =
				remote.pairingExpiresAt !== undefined &&
				this.state.pairing !== undefined &&
				remote.pairingExpiresAt !== this.state.pairing.expiresAt;
			this.set(remote.pairingActive && !replaced ? { remote } : { remote, pairing: undefined });
		} else if (event.type === "device.changed") {
			this.scheduleRefresh(DEVICES_KEY);
		} else if (event.type === "peer.changed") {
			this.scheduleRefresh(PEERS_KEY);
		}
	}

	/**
	 * A device presented a pairing code: this computer's (`LOCAL_NODE`), or one this computer
	 * generated on a paired computer (1.84).
	 */
	private onPairingRequest(node: string, request: PairingRequest): void {
		this.set((s) => ({
			pairingRequests: [
				...s.pairingRequests.filter((r) => !(r.node === node && r.id === request.id)),
				{ ...request, node },
			],
			...(node === LOCAL_NODE ? { pairing: undefined } : {}),
		}));
		// The code is used up.
		if (node !== LOCAL_NODE) this.clearPeerPairing(node);
	}

	private onPairingResolved(node: string, requestId: string, resolution: PairingResolution): void {
		const known = this.state.pairingRequests.find((r) => r.node === node && r.id === requestId);
		this.set((s) => ({ pairingRequests: s.pairingRequests.filter((r) => !(r.node === node && r.id === requestId)) }));
		if (!known) return;
		const where = node === LOCAL_NODE ? "" : `${this.nodeName(node)} · `;
		this.toast(
			resolution === "accepted" ? "info" : "warning",
			`${where}${known.device.name}：${PAIRING_RESULT_TEXT[resolution] ?? resolution}`,
		);
	}

	/** Events of any computer's host that concern its workspaces and sessions. */
	private onNodeEvent(node: string, frame: EventFrame): void {
		const event = frame.event;
		if (event.type === "pairing.request") this.onPairingRequest(node, event.request as PairingRequest);
		else if (event.type === "pairing.resolved") {
			this.onPairingResolved(node, String(event.requestId), event.resolution as PairingResolution);
		} else if (event.type === "workspace.changed") this.scheduleRefresh(`#workspaces:${node}`);
		else if (event.type === "task.changed") this.scheduleRefresh(`#tasks:${node}`);
		else if (event.type === "session.listChanged") this.scheduleRefresh(String(event.workspaceId));
		else if (event.type === "session.activity") {
			const workspaceId = String(event.workspaceId);
			const sessionId = String(event.sessionId);
			const state = event.state as SessionRunState;
			const pendingUi = Number(event.pendingUi) || 0;
			const listed = this.state.sessions[workspaceId];
			const next = listed && withSessionActivity(listed, sessionId, state, pendingUi);
			if (next) {
				this.set((s) => ({ sessions: { ...s.sessions, [workspaceId]: next } }));
				this.checkChats(workspaceId, sessionId);
			} else {
				this.scheduleRefresh(workspaceId);
			}
			// A run that ends (or pauses for an answer) has likely written files.
			if (state === "idle" || pendingUi > 0) this.bumpFiles(workspaceId);
		} else if (event.type === "runtime.accountQuotaUpdated") {
			const client = this.clients.get(node);
			if (client && isAccountRuntime(event.runtime) && typeof event.id === "string") {
				quotaDisplay(client, event.runtime, event.id).publish(event.quota as NativeQuotaSnapshot | undefined);
			}
		} else if (event.type === "update.status") {
			if (node !== LOCAL_NODE) this.onPeerUpdateStatus(node, event.status as AppUpdateStatus);
		} else if (event.type === "host.notice") {
			const message = String(event.message ?? "");
			this.toast(
				(event.level as Toast["level"]) ?? "info",
				node === LOCAL_NODE ? message : `${this.nodeName(node)}：${message}`,
			);
		} else if (event.type.startsWith("auth.")) {
			if (node === this.authNode) this.onAuthEvent(frame);
		} else {
			this.onSettingsEvent(node, frame);
		}
	}

	/** Events about pi's configuration, from this computer or the computer the settings screen manages. */
	private onSettingsEvent(node: string, frame: EventFrame): void {
		const event = frame.event;
		const managed = node === this.state.settingsNode;
		if (event.type === "provider.changed") {
			// This computer's providers also drive the main window's "no models" hints.
			if (managed || node === LOCAL_NODE) this.scheduleRefresh(`${PROVIDERS_KEY}${node}`);
			// Setting the default model writes the user settings.
			if (managed) this.set((s) => ({ piSettingsVersion: s.piSettingsVersion + 1 }));
		} else if (event.type === "runtime.changed") {
			const client = this.clients.get(node);
			if (client && isAccountRuntime(event.runtime)) {
				invalidateQuotaReads(client);
				// Older hosts have no per-account invalidation event.
				if (!hostSpeaks(client.host, 103)) clearQuotaDisplays(client, event.runtime);
			}
			// New-chat pickers may target a different computer than the settings page.
			this.set((s) => ({ agentConfigVersion: s.agentConfigVersion + 1 }));
			if (event.runtime === "pi") {
				// pi loaded after the host started listening (1.83), failed to, or was installed: the
				// host's pi version changed, and its sessions now list (a slow load may have timed out).
				void this.refreshHostInfo(node);
				this.scheduleRefresh(`#workspaces:${node}`);
			}
		} else if (!managed) {
			return;
		} else if (event.type === "extension.changed") {
			this.set((s) => ({
				extensionsVersion: s.extensionsVersion + 1,
				piSettingsVersion: s.piSettingsVersion + 1,
			}));
		} else if (event.type === "settings.changed") {
			this.set((s) => ({ piSettingsVersion: s.piSettingsVersion + 1 }));
		} else if (event.type === "agentConfig.changed" || event.type === "resources.changed") {
			this.set((s) => ({ agentConfigVersion: s.agentConfigVersion + 1 }));
		} else if (event.type === "extension.progress") {
			const { type: _type, ...progress } = event as unknown as ExtensionProgressState & { type: string };
			this.set({ extensionProgress: progress });
		}
	}

	/** Read a computer's `host.info` again (its pi version changes while it runs). */
	private async refreshHostInfo(node: string): Promise<void> {
		const client = this.openClient(node);
		if (!client) return;
		try {
			const info = await client.request("host.info");
			if (this.clients.get(node) === client) this.patchNode(node, { hostInfo: info });
		} catch {
			// The next connection's `host.hello` brings it.
		}
	}

	/** This computer's settings: remote access, devices, peers, providers. */
	private async reloadLocal(): Promise<void> {
		void this.loadRemote();
		void this.loadProviders(LOCAL_NODE);
		void this.loadPeers();
	}

	/** Remember paired computers' workspaces, to list them while those computers are offline. */
	private saveNodeCache(): void {
		const cache: Record<string, WorkspaceInfo[]> = {};
		for (const [node, state] of Object.entries(this.state.nodes)) {
			if (node !== LOCAL_NODE && state.workspaces.length) cache[node] = state.workspaces;
		}
		localStorage.setItem(NODE_WORKSPACES_KEY, JSON.stringify(cache));
	}

	/**
	 * Keep the selection and the new-chat target on existing workspaces. A workspace whose
	 * computer has not answered yet (offline, still connecting) stays selected.
	 */
	private fixSelection(removed: ReadonlySet<string> = new Set()): void {
		const { workspaces, workspaceNodes, nodes, selectedWorkspaceId, newChat } = this.state;
		const gone = (id: string | undefined) => {
			if (!id) return true;
			if (removed.has(id)) return true;
			if (id in workspaceNodes) return false;
			// Unknown: gone once every computer that could have it has answered.
			return Object.values(nodes).every((n) => n.workspacesLoaded || n.connection === "closed");
		};
		const patch: Partial<AppState> = {};
		const fallback = workspaces[0]?.id;
		if (selectedWorkspaceId && gone(selectedWorkspaceId)) {
			patch.selectedWorkspaceId = fallback;
			patch.selectedSessionId = undefined;
		} else if (!selectedWorkspaceId && fallback) patch.selectedWorkspaceId = fallback;
		if (newChat?.workspaceId && gone(newChat.workspaceId)) {
			const selected = patch.selectedWorkspaceId ?? selectedWorkspaceId;
			const target = selected && selected in workspaceNodes ? selected : fallback;
			patch.newChat = target ? { workspaceId: target } : {};
		}
		const selected = patch.selectedWorkspaceId;
		if (selected && this.state.expanded[selected] === undefined) {
			patch.expanded = { ...this.state.expanded, [selected]: true };
		}
		if (Object.keys(patch).length) this.set(patch);
	}

	/** Reconcile an authoritative list, including workspaces removed by another device. */
	private async loadWorkspaceList(node: string, client: PierClient): Promise<WorkspaceInfo[] | undefined> {
		const seq = (this.workspaceLoadSeq.get(node) ?? 0) + 1;
		this.workspaceLoadSeq.set(node, seq);
		const { workspaces } = await client.request("workspace.list");
		if (this.clients.get(node) !== client || this.workspaceLoadSeq.get(node) !== seq) return undefined;
		const removed = (this.state.nodes[node]?.workspaces ?? []).filter((w) => !workspaces.some((x) => x.id === w.id));
		this.patchNode(node, { workspaces, workspacesLoaded: true });
		for (const workspace of removed) this.forgetWorkspace(node, workspace.id);
		if (node !== LOCAL_NODE) this.saveNodeCache();
		this.fixSelection();
		return workspaces;
	}

	/** Load a computer's workspaces and sessions, including collapsed groups' running agents. */
	async loadWorkspaces(node = this.state.node): Promise<void> {
		const client = this.clients.get(node);
		if (!client) return;
		try {
			const workspaces = await this.loadWorkspaceList(node, client);
			if (!workspaces) return;
			void this.loadTasks(node);
			await Promise.all(workspaces.map((w) => this.refreshSessions(w.id)));
			if (this.clients.get(node) !== client) return;
			const { selectedSessionId, selectedWorkspaceId, sessions } = this.state;
			if (selectedSessionId && selectedWorkspaceId && workspaces.some((w) => w.id === selectedWorkspaceId)) {
				const list = sessions[selectedWorkspaceId];
				if (list && !list.some((s) => s.id === selectedSessionId)) this.set({ selectedSessionId: undefined });
			}
		} catch (error) {
			if (this.clients.get(node) !== client) return;
			// The connection dropped: everything loads again once it is back (`wasOpen`), and the
			// banner already says it is reconnecting.
			if (isConnectionLost(error)) return;
			const where = node === LOCAL_NODE ? "" : `${this.nodeName(node)} 的`;
			this.toast("error", `加载${where}工作区失败：${errorText(error)}`);
		}
	}

	private scheduleRefresh(key: string): void {
		clearTimeout(this.refreshTimers.get(key));
		this.refreshTimers.set(
			key,
			setTimeout(() => {
				this.refreshTimers.delete(key);
				if (key === DEVICES_KEY) void this.loadDevices();
				else if (key.startsWith(PROVIDERS_KEY)) void this.loadProviders(key.slice(PROVIDERS_KEY.length));
				else if (key === PEERS_KEY) void this.loadPeers();
				else if (key.startsWith("#workspaces:")) void this.loadWorkspaces(key.slice("#workspaces:".length));
				else if (key.startsWith("#tasks:")) void this.loadTasks(key.slice("#tasks:".length));
				else void this.refreshSessions(key);
			}, 150),
		);
	}

	/** Read-only settings snapshots, explicitly bound to the selected computer, never local fallback. */
	async remoteOverview(node: string) {
		const client = this.openClient(node);
		if (!client) throw new Error(`${this.nodeName(node)} 未连接`);
		const seq = this.peerPairingSeq.get(node);
		const [remote, { devices }, { peers }] = await Promise.all([
			client.request("remote.status"),
			client.request("device.list"),
			client.request("peer.list"),
		]);
		// The code generated from here expired, was used up, or was replaced there (1.84).
		const shown = this.state.peerPairings[node];
		if (
			shown &&
			!this.peerPairingStarts.has(node) &&
			this.peerPairingSeq.get(node) === seq &&
			(!remote.pairingActive || (remote.pairingExpiresAt !== undefined && remote.pairingExpiresAt !== shown.expiresAt))
		) {
			this.clearPeerPairing(node);
		}
		return { remote, devices, peers };
	}

	async hostLogs(node: string): Promise<string[]> {
		const client = this.openClient(node);
		if (!client) throw new Error(`${this.nodeName(node)} 未连接`);
		return (await client.request("host.logs")).lines;
	}

	// ---- remote access and devices (this computer) -------------------------------------

	async loadRemote(): Promise<void> {
		const client = this.localClient;
		if (!client) return;
		try {
			const [remote, { devices }] = await Promise.all([client.request("remote.status"), client.request("device.list")]);
			if (this.localClient === client) this.set({ remote, devices });
		} catch (error) {
			this.toast("error", `读取远程访问状态失败：${errorText(error)}`);
		}
	}

	private async loadDevices(): Promise<void> {
		const client = this.localClient;
		if (!client) return;
		try {
			const { devices } = await client.request("device.list");
			if (this.localClient === client) this.set({ devices });
		} catch {
			// Transient; the next device.changed or reconnect refreshes it.
		}
	}

	async configureRemote(
		patch: MethodParams<"remote.configure">,
		options: { rethrow?: boolean } = {},
	): Promise<RemoteAccessStatus | undefined> {
		if (options.rethrow) {
			const client = this.localClient;
			if (!client) throw new Error("尚未连接到本机的 Pier Host");
			const remote = await client.request("remote.configure", patch);
			this.set({ remote });
			return remote;
		}
		const remote = await this.callLocal("修改远程访问设置", (c) => c.request("remote.configure", patch));
		if (remote) this.set({ remote });
		return remote;
	}

	async startPairing(): Promise<void> {
		const pairing = await this.callLocal("生成配对码", (c) => c.request("pairing.start"));
		if (pairing) this.set({ pairing });
	}

	async cancelPairing(): Promise<void> {
		this.set({ pairing: undefined });
		await this.callLocal("取消配对", (c) => c.request("pairing.cancel"));
	}

	async respondPairing(requestId: string, accept: boolean, node: string = LOCAL_NODE): Promise<void> {
		this.set((s) => ({ pairingRequests: s.pairingRequests.filter((r) => !(r.node === node && r.id === requestId)) }));
		const result =
			node === LOCAL_NODE
				? await this.callLocal("回复配对请求", (c) => c.request("pairing.respond", { requestId, accept }))
				: await this.callWith(this.openClient(node), "回复配对请求", (c) =>
						c.request("pairing.respond", { requestId, accept }),
					);
		if (result && !result.accepted) this.toast("warning", "配对请求已失效（设备已断开、超时或已在那台电脑上处理）");
	}

	/**
	 * Generate a pairing code on a paired computer (1.84): that computer asks this window to
	 * confirm the device presenting it, and withdraws it when this connection closes.
	 */
	async startPeerPairing(node: string): Promise<void> {
		const client = this.openClient(node);
		const start = {};
		this.peerPairingStarts.set(node, start);
		const pairing = await this.callWith(client, `在 ${this.nodeName(node)} 上生成配对码`, (c) =>
			c.request("pairing.start"),
		);
		// A newer request, a cancel or a disconnect supersedes this answer.
		if (this.peerPairingStarts.get(node) !== start) return;
		this.peerPairingStarts.delete(node);
		if (!pairing || this.openClient(node) !== client) return;
		this.bumpPeerPairing(node);
		this.set((s) => ({ peerPairings: { ...s.peerPairings, [node]: pairing } }));
	}

	async cancelPeerPairing(node: string): Promise<void> {
		this.peerPairingStarts.delete(node);
		this.clearPeerPairing(node);
		const client = this.openClient(node);
		if (client) await this.callWith(client, "取消配对", (c) => c.request("pairing.cancel"));
	}

	private bumpPeerPairing(node: string): void {
		this.peerPairingSeq.set(node, (this.peerPairingSeq.get(node) ?? 0) + 1);
	}

	/** Stop showing the pairing code generated on a paired computer. */
	private clearPeerPairing(node: string): void {
		this.bumpPeerPairing(node);
		if (!this.state.peerPairings[node]) return;
		this.set((s) => {
			const { [node]: _gone, ...peerPairings } = s.peerPairings;
			return { peerPairings };
		});
	}

	/** The connection to a paired computer closed: its code and pending questions are gone there. */
	private dropPeerPairing(node: string): void {
		if (node === LOCAL_NODE) return;
		this.peerPairingStarts.delete(node);
		this.clearPeerPairing(node);
		if (this.state.pairingRequests.some((r) => r.node === node)) {
			this.set((s) => ({ pairingRequests: s.pairingRequests.filter((r) => r.node !== node) }));
		}
	}

	async revokeDevice(deviceId: string): Promise<void> {
		const result = await this.callLocal("移除设备", (c) => c.request("device.revoke", { deviceId }));
		if (result) this.set((s) => ({ devices: s.devices.filter((d) => d.id !== deviceId) }));
	}

	async renameDevice(deviceId: string, name: string): Promise<void> {
		const result = await this.callLocal("重命名设备", (c) => c.request("device.rename", { deviceId, name }));
		if (result) this.set((s) => ({ devices: s.devices.map((d) => (d.id === deviceId ? result.device : d)) }));
	}

	// ---- other computers ---------------------------------------------------------------

	async loadPeers(): Promise<void> {
		const client = this.localClient;
		if (!client) return;
		try {
			const { peers } = await client.request("peer.list");
			if (this.localClient !== client) return;
			this.set({ peers });
			this.syncPeers();
		} catch {
			// Transient; the next peer.changed or reconnect refreshes it.
		}
	}

	/**
	 * Pair with another computer from the link its Pier shows; its workspaces then appear in the
	 * sidebar. Resolves once the other computer's user allowed it; rejects with a user-facing
	 * message otherwise.
	 */
	async pairPeer(uri: string): Promise<PeerInfo> {
		const client = this.localClient;
		if (!client) throw new Error("尚未连接到本机的 Pier Host");
		let peer: PeerInfo;
		try {
			peer = (await client.request("peer.pair", { uri: uri.trim() }, { timeoutMs: 4 * 60_000 })).peer;
		} catch (error) {
			throw new Error(peerPairingErrorText(error));
		}
		this.peerAdded(peer, `已与 ${peer.name} 配对，它的工作区会出现在左侧列表中`);
		return peer;
	}

	private peerAdded(peer: PeerInfo, message: string): void {
		this.set((s) => ({ peers: [...s.peers.filter((p) => p.id !== peer.id), peer] }));
		this.toast("info", message);
		// Paired again after being removed there: connect afresh.
		this.closeNode(peer.id);
		this.patchNode(peer.id, { revoked: false, connectError: undefined });
		void this.connectPeer(peer.id);
		void this.loadPeers();
	}

	/**
	 * Add a Linux computer over SSH: this computer's Pier signs in, installs or starts Pier
	 * there when needed and pairs with it. Rejects with the host's `PierProtocolError` (its
	 * `data.reason`, e.g. `HOST_KEY_UNKNOWN`, tells the dialog what to ask).
	 */
	async sshAddPeer(
		params: Omit<MethodParams<"peer.sshAdd">, "operationId" | "mirrorPrefix">,
		operationId: string,
		onProgress: (progress: SshAddProgress) => void,
	): Promise<SshAddResult> {
		const client = this.localClient;
		if (!client) throw new Error("尚未连接到本机的 Pier Host");
		const off = client.onEvent((frame) => {
			const event = frame.event;
			if (event.type === "peer.sshProgress" && event.operationId === operationId)
				onProgress(event as unknown as SshAddProgress);
		});
		const mirrorPrefix = this.state.update.mirrorPrefix;
		let result: SshAddResult;
		try {
			result = await client.request(
				"peer.sshAdd",
				{ ...params, operationId, ...(mirrorPrefix ? { mirrorPrefix } : {}) },
				{ timeoutMs: 60 * 60_000 },
			);
		} finally {
			off();
		}
		const done = { installed: "已安装并添加", updated: "已更新并添加", started: "已启动并添加", existing: "已添加" }[
			result.action
		];
		this.peerAdded(result.peer, `${done} ${result.peer.name}，它的工作区会出现在左侧列表中`);
		return result;
	}

	cancelSshAddPeer(operationId: string): void {
		void this.localClient?.request("peer.sshCancel", { operationId }).catch(() => undefined);
	}

	openAddPeer(): void {
		this.set({ addPeerOpen: true });
	}

	closeAddPeer(): void {
		if (this.state.addPeerOpen) this.set({ addPeerOpen: false });
	}

	/**
	 * Change the addresses used to reach a paired computer (e.g. its IP changed) and reconnect
	 * to it right away. Rejects with a user-facing message.
	 */
	async updatePeerAddresses(peerId: string, addresses: string[], relays?: string[]): Promise<PeerInfo> {
		const client = this.localClient;
		if (!client) throw new Error("尚未连接到本机的 Pier Host");
		let peer: PeerInfo;
		try {
			peer = (await client.request("peer.update", { peerId, addresses, ...(relays ? { relays } : {}) })).peer;
		} catch (error) {
			throw new Error(`保存失败：${errorText(error)}`);
		}
		this.set((s) => ({ peers: s.peers.map((p) => (p.id === peer.id ? peer : p)) }));
		if (!this.state.nodes[peer.id]?.revoked) {
			this.closeNode(peer.id);
			this.patchNode(peer.id, { connectError: undefined });
			void this.connectPeer(peer.id);
		}
		return peer;
	}

	/** Forget a paired computer here (it keeps this computer in its device list until removed there). */
	async removePeer(peerId: string): Promise<void> {
		const result = await this.callLocal("移除电脑", (c) => c.request("peer.remove", { peerId }));
		if (!result) return;
		this.set((s) => ({ peers: s.peers.filter((p) => p.id !== peerId) }));
		this.forgetNode(peerId);
	}

	// ---- host usage (status bar) -------------------------------------------------------

	/**
	 * Sample host usage every few seconds until the returned stop function is called: the
	 * usage of the computer of the workspace on screen, and with `detail` also this computer's
	 * and every paired computer's (through the connections the sidebar keeps open anyway).
	 */
	watchHostStats(detail = false): () => void {
		const kind = detail ? "detail" : "summary";
		this.statsWatchers[kind] += 1;
		this.updateStatsTimer();
		void this.pollHostStats();
		let stopped = false;
		return () => {
			if (stopped) return;
			stopped = true;
			this.statsWatchers[kind] -= 1;
			this.updateStatsTimer();
		};
	}

	private updateStatsTimer(): void {
		const active = this.statsWatchers.summary + this.statsWatchers.detail > 0;
		if (active && !this.statsTimer) {
			this.statsTimer = setInterval(() => void this.pollHostStats(), HOST_STATS_INTERVAL_MS);
		} else if (!active && this.statsTimer) {
			clearInterval(this.statsTimer);
			this.statsTimer = undefined;
		}
	}

	private async pollHostStats(): Promise<void> {
		if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
		const nodes = new Set([statusBarNode(this.state)]);
		if (this.statsWatchers.detail > 0) {
			nodes.add(LOCAL_NODE);
			for (const peer of this.state.peers) nodes.add(peer.id);
		}
		await Promise.all([...nodes].map((node) => this.sampleHost(node)));
	}

	private setHostStats(node: string, entry: HostStatsEntry): void {
		const current = this.state.hostStats[node];
		if (current && current.state === entry.state && current.stats === entry.stats && current.error === entry.error) {
			return;
		}
		this.set((s) => ({ hostStats: { ...s.hostStats, [node]: entry } }));
	}

	private async sampleHost(node: string): Promise<void> {
		const client = this.clients.get(node);
		if (client?.state !== "open" || !client.host) {
			const state = this.state.nodes[node];
			const connecting = (!state || state.connection === "connecting") && !state?.connectError;
			this.setHostStats(
				node,
				connecting
					? { state: "loading" }
					: { state: "offline", ...(state?.connectError ? { error: state.connectError } : {}) },
			);
			return;
		}
		if (!hostReportsStats(client.host)) {
			this.setHostStats(node, { state: "unsupported" });
			return;
		}
		if (this.statsBusy.has(node)) return;
		this.statsBusy.add(node);
		try {
			const stats = await client.request("host.stats", {}, { timeoutMs: 10_000 });
			if (this.clients.get(node) === client) this.setHostStats(node, { state: "ok", stats });
		} catch (error) {
			if (this.clients.get(node) === client) this.setHostStats(node, { state: "error", error: errorText(error) });
		} finally {
			this.statsBusy.delete(node);
		}
	}

	// ---- models and providers (the computer the settings screen manages) ----------------

	/**
	 * Read a computer's providers: this computer's feed the main window's hints, the managed
	 * computer's (`settingsNode`, the default) the settings screen. Resolves to whether it worked.
	 */
	async loadProviders(node = this.state.settingsNode, report = false): Promise<boolean> {
		const client = this.openClient(node);
		if (!client) return false;
		try {
			const providers = await client.request("provider.list");
			if (this.clients.get(node) !== client) return false;
			this.set((s) => ({
				...(node === LOCAL_NODE ? { localProviders: providers } : {}),
				...(node === s.settingsNode ? { providers, providersError: undefined, settingsSyncedAt: Date.now() } : {}),
			}));
			return true;
		} catch (error) {
			// Without providers on screen the models page shows the error itself (e.g. pi is missing).
			const inline = this.clients.get(node) === client && node === this.state.settingsNode && !this.state.providers;
			if (inline) this.set({ providersError: errorText(error) });
			else if (report || (node === this.state.settingsNode && this.state.settings === "models")) {
				const where = node === LOCAL_NODE ? "" : `${this.nodeName(node)} 的`;
				this.toast("error", `读取${where}模型配置失败：${errorText(error)}`);
			}
			return false;
		}
	}

	/** Open the models page for a computer (the one the settings screen manages by default). */
	openModels(node?: string): void {
		this.openSettings("models", node);
	}

	/** Models with usable credentials on the computer the settings screen manages. */
	async availableModels(): Promise<ModelInfo[]> {
		const client = this.settingsClient;
		if (!client) return [];
		return (await client.request("model.list")).models;
	}

	async setDefaultModel(provider: string, modelId: string): Promise<void> {
		const node = this.state.settingsNode;
		const result = await this.callSettings("设置默认模型", (c) => c.request("model.setDefault", { provider, modelId }));
		if (result) void this.loadProviders(node);
	}

	async startLogin(provider: ProviderInfo, method: AuthMethod): Promise<void> {
		const node = this.state.settingsNode;
		const client = this.settingsClient;
		if (!client) {
			this.toast("error", `登录失败：${this.settingsOffline().message}`);
			return;
		}
		if (this.state.auth?.flowId) void this.cancelLogin();
		const seq = ++this.authSeq;
		this.authNode = node;
		this.authBacklog = [];
		this.set({ auth: { providerId: provider.id, providerName: provider.name, method, notices: [] } });
		try {
			const { flowId } = await client.request("provider.login", { providerId: provider.id, method });
			if (seq !== this.authSeq || !this.state.auth || this.state.auth.flowId) {
				// Closed (or replaced) while starting: stop the orphaned sign-in.
				await client.request("provider.loginCancel", { flowId }).catch(() => undefined);
				return;
			}
			this.set((s) => (s.auth ? { auth: { ...s.auth, flowId } } : {}));
			const backlog = this.authBacklog.filter((f) => f.event.flowId === flowId);
			this.authBacklog = [];
			for (const frame of backlog) this.onAuthEvent(frame);
		} catch (error) {
			if (seq === this.authSeq) this.set((s) => (s.auth ? { auth: { ...s.auth, error: errorText(error) } } : {}));
		}
	}

	private onAuthEvent(frame: EventFrame): void {
		const event = frame.event;
		const auth = this.state.auth;
		if (!auth) return;
		if (!auth.flowId) {
			this.authBacklog.push(frame);
			return;
		}
		if (event.flowId !== auth.flowId) return;
		if (event.type === "auth.prompt") {
			this.set({ auth: { ...auth, prompt: event.prompt as AuthPromptInfo } });
		} else if (event.type === "auth.promptClosed") {
			if (auth.prompt?.id === event.promptId) {
				const { prompt: _p, ...rest } = auth;
				this.set({ auth: rest });
			}
		} else if (event.type === "auth.notice") {
			const notice = event.notice as AuthNotice;
			if (notice.type === "auth_url" && !this.openedAuthUrls.has(notice.url)) {
				this.openedAuthUrls.add(notice.url);
				this.openExternal(notice.url);
			}
			this.set({ auth: { ...auth, notices: [...auth.notices, notice].slice(-20) } });
		} else if (event.type === "auth.done") {
			if (event.ok) {
				const defaultModel = event.defaultModel as DefaultModelRef | undefined;
				this.set({ auth: undefined });
				this.toast(
					"info",
					`${auth.method === "oauth" ? "已登录" : "已保存 API Key："}${auth.providerName}${
						defaultModel ? `，默认模型设为 ${defaultModel.modelId}` : ""
					}`,
				);
			} else if (event.cancelled) {
				this.set({ auth: undefined });
			} else {
				const { prompt: _p, ...rest } = auth;
				this.set({ auth: { ...rest, error: String(event.error ?? "登录失败") } });
			}
			void this.loadProviders(this.authNode);
		}
	}

	async answerAuthPrompt(value: string): Promise<void> {
		const auth = this.state.auth;
		if (!auth?.flowId || !auth.prompt) return;
		const promptId = auth.prompt.id;
		const { prompt: _p, ...rest } = auth;
		this.set({ auth: rest });
		await this.callWith(this.clients.get(this.authNode), "提交", (c) =>
			c.request("provider.loginRespond", { flowId: auth.flowId as string, promptId, value }),
		);
	}

	async cancelLogin(): Promise<void> {
		const auth = this.state.auth;
		this.authSeq++;
		this.set({ auth: undefined });
		if (auth?.flowId && !auth.error) {
			const client = this.clients.get(this.authNode);
			await client?.request("provider.loginCancel", { flowId: auth.flowId }).catch(() => undefined);
		}
	}

	async logoutProvider(provider: ProviderInfo): Promise<void> {
		const node = this.state.settingsNode;
		const result = await this.callSettings("移除凭据", (c) =>
			c.request("provider.logout", { providerId: provider.id }),
		);
		if (result) {
			this.toast("info", result.removed ? `已移除 ${provider.name} 的凭据` : `${provider.name} 没有可移除的凭据`);
			void this.loadProviders(node);
		}
	}

	/**
	 * Save a custom endpoint on a computer (the one the settings screen manages by default).
	 * Throws so the form can show the error next to the fields.
	 */
	async saveCustomProvider(
		provider: CustomProvider,
		key: { apiKey?: string | undefined; apiKeyRef?: string | undefined },
		create: boolean,
		node = this.state.settingsNode,
	): Promise<void> {
		const client = this.openClient(node);
		if (!client) {
			throw new Error(
				node === LOCAL_NODE ? "尚未连接到本机的 Pier Host" : `尚未连接到 ${this.nodeName(node)} 上的 Pier Host`,
			);
		}
		const result = await client.request("provider.saveCustom", {
			provider,
			...(key.apiKeyRef ? { apiKeyRef: key.apiKeyRef } : key.apiKey ? { apiKey: key.apiKey } : {}),
			create,
		});
		this.toast(
			"info",
			`已保存 ${result.provider.name}${result.defaultModel ? `，默认模型设为 ${result.defaultModel.modelId}` : ""}`,
		);
		await this.loadProviders(node);
	}

	async removeCustomProvider(provider: ProviderInfo): Promise<void> {
		const node = this.state.settingsNode;
		const result = await this.callSettings("删除服务商", (c) =>
			c.request("provider.removeCustom", { providerId: provider.id }),
		);
		if (result?.removed) {
			this.toast("info", `已删除 ${provider.name}`);
			void this.loadProviders(node);
		}
	}

	/** Remove a personal-center provider, rejecting so its group row can remain on failure. */
	async removeAccountGroupProvider(provider: ProviderInfo): Promise<void> {
		const node = this.state.settingsNode;
		const client = this.openClient(node);
		if (!client) throw new Error(this.settingsOffline().message);
		await client.request("provider.removeCustom", { providerId: provider.id });
		await this.loadProviders(node);
	}

	/** Models offered by an endpoint. Throws with the host's message. */
	async probeModels(params: {
		api: CustomProviderApi;
		baseUrl: string;
		apiKey?: string;
		apiKeyRef?: string;
		providerId?: string;
	}): Promise<CustomModel[]> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return (await client.request("provider.probeModels", params, { timeoutMs: 30_000 })).models;
	}

	// ---- personal center ---------------------------------------------------------------

	/**
	 * Call a loopback relay method (`loopback.*`, 1.28) on this computer's host, which catches a
	 * browser sign-in's redirect for another computer. Throws with the host's message.
	 */
	loopback<M extends Extract<MethodName, `loopback.${string}`>>(
		method: M,
		params: MethodParams<M>,
		timeoutMs = 45_000,
	): Promise<MethodResult<M>> {
		const client = this.localClient;
		if (!client) return Promise.reject(new Error("尚未连接到本机的 Pier Host"));
		return (client.request as (m: M, p: MethodParams<M>, o: { timeoutMs: number }) => Promise<MethodResult<M>>)(
			method,
			params,
			{ timeoutMs },
		);
	}

	/**
	 * Call a cloud account method (`account.*`) on the computer the settings screen manages.
	 * Throws with the host's message.
	 */
	account<M extends Extract<MethodName, `account.${string}`>>(
		method: M,
		params: MethodParams<M>,
		timeoutMs = 45_000,
	): Promise<MethodResult<M>> {
		const client = this.settingsClient;
		if (!client) return Promise.reject(this.settingsOffline());
		return (client.request as (m: M, p: MethodParams<M>, o: { timeoutMs: number }) => Promise<MethodResult<M>>)(
			method,
			params,
			{ timeoutMs },
		);
	}

	/**
	 * Move the 云链API providers of the computer the settings screen manages to the line at
	 * `siteUrl` (their keys stay). Providers whose Base URL was changed by hand are left alone.
	 * Resolves to the number of providers moved.
	 */
	async moveYunlianProviders(siteUrl: string): Promise<number> {
		const node = this.state.settingsNode;
		const client = this.openClient(node);
		if (!client) return 0;
		const { providers } = await client.request("provider.list");
		const moved = movedToLine(providers, siteUrl);
		for (const provider of moved) await client.request("provider.saveCustom", { provider, create: false });
		if (moved.length) await this.loadProviders(node);
		return moved.length;
	}

	async refreshSessions(workspaceId: string): Promise<void> {
		const node = this.nodeOf(workspaceId);
		const client = this.clients.get(node);
		// An offline computer's lists load once it is connected again.
		if (!client || this.state.nodes[node]?.connection !== "open") return;
		// A removed workspace can still get a late refresh (closing its sessions announces list
		// changes); its list is gone, so there is nothing to load or report.
		const known = () => this.state.workspaceNodes[workspaceId] === node;
		if (!known()) return;
		const current = () => this.clients.get(node) === client && known();
		try {
			const { sessions } = await client.request("session.list", { workspaceId });
			if (!current()) return;
			this.set((s) => ({ sessions: { ...s.sessions, [workspaceId]: sessions } }));
			this.checkChats(workspaceId);
		} catch (error) {
			if (!current()) return;
			// One per workspace each time the connection drops; the lists reload once it is back.
			if (isConnectionLost(error)) return;
			if (error instanceof PierProtocolError && error.code === "NOT_FOUND") {
				// Session-close events can beat workspace.changed to the UI. Confirm removal
				// against the host before reporting an error, without recursively reloading sessions.
				try {
					const workspaces = await this.loadWorkspaceList(node, client);
					if (!workspaces || !current()) return;
				} catch {
					if (!current()) return;
				}
			}
			this.toast("error", `加载会话列表失败：${errorText(error)}`);
		}
	}

	restartHost(): void {
		void this.bridge.restartHost();
	}

	/** Always controls this computer's shell, regardless of the selected host. */
	autostartStatus(): Promise<boolean> {
		return this.bridge.autostart?.status() ?? Promise.reject(new Error("开机自启仅在桌面应用中可用"));
	}

	setAutostartEnabled(enabled: boolean): Promise<boolean> {
		return this.bridge.autostart?.setEnabled(enabled) ?? Promise.reject(new Error("开机自启仅在桌面应用中可用"));
	}

	// ---- toasts ------------------------------------------------------------------------

	toast(level: Toast["level"], message: string): void {
		const id = this.nextToastId++;
		this.set((s) => ({ toasts: [...s.toasts, { id, level, message }].slice(-5) }));
		setTimeout(() => this.dismissToast(id), level === "error" ? 10_000 : 5_000);
	}

	dismissToast(id: number): void {
		this.set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
	}

	/** Call this computer's host (pairing, remote access), reporting failures as a toast. */
	private callLocal<T>(action: string, fn: (client: PierClient) => Promise<T>): Promise<T | undefined> {
		return this.callWith(this.localClient, action, fn);
	}

	/** Call the host of the computer the settings screen manages, reporting failures as a toast. */
	private async callSettings<T>(action: string, fn: (client: PierClient) => Promise<T>): Promise<T | undefined> {
		const client = this.settingsClient;
		if (!client) {
			this.toast("error", `${action}失败：${this.settingsOffline().message}`);
			return undefined;
		}
		return this.callWith(client, action, fn);
	}

	private async callWith<T>(
		client: PierClient | undefined,
		action: string,
		fn: (client: PierClient) => Promise<T>,
	): Promise<T | undefined> {
		if (!client) {
			this.toast("error", `${action}失败：尚未连接到 Pier Host`);
			return undefined;
		}
		try {
			return await fn(client);
		} catch (error) {
			this.toast("error", `${action}失败：${errorText(error)}`);
			return undefined;
		}
	}

	// ---- pi settings files ---------------------------------------------------------------

	/** Read the user settings, plus a workspace's project settings; rejects with the host's error. */
	async getPiSettings(workspaceId?: string): Promise<PiSettingsResult> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("settings.get", workspaceId ? { workspaceId } : {});
	}

	/** npm, pnpm and bun found on the managed computer, for pi's `npmCommand`; rejects with the host's error. */
	async detectPackageManagers(): Promise<PackageManagerInfo[]> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		const result = await client.request("host.packageManagers", {}, { timeoutMs: 20_000 });
		return result.managers;
	}

	/** Set (or, without `value`, remove) settings in one file. Failures are reported as a toast. */
	async updatePiSettings(
		scope: ExtensionScope,
		workspaceId: string | undefined,
		changes: Array<{ path: string[]; value?: unknown }>,
		reload = true,
	): Promise<PiSettingsChangeResult | undefined> {
		const result = await this.callSettings("保存设置", (c) =>
			c.request("settings.update", {
				scope,
				...(scope === "project" && workspaceId ? { workspaceId } : {}),
				changes,
				reload,
			}),
		);
		if (result) this.reportSettingsReload(result.reload);
		return result;
	}

	/** Replace a settings file with `text`; rejects with the host's error (e.g. `CONFLICT`). */
	async writePiSettings(
		scope: ExtensionScope,
		workspaceId: string | undefined,
		text: string,
		expectedModifiedAt?: string,
	): Promise<PiSettingsChangeResult> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		const result = await client.request("settings.write", {
			scope,
			...(scope === "project" && workspaceId ? { workspaceId } : {}),
			text,
			...(expectedModifiedAt ? { expectedModifiedAt } : {}),
		});
		this.reportSettingsReload(result.reload);
		return result;
	}

	// ---- Claude Code and Codex configuration files ----------------------------------------

	/** `pi` needs protocol 1.61. */
	async getAgentInstallation(
		runtime: AgentInstallRuntime,
		refresh = false,
	): Promise<MethodResult<"runtime.installStatus">> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("runtime.installStatus", { runtime, ...(refresh ? { refresh } : {}) });
	}

	/** pi and OpenCode need protocol 1.73; Claude Code and Codex 1.56. */
	async setAgentAutoUpdate(runtime: AgentInstallRuntime, enabled: boolean): Promise<void> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		await client.request("runtime.setAutoUpdate", { runtime, enabled });
	}

	async updateNativeAccount(params: MethodParams<"runtime.updateAccount">) {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return (await client.request("runtime.updateAccount", params)).accounts;
	}

	async loginNativeAccount(
		params: MethodParams<"runtime.loginStart">,
		signal: AbortSignal,
		ready: (prompt: LoginPrompt) => void,
	) {
		const client = this.settingsClient;
		const local = this.localClient;
		if (!client || !local) throw this.settingsOffline();
		return runNativeLogin(client, local, this.state.settingsNode !== LOCAL_NODE, params, signal, (prompt) => {
			ready(prompt);
			void this.bridge.openExternal(prompt.authorizeUrl).catch(() => {
				/* The panel lets the user retry. */
			});
		});
	}

	async nativeAccountStatus(runtime: MethodParams<"runtime.accountStatus">["runtime"], id: string) {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return (await client.request("runtime.accountStatus", { runtime, id })).status;
	}

	async nativeAccountQuota(
		runtime: MethodParams<"runtime.accountQuota">["runtime"],
		id: string,
		signal: AbortSignal,
		workspaceNode?: string,
		mode: QuotaDisplayMode = "display",
	) {
		// A conversation may be running on a different computer from the one selected in settings.
		const target = () => this.openClient(workspaceNode ?? this.state.settingsNode);
		const client = target();
		if (!client) throw this.settingsOffline(workspaceNode);
		// Each read launches a CLI. Discard queued reads when their view or connection goes away.
		while (this.quotaReads.size >= 3 && !signal.aborted) await Promise.race(this.quotaReads).catch(() => {});
		signal.throwIfAborted();
		if (client !== target()) throw this.settingsOffline(workspaceNode);
		return quotaDisplay(client, runtime, id).read(mode, async () => {
			const request = readAccountQuota(client, runtime, id, { mode });
			this.quotaReads.add(request);
			try {
				return await request;
			} finally {
				this.quotaReads.delete(request);
			}
		});
	}

	async proxySources() {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("runtime.proxySources");
	}

	async testProxyNode(id: string) {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("runtime.testProxyNode", { id }, { timeoutMs: 20_000 });
	}

	async updateProxySources(change: MethodParams<"runtime.updateProxySources">) {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("runtime.updateProxySources", change, {
			timeoutMs: change.action === "install" ? 200_000 : 30_000,
		});
	}

	async setAgentAccountProxy(runtime: MethodParams<"runtime.setAccountProxy">["runtime"], proxy: string | null) {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("runtime.setAccountProxy", { runtime, proxy });
	}

	/** Whether the managed computer predicts the next prompt after each reply (protocol 1.76). */
	async getPromptSuggestions(): Promise<boolean> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return (await client.request("suggestions.get", {})).enabled;
	}

	async setPromptSuggestions(enabled: boolean): Promise<boolean> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return (await client.request("suggestions.set", { enabled })).enabled;
	}

	/**
	 * How the computer of `workspaceId` writes progress updates (protocol 1.78); without it, the
	 * computer the settings manage.
	 */
	async getProgressSettings(workspaceId?: string): Promise<ProgressSettings> {
		return this.progressClient(workspaceId).request("progress.get", {});
	}

	async setProgressSettings(
		patch: { enabled?: boolean; everySteps?: number },
		workspaceId?: string,
	): Promise<ProgressSettings> {
		return this.progressClient(workspaceId).request("progress.set", patch);
	}

	private progressClient(workspaceId: string | undefined): PierClient {
		if (!workspaceId) {
			const client = this.settingsClient;
			if (!client) throw this.settingsOffline();
			return client;
		}
		const node = this.nodeOf(workspaceId);
		const client = this.openClient(node);
		if (!client) {
			throw new Error(
				node === LOCAL_NODE ? "尚未连接到本机的 Pier Host" : `尚未连接到 ${this.nodeName(node)} 上的 Pier Host`,
			);
		}
		return client;
	}

	/** `source` needs protocol 1.50; older Hosts always download from the official route. */
	async installAgent(
		runtime: AgentInstallRuntime,
		source?: AgentInstallSource,
	): Promise<MethodResult<"runtime.install">> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("runtime.install", { runtime, ...(source ? { source } : {}) });
	}

	/** The agent runtimes of the computer the settings screen manages (1.22). */
	async listSettingsRuntimes(): Promise<AgentRuntimeInfo[]> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return (await client.request("runtime.list", {})).runtimes;
	}

	/** Models offered by an agent on the computer the settings screen manages. */
	async listAgentModels(runtime: AgentConfigRuntime): Promise<MethodResult<"model.list">> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("model.list", { runtime });
	}

	/** Read a runtime's user file, plus a workspace's files; rejects with the host's error. */
	async getAgentConfig(runtime: AgentConfigRuntime, workspaceId?: string): Promise<AgentConfigResult> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("agentConfig.get", { runtime, ...(workspaceId ? { workspaceId } : {}) });
	}

	async resourceRequest<M extends ResourceMethod>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request(method, params, { timeoutMs: resourceRequestTimeoutMs(method) });
	}

	/** Set (or, without `value`, remove) settings in one file. Failures are reported as a toast. */
	async updateAgentConfig(
		runtime: AgentConfigRuntime,
		scope: AgentConfigScope,
		workspaceId: string | undefined,
		changes: Array<{ path: string[]; value?: unknown }>,
	): Promise<AgentConfigChangeResult | undefined> {
		return this.callSettings("保存设置", (c) =>
			c.request("agentConfig.update", {
				runtime,
				scope,
				...(scope !== "user" && workspaceId ? { workspaceId } : {}),
				changes,
			}),
		);
	}

	/**
	 * Change a runtime's user file with edits that may carry token key references (protocol
	 * 1.25), e.g. to point it at a personal-center group. Throws with the host's message.
	 */
	async updateAgentUserConfig(
		runtime: AgentConfigRuntime,
		changes: Array<{ path: string[]; value?: unknown; apiKeyRef?: string }>,
	): Promise<AgentConfigChangeResult> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("agentConfig.update", { runtime, scope: "user", changes });
	}

	/** Replace one file with `text`; rejects with the host's error (e.g. `CONFLICT`). */
	async writeAgentConfig(
		runtime: AgentConfigRuntime,
		scope: AgentConfigScope,
		workspaceId: string | undefined,
		text: string,
		expectedModifiedAt?: string,
	): Promise<AgentConfigChangeResult> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("agentConfig.write", {
			runtime,
			scope,
			...(scope !== "user" && workspaceId ? { workspaceId } : {}),
			text,
			...(expectedModifiedAt ? { expectedModifiedAt } : {}),
		});
	}

	/** Mention sessions that did not pick up a settings change (reloaded ones need no toast). */
	private reportSettingsReload(reload: ExtensionReloadSummary): void {
		const parts: string[] = [];
		if (reload.pending) parts.push(`${reload.pending} 个会话正在运行，完成后在会话中执行 /reload 生效`);
		if (reload.failed) parts.push(`${reload.failed} 个会话重新加载失败（详见日志）`);
		if (parts.length) this.toast(reload.failed ? "warning" : "info", `设置已保存；${parts.join("；")}`);
	}

	// ---- pi extensions and packages -----------------------------------------------------

	/** List extensions and packages (user settings, plus a workspace's project settings); rejects with the host's error. */
	async listExtensions(workspaceId?: string): Promise<ExtensionListResult> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("extension.list", workspaceId ? { workspaceId } : {});
	}

	/** Tell the user about sessions that still run the old extensions. */
	private reportReload(done: string, reload: ExtensionReloadSummary): void {
		const parts = [done];
		if (reload.reloaded) parts.push(`已重新加载 ${reload.reloaded} 个打开的会话`);
		if (reload.pending) parts.push(`${reload.pending} 个会话正在运行，完成后在会话中执行 /reload 生效`);
		if (reload.failed) parts.push(`${reload.failed} 个会话重新加载失败（详见日志）`);
		this.toast(reload.failed ? "warning" : "info", parts.join("；"));
	}

	private async extensionOperation<T extends { reload: ExtensionReloadSummary }>(
		action: string,
		done: string,
		fn: (client: PierClient) => Promise<T>,
	): Promise<T | undefined> {
		this.set({ extensionProgress: undefined });
		const result = await this.callSettings(action, fn);
		this.set({ extensionProgress: undefined });
		if (result) this.reportReload(done, result.reload);
		return result;
	}

	async installExtension(
		source: string,
		scope: ExtensionScope,
		workspaceId?: string,
	): Promise<ExtensionPackageInfo | undefined | false> {
		const result = await this.extensionOperation("安装", `已安装 ${source}`, (c) =>
			c.request(
				"extension.install",
				{ source, scope, ...(workspaceId ? { workspaceId } : {}) },
				{ timeoutMs: 15 * 60_000 },
			),
		);
		return result ? result.package : false;
	}

	async removeExtensionPackage(pkg: ExtensionPackageInfo, workspaceId?: string): Promise<boolean> {
		const result = await this.extensionOperation("移除", `已移除 ${pkg.name ?? pkg.source}`, (c) =>
			c.request(
				"extension.remove",
				{ source: pkg.source, scope: pkg.scope, ...(workspaceId ? { workspaceId } : {}) },
				{ timeoutMs: 5 * 60_000 },
			),
		);
		return result?.removed ?? false;
	}

	async updateExtensions(source?: string, workspaceId?: string): Promise<boolean> {
		const result = await this.extensionOperation("更新", source ? `已更新 ${source}` : "已更新所有扩展包", (c) =>
			c.request(
				"extension.update",
				{ ...(source ? { source } : {}), ...(workspaceId ? { workspaceId } : {}) },
				{ timeoutMs: 15 * 60_000 },
			),
		);
		return result !== undefined;
	}

	async checkExtensionUpdates(workspaceId?: string): Promise<ExtensionUpdateInfo[] | undefined> {
		const result = await this.callSettings("检查更新", (c) =>
			c.request("extension.checkUpdates", workspaceId ? { workspaceId } : {}, { timeoutMs: 5 * 60_000 }),
		);
		return result?.updates;
	}

	async setExtensionEnabled(
		resource: ExtensionResourceInfo,
		enabled: boolean,
		workspaceId?: string,
	): Promise<ExtensionResourceInfo | undefined> {
		const result = await this.extensionOperation(
			enabled ? "启用" : "停用",
			`已${enabled ? "启用" : "停用"} ${resource.name}`,
			(c) =>
				c.request("extension.setEnabled", {
					type: resource.type as ExtensionResourceType,
					path: resource.path,
					enabled,
					...(workspaceId ? { workspaceId } : {}),
				}),
		);
		return result?.resource;
	}

	async deleteExtension(resource: ExtensionResourceInfo, workspaceId?: string): Promise<boolean> {
		const result = await this.extensionOperation(
			"删除",
			resource.source === "auto" ? `已删除 ${resource.name}（已移到 Pier 回收站）` : `已从配置中移除 ${resource.name}`,
			(c) =>
				c.request("extension.delete", {
					type: resource.type,
					path: resource.path,
					...(workspaceId ? { workspaceId } : {}),
				}),
		);
		return result?.deleted ?? false;
	}

	/**
	 * Search the pi package gallery (pi.dev/packages) from the computer the settings screen
	 * manages; rejects with the host's error.
	 */
	async searchExtensionCatalog(params: {
		query?: string;
		type?: ExtensionCatalogType;
		sort?: ExtensionCatalogSort;
		page?: number;
	}): Promise<ExtensionCatalogResult> {
		const client = this.settingsClient;
		if (!client) throw this.settingsOffline();
		return client.request("extension.search", params, { timeoutMs: 45_000 });
	}

	// ---- workspaces --------------------------------------------------------------------

	/** Move a sidebar group without changing its host, sessions or current selection. */
	moveWorkspace(workspaceId: string, targetId: string, position: "before" | "after"): void {
		const { workspaces, workspaceOrder } = this.state;
		if (
			workspaceId === targetId ||
			!workspaces.some((w) => w.id === workspaceId) ||
			!workspaces.some((w) => w.id === targetId)
		) {
			return;
		}
		// Keep saved entries for computers that are still loading, so reordering another group
		// cannot erase their positions. Previously unseen workspaces join at the end.
		const order = [...new Set([...workspaceOrder, ...workspaces.map((w) => w.id)])].filter((id) => id !== workspaceId);
		order.splice(order.indexOf(targetId) + (position === "after" ? 1 : 0), 0, workspaceId);
		if (order.some((id, index) => id !== workspaceOrder[index]) || order.length !== workspaceOrder.length) {
			this.set({ workspaceOrder: order });
		}
	}

	toggleSidebar(open = !this.state.sidebar): void {
		if (open !== this.state.sidebar) this.set({ sidebar: open });
	}

	toggleRunningAgents(): void {
		this.set({ runningAgentsExpanded: !this.state.runningAgentsExpanded });
	}

	setSidebarWidth(width: number): void {
		const sidebarWidth = clampSidebarWidth(width);
		if (sidebarWidth !== this.state.sidebarWidth) this.set({ sidebarWidth });
	}

	/**
	 * Show (`open`) or hide the right-hand panel; by default toggle what `isRightPanelOpen`
	 * reports. Hiding keeps the open tabs for the next time; with no view open, the panel shows
	 * its launcher.
	 */
	toggleFilesPanel(open = !isRightPanelOpen(this.state)): void {
		if (open) {
			if (!this.state.filesPanel) this.set({ filesPanel: true });
			return;
		}
		const hidePreview = this.state.filePreviewShown && this.state.filePreviewMode === "panel";
		if (this.state.filesPanel || hidePreview) {
			this.set({ filesPanel: false, ...(hidePreview ? { filePreviewShown: false } : {}) });
		}
	}

	/**
	 * Show the right-hand panel on `tab` (files, source control, the browser, the terminals, a
	 * subagent or the progress updates) rather than a file tab, opening the view's tab (after the
	 * others) when it is not open yet.
	 */
	showRightPanel(tab: RightPanelTab): void {
		if (tab === "subagent" && !this.state.subagentView) return;
		const tabs = this.state.rightPanelTabs;
		const opened = tabs.includes(tab);
		if (!opened || tab !== this.state.rightPanelTab || !this.state.filesPanel || this.state.filePreviewShown) {
			this.set({
				...(opened ? {} : { rightPanelTabs: [...tabs, tab] }),
				rightPanelTab: tab,
				filesPanel: true,
				filePreviewShown: false,
				// Progress updates need more room than the file tree, as a subagent's conversation does.
				...(tab === "progress"
					? { filesPanelWidth: clampPanelWidth(Math.max(this.state.filesPanelWidth, SUBAGENT_PANEL_MIN_WIDTH)) }
					: {}),
			});
		}
	}

	/** Show the right-hand panel's launcher, which opens its views (the `+` after its tabs). */
	showRightPanelLauncher(): void {
		if (this.state.rightPanelTab !== "launcher" || !this.state.filesPanel || this.state.filePreviewShown) {
			this.set({ rightPanelTab: "launcher", filesPanel: true, filePreviewShown: false });
		}
	}

	/** Close a view's tab without stopping any terminals it shows. */
	closeRightPanelTab(tab: RightPanelTab): void {
		this.closePanelTabs(new Set([tab]));
	}

	/**
	 * Close a set of tool names and/or file preview IDs in one update. The caller confirms edits.
	 * Prefer a surviving neighbour to the right, then the left. A file can cover a tool, so keep
	 * track of both selections even when only one is on screen.
	 */
	closePanelTabs(ids: ReadonlySet<string>): void {
		if (!ids.size) return;
		const { rightPanelTabs: tools, rightPanelTab: tool, filePreviews: files, activeFilePreview: active } = this.state;
		const patch: Partial<AppState> = {};
		if (ids.has("subagent") && this.state.subagentView) patch.subagentView = undefined;
		if (files.some((tab) => ids.has(tab.id))) {
			const remaining = files.filter((tab) => !ids.has(tab.id));
			patch.filePreviews = remaining;
			if (active && ids.has(active)) {
				const index = files.findIndex((tab) => tab.id === active);
				const right = files.find((tab, i) => i > index && !ids.has(tab.id));
				patch.activeFilePreview = (right ?? remaining.at(-1))?.id;
			}
			if (!remaining.length) patch.filePreviewShown = false;
		}
		if (tools.some((tab) => ids.has(tab))) {
			const remaining = tools.filter((tab) => !ids.has(tab));
			patch.rightPanelTabs = remaining;
			if (tool !== "launcher" && ids.has(tool)) {
				const index = tools.indexOf(tool);
				const right = tools.find((tab, i) => i > index && !ids.has(tab));
				patch.rightPanelTab = right ?? remaining.at(-1) ?? "launcher";
				// The first file follows the last tool, but only when they share the strip.
				const firstFile = (patch.filePreviews ?? files)[0];
				if (!right && firstFile && this.state.filePreviewMode === "panel" && isRightPanelViewShown(this.state, tool)) {
					patch.activeFilePreview = firstFile.id;
					patch.filePreviewShown = true;
				}
			}
		}
		if (Object.keys(patch).length) this.set(patch);
	}

	/** Show a subagent's conversation in the right-hand panel, in its own tab. */
	openSubagent(sessionId: string, subagentId: string): void {
		const tabs = this.state.rightPanelTabs;
		this.set({
			subagentView: { sessionId, subagentId },
			...(tabs.includes("subagent") ? {} : { rightPanelTabs: [...tabs, "subagent" as const] }),
			rightPanelTab: "subagent",
			filesPanel: true,
			filePreviewShown: false,
			// Conversations need more room than the file tree.
			filesPanelWidth: clampPanelWidth(Math.max(this.state.filesPanelWidth, SUBAGENT_PANEL_MIN_WIDTH)),
		});
	}

	/** Stop showing a subagent: close its tab (see `closeRightPanelTab`). */
	closeSubagent(): void {
		this.closeRightPanelTab("subagent");
	}

	/**
	 * Call a Git method (`git.*`, 1.28) on the computer of a workspace. Throws with the host's
	 * error; methods that change the repository refresh the file panel.
	 */
	async git<M extends Extract<MethodName, `git.${string}`>>(
		method: M,
		params: MethodParams<M>,
		timeoutMs = 60_000,
	): Promise<MethodResult<M>> {
		const workspaceId = (params as { workspaceId: string }).workspaceId;
		const client = this.clientFor(workspaceId);
		if (!client) throw new Error("尚未连接到 Pier Host");
		if (!hostSupportsGit(this.state.nodes[this.nodeOf(workspaceId)]?.hostInfo)) {
			throw new Error("那台电脑的 Pier 版本过旧，不支持 Git，请先更新它");
		}
		if (
			/^git\.(worktrees|addWorktree|removeWorktree|pruneWorktrees)$/.test(method) &&
			!hostSupportsWorktrees(this.state.nodes[this.nodeOf(workspaceId)]?.hostInfo)
		) {
			throw new Error("那台电脑的 Pier 版本过旧，不支持工作树，请先更新它");
		}
		const result = await (
			client.request as (m: M, p: MethodParams<M>, o: { timeoutMs: number }) => Promise<MethodResult<M>>
		)(method, params, { timeoutMs });
		const readOnly = ["git.status", "git.diff", "git.log", "git.show", "git.branches", "git.worktrees"];
		if (!readOnly.includes(method)) this.bumpFiles(workspaceId);
		return result;
	}

	setFilesPanelWidth(width: number): void {
		const filesPanelWidth = clampPanelWidth(width);
		if (filesPanelWidth !== this.state.filesPanelWidth) this.set({ filesPanelWidth });
	}

	/** List one directory of a workspace; rejects with the host's error. */
	async listFiles(workspaceId: string, path: string): Promise<WorkspaceFilesResult> {
		const client = this.clientFor(workspaceId);
		if (!client) throw new Error("尚未连接到 Pier Host");
		return client.request("workspace.files", path ? { workspaceId, path } : { workspaceId });
	}

	/** Create an empty file on the workspace's computer and refresh its file panel. */
	async createFile(workspaceId: string, path: string): Promise<WorkspaceFileWriteResult> {
		const client = this.fileCreationClient(workspaceId);
		const result = await client.request("workspace.createFile", { workspaceId, path });
		this.bumpFiles(workspaceId);
		return result;
	}

	/** Create a directory on the workspace's computer and refresh its file panel. */
	async createDirectory(workspaceId: string, path: string): Promise<{ path: string }> {
		const client = this.fileCreationClient(workspaceId);
		const result = await client.request("workspace.createDirectory", { workspaceId, path });
		this.bumpFiles(workspaceId);
		return result;
	}

	private fileCreationClient(workspaceId: string): PierClient {
		const node = this.nodeOf(workspaceId);
		const client = this.openClient(node);
		if (!client) throw new Error("尚未连接到文件所在电脑的 Pier Host");
		if (!hostCanCreateFiles(this.state.nodes[node]?.hostInfo)) {
			throw new Error("文件所在电脑的 Pier 版本过旧，不支持新建文件和文件夹，请先更新它");
		}
		return client;
	}

	/** Rename an entry on its owning computer without replacing an existing destination. */
	async renamePath(workspaceId: string, path: string, name: string): Promise<WorkspacePathTransferResult> {
		const error = workspaceNameError(name);
		if (error) throw new Error(error);
		const destinationPath = path.slice(0, path.lastIndexOf("/") + 1) + name.trim();
		if (destinationPath === path) throw new Error("请输入新的名称");
		const client = this.openClient(this.nodeOf(workspaceId));
		if (!client) throw new Error("尚未连接到文件所在电脑的 Pier Host");
		this.requireNativeFileTransfers(workspaceId);
		if (!beginWorkspacePaste()) throw new Error("正在复制或移动文件，请稍后重试");
		try {
			const result = await client.request("workspace.transferPath", {
				workspaceId,
				path,
				destinationWorkspaceId: workspaceId,
				destinationPath,
				mode: "move",
			});
			renameWorkspaceClipboardPath(workspaceId, result.sourcePath, result.path);
			this.closeMovedFilePreview(workspaceId, result.sourcePath);
			this.bumpFiles(workspaceId);
			return result;
		} finally {
			finishWorkspacePaste();
		}
	}

	/** Read one workspace file for preview; rejects with the host's error. */
	async readFile(workspaceId: string, path: string): Promise<WorkspaceFileContent> {
		const client = this.clientFor(workspaceId);
		if (!client) throw new Error("尚未连接到 Pier Host");
		return client.request("workspace.readFile", { workspaceId, path });
	}

	/** Read a Markdown reference on the computer that owns the conversation. */
	async previewFile(workspaceId: string, path: string, attachmentPath?: string): Promise<WorkspaceFileContent> {
		const node = this.nodeOf(workspaceId);
		const client = this.nodeClient(node);
		if (!client) throw new Error("尚未连接到 Pier Host");
		try {
			return await client.request("workspace.previewFile", { workspaceId, path });
		} catch (error) {
			if (!(error instanceof PierProtocolError)) throw error;
			if (
				error.code === "NOT_FOUND" &&
				attachmentPath &&
				attachmentPath !== path &&
				this.nodeOf(workspaceId) === node
			) {
				// Use the same preview rules for a symlink in the uploads folder. Never retry twice.
				return this.previewFile(workspaceId, attachmentPath);
			}
			// Before 1.91 an outside reference needs a second request on the same Host.
			// Only retry its explicit path-boundary response, never an OS permission failure.
			if (error.code !== "FORBIDDEN") throw error;
			const data = error.data as { reason?: string; resolvedPath?: unknown } | undefined;
			if (data?.reason !== "OUTSIDE_ALLOWED_ROOTS" || typeof data.resolvedPath !== "string" || !data.resolvedPath) {
				throw error;
			}
			if (!hostSpeaks(this.state.nodes[node]?.hostInfo, node === LOCAL_NODE ? 33 : 35)) throw error;
			const expectedRealPath = data.resolvedPath;
			const file = await client.request("workspace.authorizeFilePreview", { workspaceId, path, expectedRealPath });
			return { ...file, resolvedPath: expectedRealPath };
		}
	}

	/**
	 * Overwrite a workspace file with text; rejects with the host's error (`CONFLICT` when the
	 * file changed since `expectedModifiedAt`). Refreshes the file panel on success.
	 */
	async writeFile(
		workspaceId: string,
		path: string,
		text: string,
		expectedModifiedAt?: string,
	): Promise<WorkspaceFileWriteResult> {
		const client = this.clientFor(workspaceId);
		if (!client) throw new Error("尚未连接到 Pier Host");
		if (!this.canManage(this.nodeOf(workspaceId))) throw new Error("那台电脑的 Pier 版本过旧，不支持远程编辑文件");
		const result = await client.request("workspace.writeFile", {
			workspaceId,
			path,
			text,
			...(expectedModifiedAt ? { expectedModifiedAt } : {}),
		});
		this.bumpFiles(workspaceId);
		return result;
	}

	/**
	 * Permanently delete a workspace file or directory (with its contents); rejects with the
	 * host's error. Closes a preview of the deleted path and refreshes the file panel.
	 */
	async deletePath(workspaceId: string, path: string): Promise<WorkspacePathDeleteResult> {
		const client = this.clientFor(workspaceId);
		if (!client) throw new Error("尚未连接到 Pier Host");
		if (!hostCanDeleteFiles(this.state.nodes[this.nodeOf(workspaceId)]?.hostInfo)) {
			throw new Error("这台电脑的 Pier 版本过旧，不支持删除文件");
		}
		const result = await client.request("workspace.deletePath", { workspaceId, path });
		this.closeMovedFilePreview(workspaceId, result.path);
		this.bumpFiles(workspaceId);
		return result;
	}

	/** Previews of a moved/deleted path (or anything inside it) must not keep showing stale content. */
	closeMovedFilePreview(workspaceId: string, path: string): void {
		const moved = (tab: FilePreviewTab) =>
			tab.workspaceId === workspaceId && (tab.path === path || tab.path.startsWith(`${path}/`));
		for (const tab of this.state.filePreviews.filter(moved)) this.closeFilePreview(tab.id);
	}

	/**
	 * The client for uploading to or downloading from a workspace's computer; throws when it is
	 * not connected or its Pier is too old.
	 */
	fileTransferClient(workspaceId: string): PierClient {
		const client = this.clientFor(workspaceId);
		if (!client) throw new Error("尚未连接到 Pier Host");
		if (!hostTransfersFiles(this.state.nodes[this.nodeOf(workspaceId)]?.hostInfo)) {
			throw new Error("那台电脑的 Pier 版本过旧，不支持上传和下载文件，请先更新它");
		}
		return client;
	}

	requireNativeFileTransfers(workspaceId: string): void {
		if (!hostTransfersWorkspacePaths(this.state.nodes[this.nodeOf(workspaceId)]?.hostInfo)) {
			throw new Error("文件所在电脑的 Pier 版本过旧，请先更新它以复制或移动工作区文件");
		}
	}

	bumpFiles(workspaceId: string): void {
		this.set((s) => ({ filesVersion: { ...s.filesVersion, [workspaceId]: (s.filesVersion[workspaceId] ?? 0) + 1 } }));
	}

	/** Show a workspace file in the preview: its existing tab, else a new one after the current tab. */
	openFilePreview(workspaceId: string, path: string, composerKey?: string): void {
		this.showFilePreview({ workspaceId, path, ...(composerKey ? { composerKey } : {}) });
	}

	/** Show a file linked from Markdown (read with the Markdown preview rules) in the preview. */
	openMarkdownFilePreview(workspaceId: string, path: string, attachmentPath?: string): void {
		this.showFilePreview({ workspaceId, path, fromMarkdown: true, attachmentPath });
	}

	private showFilePreview(file: Omit<FilePreviewTab, "id">): void {
		const kind = file.attachmentPath ? "attachment" : file.fromMarkdown ? "markdown" : "file";
		const id = `${kind}:${file.workspaceId}:${file.path}`;
		const tabs = this.state.filePreviews;
		const index = tabs.findIndex((tab) => tab.id === id);
		if (index >= 0) {
			const tab = tabs[index] as FilePreviewTab;
			const composerKey = file.composerKey;
			const filePreviews =
				composerKey && composerKey !== tab.composerKey
					? tabs.map((t) => (t.id === id ? { ...t, composerKey } : t))
					: tabs;
			this.set({ filePreviews, activeFilePreview: id, filePreviewShown: true });
			return;
		}
		const active = tabs.findIndex((tab) => tab.id === this.state.activeFilePreview);
		const at = active >= 0 ? active + 1 : tabs.length;
		this.set({
			filePreviews: [...tabs.slice(0, at), { ...file, id }, ...tabs.slice(at)],
			activeFilePreview: id,
			filePreviewShown: true,
		});
	}

	/** Show a file tab (in the right-hand panel instead of its files / source control view). */
	selectFilePreview(id: string): void {
		if (
			(id !== this.state.activeFilePreview || !this.state.filePreviewShown) &&
			this.state.filePreviews.some((tab) => tab.id === id)
		) {
			this.set({ activeFilePreview: id, filePreviewShown: true });
		}
	}

	/**
	 * Close one preview tab (its right-hand neighbour, else its left one, takes over), or all of
	 * them when `id` is omitted. Unsaved edits are the caller's to confirm. With no file left,
	 * the right-hand panel goes back to its files / source control view, or closes if that was hidden.
	 */
	closeFilePreview(id?: string): void {
		const tabs = this.state.filePreviews;
		if (id === undefined) {
			if (tabs.length || this.state.activeFilePreview || this.state.filePreviewShown) {
				this.set({ filePreviews: [], activeFilePreview: undefined, filePreviewShown: false });
			}
			return;
		}
		this.closePanelTabs(new Set([id]));
	}

	setFilePreviewMode(mode: FilePreviewMode): void {
		if (mode !== this.state.filePreviewMode) this.set({ filePreviewMode: mode });
	}

	/**
	 * Sort the sidebar's workspaces and sessions by latest activity, or (`false`) sessions by
	 * creation time and workspaces in the user's own order.
	 */
	setSortSessionsByActivity(enabled: boolean): void {
		if (enabled !== this.state.sortSessionsByActivity) this.set({ sortSessionsByActivity: enabled });
	}

	/** Set the preview panel's width; undefined goes back to following the window width. */
	setFilePreviewWidth(width: number | undefined): void {
		const filePreviewWidth = clampPreviewWidth(width);
		if (filePreviewWidth !== this.state.filePreviewWidth) this.set({ filePreviewWidth });
	}

	/** Called by a mounted composer; returns the unregister function. */
	registerComposer(sessionId: string, handle: ComposerHandle): () => void {
		this.composers.set(sessionId, handle);
		return () => {
			if (this.composers.get(sessionId) === handle) this.composers.delete(sessionId);
		};
	}

	/**
	 * Add what was picked in the workspace browser to the session's composer (`NEW_CHAT_DRAFT`
	 * for the new-chat one), or to its saved draft when that composer is not on screen.
	 */
	attachToComposer(sessionId: string, attachment: ComposerAttachment): void {
		const composer = this.composers.get(sessionId);
		if (composer) composer.attach(attachment);
		else this.saveDraft(sessionId, attachToDraft(this.draft(sessionId), attachment));
	}

	/** Put a message that could not be sent back into the session's composer (or its saved draft). */
	restoreToComposer(sessionId: string, draft: Draft): void {
		const composer = this.composers.get(sessionId);
		if (composer) composer.restore(draft);
		else this.saveDraft(sessionId, restoreToDraft(this.draft(sessionId), draft));
	}

	/**
	 * Insert a workspace file (or directory) chip at the cursor of the session's composer, or
	 * append it to the saved draft when that composer is not on screen.
	 */
	insertFileIntoComposer(sessionId: string, path: string, directory = false): void {
		const composer = this.composers.get(sessionId);
		if (composer) {
			composer.insertFile(path, directory);
			return;
		}
		const draft = this.draft(sessionId);
		const sep = draft.text && !/\s$/.test(draft.text) ? " " : "";
		this.saveDraft(sessionId, { ...draft, text: `${draft.text}${sep}${fileToken(path, directory)} ` });
	}

	/**
	 * Add a workspace on a computer (this one by default). Paired computers accept this from
	 * hosts speaking protocol 1.10. The new workspace is selected.
	 */
	async addWorkspace(path: string, policy?: ApprovalPolicy, node = LOCAL_NODE): Promise<WorkspaceInfo | undefined> {
		const client = this.clients.get(node);
		const where = node === LOCAL_NODE ? "" : `（${this.nodeName(node)}）`;
		const result = await this.callWith(client, `添加工作区${where}`, (c) =>
			c.request("workspace.add", { path, ...(policy ? { policy } : {}) }),
		);
		if (!result || !client) return undefined;
		await this.loadWorkspaces(node);
		const id = result.workspace.id;
		if (!(id in this.state.workspaceNodes)) return result.workspace;
		this.set((s) => ({
			selectedWorkspaceId: id,
			selectedSessionId: undefined,
			expanded: { ...s.expanded, [id]: true },
			...(s.newChat ? { newChat: { workspaceId: id } } : {}),
		}));
		await this.refreshSessions(id);
		return result.workspace;
	}

	/** Remove a workspace from its computer's Pier (no files are deleted). */
	async removeWorkspace(workspaceId: string): Promise<void> {
		const node = this.nodeOf(workspaceId);
		const client = this.clients.get(node);
		const result = await this.callWith(client, "移除工作区", (c) => c.request("workspace.remove", { workspaceId }));
		if (!result || !client || this.clients.get(node) !== client) return;
		this.forgetWorkspace(node, workspaceId);
		await this.loadWorkspaces(node);
	}

	/** Drop a removed workspace and its session list right away, cancelling any pending refresh. */
	private forgetWorkspace(node: string, workspaceId: string): void {
		clearTimeout(this.refreshTimers.get(workspaceId));
		this.refreshTimers.delete(workspaceId);
		for (const [id, chat] of this.chats) {
			if (chat.workspaceId === workspaceId) this.dropChat(id, false);
		}
		this.forgetCachedChats((key) => this.chatCache.get(key)?.session?.workspaceId === workspaceId);
		const workspaces = this.state.nodes[node]?.workspaces ?? [];
		if (workspaces.some((w) => w.id === workspaceId)) {
			this.patchNode(node, { workspaces: workspaces.filter((w) => w.id !== workspaceId) });
			if (node !== LOCAL_NODE) this.saveNodeCache();
		}
		if (
			workspaceId in this.state.sessions ||
			workspaceId in this.state.expanded ||
			this.state.workspaceOrder.includes(workspaceId)
		) {
			this.set((s) => {
				const { [workspaceId]: _removed, ...sessions } = s.sessions;
				const { [workspaceId]: _expanded, ...expanded } = s.expanded;
				return { sessions, expanded, workspaceOrder: s.workspaceOrder.filter((id) => id !== workspaceId) };
			});
		}
		this.fixSelection(new Set([workspaceId]));
	}

	async setPolicy(workspaceId: string, policy: ApprovalPolicy): Promise<void> {
		const node = this.nodeOf(workspaceId);
		const result = await this.callWith(this.clients.get(node), "修改审批策略", (c) =>
			c.request("workspace.setPolicy", { workspaceId, policy }),
		);
		if (!result) return;
		const workspaces = (this.state.nodes[node]?.workspaces ?? []).map((w) =>
			w.id === workspaceId ? result.workspace : w,
		);
		this.patchNode(node, { workspaces });
		if (node !== LOCAL_NODE) this.saveNodeCache();
	}

	/** Whether the computer of the workspace on screen lets this one manage it. */
	get canManageNode(): boolean {
		return this.canManage(this.state.node);
	}

	/** A page of the directory picker on the selected computer. */
	async listDirectories(
		target?: DirectoryTarget,
		node = this.state.directoryPicker?.node ?? LOCAL_NODE,
	): Promise<DirectoryPage> {
		const client = this.clients.get(node);
		if (!client) throw new Error("尚未连接到 Pier Host");
		return readDirectoryPage(client, target);
	}

	/**
	 * Pick a directory on a computer: the system dialog for this computer, or Pier's directory
	 * browser for a paired one. Resolves to `null` when cancelled.
	 */
	pickNodeDirectory(node = LOCAL_NODE, title = "选择工作区目录"): Promise<string | null> {
		if (node === LOCAL_NODE) return this.pickDirectory();
		this.directoryPickerResolve?.(null);
		return new Promise((resolve) => {
			this.directoryPickerResolve = resolve;
			this.set({ directoryPicker: { title, node } });
		});
	}

	/** Pick a directory on a computer and add it as a workspace there. */
	async pickAndAddWorkspace(node = LOCAL_NODE): Promise<void> {
		const path = await this.pickNodeDirectory(node);
		if (path) await this.addWorkspace(path, undefined, node);
	}

	/** Close the paired computer's directory picker with a path, or `null` when cancelled. */
	resolveDirectoryPicker(path: string | null): void {
		const resolve = this.directoryPickerResolve;
		this.directoryPickerResolve = undefined;
		if (this.state.directoryPicker) this.set({ directoryPicker: undefined });
		resolve?.(path);
	}

	toggleExpanded(workspaceId: string): void {
		const open = !this.state.expanded[workspaceId];
		this.set((s) => ({ expanded: { ...s.expanded, [workspaceId]: open } }));
		if (open) void this.refreshSessions(workspaceId);
	}

	selectWorkspace(workspaceId: string): void {
		this.set((s) => ({
			selectedWorkspaceId: workspaceId,
			selectedSessionId: undefined,
			newChat: undefined,
			expanded: { ...s.expanded, [workspaceId]: true },
		}));
		if (!this.state.sessions[workspaceId]) void this.refreshSessions(workspaceId);
	}

	// ---- new chat ----------------------------------------------------------------------

	/**
	 * Open the blank new-chat screen. The session is only created when the first message is
	 * sent, so opening it and walking away leaves no empty session behind.
	 */
	startNewChat(workspaceId?: string): void {
		const { workspaces, selectedWorkspaceId } = this.state;
		const target =
			workspaces.find((w) => w.id === workspaceId) ??
			workspaces.find((w) => w.id === selectedWorkspaceId) ??
			workspaces[0];
		this.set({ newChat: target ? { workspaceId: target.id } : {}, selectedSessionId: undefined });
	}

	setNewChatWorkspace(workspaceId: string): void {
		if (this.state.newChat) this.set({ newChat: { workspaceId } });
	}

	/** Remember model, thinking level and Codex speed for new chats on the computer of `workspaceId`. */
	setNewChatModel(workspaceId: string, choice: NewChatModelChoice): void {
		const node = this.nodeOf(workspaceId);
		this.set((s) => ({ newChatModel: { ...s.newChatModel, [node]: { ...s.newChatModel[node], ...choice } } }));
	}

	/** The agent runtime new chats in `workspaceId` use. */
	newChatRuntime(workspaceId: string): AgentRuntimeId {
		return this.state.newChatRuntime[this.nodeOf(workspaceId)] ?? "pi";
	}

	/** Pick the agent runtime for new chats on the computer of `workspaceId` (resets the model). */
	setNewChatRuntime(workspaceId: string, runtime: AgentRuntimeId): void {
		const node = this.nodeOf(workspaceId);
		if ((this.state.newChatRuntime[node] ?? "pi") === runtime) return;
		this.set((s) => ({
			newChatRuntime: { ...s.newChatRuntime, [node]: runtime },
			newChatAccount: { ...s.newChatAccount, [node]: undefined },
			newChatModel: { ...s.newChatModel, [node]: undefined },
		}));
	}

	setNewChatAccount(workspaceId: string, id?: string) {
		const node = this.nodeOf(workspaceId);
		this.set((s) => ({
			newChatAccount: { ...s.newChatAccount, [node]: id },
			newChatModel: { ...s.newChatModel, [node]: undefined },
		}));
	}

	private selectedAccount(workspaceId: string, runtime: AgentRuntimeId) {
		const id = this.state.newChatAccount?.[this.nodeOf(workspaceId)];
		return id && this.newChatRuntime(workspaceId) === runtime && (runtime === "codex" || runtime === "claude-code")
			? { accountId: id }
			: {};
	}

	/** The agent runtimes of a workspace's computer (only pi on hosts older than 1.22). */
	async listRuntimes(workspaceId: string): Promise<AgentRuntimeInfo[]> {
		const client = this.clientFor(workspaceId);
		if (!client) throw new Error("未连接到工作区所在的电脑");
		if (!hostRunsAgents(this.state.nodes[this.nodeOf(workspaceId)]?.hostInfo)) return [];
		return (await client.request("runtime.list", {})).runtimes;
	}

	/**
	 * The models a workspace's computer offers for `runtime` (default pi), with the model and
	 * thinking level a new session there starts with (`current` / `thinkingLevel`, 1.19+).
	 */
	async listModels(
		workspaceId: string,
		runtime: AgentRuntimeId = "pi",
		newChat = false,
	): Promise<MethodResult<"model.list">> {
		const client = this.clientFor(workspaceId);
		if (!client) throw new Error("未连接到工作区所在的电脑");
		// Scheduled tasks always run under the host configuration.
		let account: { accountId?: string } = newChat
			? this.selectedAccount(workspaceId, runtime)
			: (runtime === "codex" || runtime === "claude-code") && hostSpeaks(client.host, 95)
				? { accountId: "host" }
				: {};
		if (newChat && !account.accountId && isAccountRuntime(runtime) && recoveryPolicy(client, runtime)) {
			const selection = await automaticNewChat(client, runtime, "preview");
			if (selection) account = { accountId: selection.id };
		}
		const result = await client.request("model.list", {
			workspaceId,
			...account,
			...(runtime !== "pi" ? { runtime } : {}),
		});
		if (runtime !== "pi" || result.current || !result.models.length || hostSpeaks(client.host, 19)) return result;
		// Hosts before 1.19 do not say which model a new session starts with: work it out from
		// the workspace's pi settings (1.15), so the chip shows the default model.
		if (!hostSpeaks(client.host, 15)) return result;
		const settings = await client.request("settings.get", { workspaceId }).catch(() => undefined);
		if (!settings) return result;
		return { ...result, ...newSessionDefaultsFromSettings(result.models, settings) };
	}

	/**
	 * Send the new-chat draft: create a session in the chosen workspace, open it, and let its
	 * composer send the draft once the session has loaded (so slash commands and failures behave
	 * exactly as in any other session). Resolves to whether the session was created.
	 */
	async sendNewChat(draft: Draft): Promise<boolean> {
		const workspaceId = this.state.newChat?.workspaceId;
		if (!workspaceId) {
			this.toast("warning", "请先选择一个工作区");
			return false;
		}
		const client = this.clientFor(workspaceId);
		const runtime = this.newChatRuntime(workspaceId);
		const choice = this.state.newChatModel[this.nodeOf(workspaceId)];
		const speed = runtime === "codex" ? choice?.speed : undefined;
		const account = this.selectedAccount(workspaceId, runtime);
		const result = await this.callWith(client, "新建会话", async (c) => {
			if (account.accountId && !hostSpeaks(c.host, 95)) throw new Error("请先更新这台电脑的 Pier，再使用多账号。");
			if (account.accountId && isAccountRuntime(runtime)) {
				const recovery = recoveryPolicy(c, runtime);
				if (recovery && accountPause(recovery.key, account.accountId))
					throw new Error("所选账号已自动禁用，请刷新额度或选择其他账号。");
			}
			if (!account.accountId && isAccountRuntime(runtime) && recoveryPolicy(c, runtime)) {
				const selection = await automaticNewChat(c, runtime);
				if (
					!selection ||
					this.state.newChat?.workspaceId !== workspaceId ||
					this.newChatRuntime(workspaceId) !== runtime ||
					this.selectedAccount(workspaceId, runtime).accountId ||
					this.clientFor(workspaceId) !== c
				)
					throw new Error("会话设置已变更，请重新发送。");
				const created = await c.request("session.create", { workspaceId, runtime, accountId: selection.id });
				if (created.session.accountId !== selection.id) throw new Error("目标账号已变更，请重新选择。");
				if (Object.keys(selection.cooldown).length)
					rememberAutoSession(selection.key, created.session.id, { cooldown: selection.cooldown });
				return created;
			}
			return c.request("session.create", { workspaceId, ...account, ...(runtime !== "pi" ? { runtime } : {}) });
		});
		if (!result) return false;
		const session = result.session;
		if (account.accountId) this.setNewChatAccount(workspaceId);
		if (client && choice && (choice.model || choice.thinkingLevel || speed !== undefined)) {
			// Apply the new-chat choices before the first message is sent.
			const sessionId = session.id;
			const applied = await this.callWith(client, "设置会话选项", async (c) => {
				if (choice.model) {
					await c.request("model.set", { sessionId, provider: choice.model.provider, modelId: choice.model.id });
				}
				if (choice.thinkingLevel) await c.request("thinking.set", { sessionId, level: choice.thinkingLevel });
				if (speed) await requestCodexSpeed(c, sessionId, speed);
				return true;
			});
			// The session exists either way; open it but keep the draft unsent so nothing runs
			// with settings the user did not pick.
			if (!applied) {
				this.drafts.delete(NEW_CHAT_DRAFT);
				this.saveDraft(session.id, draft);
				this.upsertSession(session);
				this.selectSession(session);
				return true;
			}
		}
		this.drafts.delete(NEW_CHAT_DRAFT);
		this.saveDraft(session.id, draft);
		this.autoSend.add(session.id);
		this.upsertSession(session);
		this.selectSession(session);
		return true;
	}

	/** Whether the session's draft should be sent right away (asked once, by its composer). */
	takeAutoSend(sessionId: string): boolean {
		return this.autoSend.delete(sessionId);
	}

	// ---- switching agents (1.81) -------------------------------------------------------

	/** Open the agent menu of the session's composer (the session menu, the error banner, `/handoff`). */
	openAgentMenu(sessionId: string): void {
		this.set({ agentMenu: sessionId });
	}

	/** Whether the session's composer should open its agent menu now (asked once, by that composer). */
	takeAgentMenu(sessionId: string): boolean {
		if (this.state.agentMenu !== sessionId) return false;
		this.set({ agentMenu: undefined });
		return true;
	}

	/**
	 * Let `runtime` take over the conversation of `session`, keeping `draft` for the first message.
	 * A conversation goes to a new session of that agent with a record of it (`session.handoff`);
	 * the original stays as it is. A session with nothing in it yet is replaced instead: by a new
	 * one of that agent, by its handoff source when switching back to the source's agent, or by
	 * another handoff of the same source. Resolves to whether the switch happened.
	 */
	async switchAgent(session: SessionSummary, runtime: AgentRuntimeId, draft: Draft): Promise<boolean> {
		const workspaceId = session.workspaceId;
		const chat = this.chats.get(session.id)?.chat;
		const empty = !!chat?.loaded && !hasConversation(chat);
		const listed =
			this.findSession(session.id)?.pendingHandoff ?? chat?.session?.pendingHandoff ?? session.pendingHandoff;
		// A native handoff (1.87) that has not sent its first message holds only the converted
		// conversation: it is replaced like an empty one, and its source handed on instead.
		const replaceable = empty || listed?.mode === "native";
		const pending = replaceable ? listed : undefined;
		const typed =
			!!draft.images.length || !!draft.contexts?.length || (!!draft.text.trim() && draft.text !== HANDOFF_PROMPT);
		const result = await this.callWith(this.clientFor(workspaceId), "切换 Agent", async (c) => {
			if (pending?.sessionId && pending.runtime === runtime) {
				return { ...(await c.request("session.open", { workspaceId, sessionId: pending.sessionId })), back: true };
			}
			const target = runtime !== "pi" ? { runtime } : {};
			if (empty && !pending) return { ...(await c.request("session.create", { workspaceId, ...target })), back: false };
			const sessionId = pending?.sessionId || session.id;
			return { ...(await c.request("session.handoff", { workspaceId, sessionId, ...target })), back: false };
		});
		if (!result) return false;
		const next = result.session;
		const handoff = !result.back && !(empty && !pending);
		this.drafts.delete(session.id);
		if (typed) this.saveDraft(next.id, draft);
		else if (handoff) this.saveDraft(next.id, { text: HANDOFF_PROMPT, images: [] });
		this.upsertSession(next);
		this.selectSession(next);
		// The session that was replaced had nothing in it (or only the conversation it was given).
		if (replaceable) void this.discardEmptySession(session);
		else void this.refreshSessions(workspaceId);
		return true;
	}

	/** Delete a session without messages that another one replaced, quietly. */
	private async discardEmptySession(session: SessionSummary): Promise<void> {
		const client = this.clientFor(session.workspaceId);
		try {
			await client?.request("session.delete", { workspaceId: session.workspaceId, sessionId: session.id });
		} catch {
			// It stays in the list; the user can delete it.
		}
		this.dropChat(session.id, false);
		this.drafts.delete(session.id);
		this.autoSend.delete(session.id);
		this.set((s) => ({
			sessions: {
				...s.sessions,
				[session.workspaceId]: (s.sessions[session.workspaceId] ?? []).filter((x) => x.id !== session.id),
			},
		}));
		await this.refreshSessions(session.workspaceId);
	}

	// ---- sessions ----------------------------------------------------------------------

	private upsertSession(session: SessionSummary): void {
		this.set((s) => {
			const list = s.sessions[session.workspaceId] ?? [];
			const rest = list.filter((x) => x.id !== session.id);
			return { sessions: { ...s.sessions, [session.workspaceId]: [session, ...rest] } };
		});
	}

	selectSession(session: SessionSummary): void {
		this.set((s) => ({
			hostHubOpen: false,
			scheduledTasksOpen: false,
			usageOpen: false,
			studioOpen: false,
			imageStudioOpen: false,
			selectedWorkspaceId: session.workspaceId,
			selectedSessionId: session.id,
			newChat: undefined,
			expanded: { ...s.expanded, [session.workspaceId]: true },
		}));
	}

	findSession(sessionId: string | undefined): SessionSummary | undefined {
		if (!sessionId) return undefined;
		for (const list of Object.values(this.state.sessions)) {
			const found = list?.find((s) => s.id === sessionId);
			if (found) return found;
		}
		return this.chats.get(sessionId)?.chat.session;
	}

	/**
	 * The workspace on screen, whose tools the right-hand panel shows: the open session's, else
	 * the new-chat target, else the selected one (as the main screen picks its page).
	 */
	screenWorkspaceId(): string | undefined {
		const { selectedSessionId, newChat, selectedWorkspaceId } = this.state;
		const session = this.findSession(selectedSessionId);
		return session ? session.workspaceId : newChat ? newChat.workspaceId : selectedWorkspaceId;
	}

	/** Live controller for a session (created and subscribed on first use). */
	chat(session: SessionSummary): ChatController | undefined {
		let chat = this.chats.get(session.id);
		if (!chat) {
			const node = this.nodeOf(session.workspaceId);
			const client = this.clients.get(node);
			if (!client || this.state.nodes[node]?.connection !== "open") return undefined;
			const cacheKey = chatCacheKey(node, session.id);
			const cached = this.chatCache.get(cacheKey);
			this.chatCache.delete(cacheKey);
			chat = new ChatController(
				client,
				session,
				{
					onReplaced: (previousId, next) => this.onReplaced(previousId, next),
					onSettled: (c, quota) => {
						this.scheduleRefresh(c.workspaceId);
						this.accountTransfers.settled(c, quota);
					},
					onChange: (c) => {
						this.set((s) => ({ chatsVersion: s.chatsVersion + 1 }));
						this.accountTransfers.changed(c);
					},
					onError: (m) => this.toast("error", m),
				},
				cached,
				session.runtime === "codex" ? { tail: CODEX_TRANSCRIPT_TAIL, preview: true } : { tail: TRANSCRIPT_TAIL },
			);
			this.chats.set(session.id, chat);
			this.chatNodes.set(chat, node);
			void chat.start();
		}
		this.touch(session.id);
		return chat;
	}

	/** Live chat state for sidebar badges, when the session is subscribed. */
	liveChat(sessionId: string): ChatController | undefined {
		return this.chats.get(sessionId);
	}

	/** Whether a live chat disagrees with what its host lists for the session. */
	private chatOutOfSync(chat: ChatController): boolean {
		const state = chat.chat;
		if (!state.loaded || state.closed) return false;
		const node = this.chatNodes.get(chat);
		if (node === undefined || this.state.nodes[node]?.connection !== "open") return false;
		const listed = this.state.sessions[chat.workspaceId]?.find((s) => s.id === chat.sessionId);
		return listed !== undefined && (!listed.active || listed.state !== state.runState);
	}

	/**
	 * Live chats follow their sessions' events, so they agree with the host's session list (which
	 * `session.activity` keeps current). One that still disagrees a moment later missed events: it
	 * may show a run as going on although the host finished it, and even closed the idle session
	 * since, so stopping it fails. It follows the session again, which brings the view (and the
	 * sidebar's running badge) up to date and reopens a session the host closed.
	 */
	private checkChats(workspaceId: string, sessionId?: string): void {
		for (const chat of this.chats.values()) {
			if (chat.workspaceId !== workspaceId || (sessionId !== undefined && chat.sessionId !== sessionId)) continue;
			if (this.chatChecks.has(chat) || !this.chatOutOfSync(chat)) continue;
			const timer = setTimeout(() => {
				this.chatChecks.delete(chat);
				if (this.chats.get(chat.sessionId) !== chat || !this.chatOutOfSync(chat)) return;
				const now = Date.now();
				if (now - (this.chatRecoveredAt.get(chat) ?? 0) < CHAT_RECOVER_INTERVAL_MS) return;
				this.chatRecoveredAt.set(chat, now);
				void chat.recover().then(() => this.scheduleRefresh(workspaceId));
			}, CHAT_CHECK_DELAY_MS);
			this.chatChecks.set(chat, timer);
		}
	}

	private touch(sessionId: string): void {
		this.recent = [sessionId, ...this.recent.filter((id) => id !== sessionId)];
		if (this.recent.length <= MAX_LIVE_CHATS) return;
		for (const id of [...this.recent].reverse()) {
			if (this.recent.length <= MAX_LIVE_CHATS) break;
			const chat = this.chats.get(id);
			if (id === this.state.selectedSessionId || chat?.busy) continue;
			this.dropChat(id);
		}
	}

	/** Stop following a session; its state stays cached unless `keep` is false (it is gone). */
	private dropChat(sessionId: string, keep = true): void {
		const chat = this.chats.get(sessionId);
		if (chat) {
			clearTimeout(this.chatChecks.get(chat));
			this.chatChecks.delete(chat);
			if (keep) this.cacheChat(chat);
			chat.dispose();
		}
		if (!keep) this.forgetCachedChats((key) => key.endsWith(chatCacheKey("", sessionId)));
		this.chats.delete(sessionId);
		this.recent = this.recent.filter((id) => id !== sessionId);
	}

	private cacheChat(chat: ChatController): void {
		const node = this.chatNodes.get(chat);
		const state = cacheableChatState(chat.chat);
		if (node === undefined || !state) return;
		const key = chatCacheKey(node, state.sessionId);
		this.chatCache.delete(key);
		this.chatCache.set(key, state);
		for (const oldest of this.chatCache.keys()) {
			if (this.chatCache.size <= MAX_CACHED_CHATS) break;
			this.chatCache.delete(oldest);
		}
	}

	private forgetCachedChats(match: (key: string) => boolean): void {
		for (const key of [...this.chatCache.keys()]) if (match(key)) this.chatCache.delete(key);
	}

	private onReplaced(previousId: string, session: SessionSummary): void {
		const chat = this.chats.get(previousId);
		if (chat) {
			this.chats.delete(previousId);
			this.chats.set(session.id, chat);
			this.recent = this.recent.map((id) => (id === previousId ? session.id : id));
		}
		this.upsertSession(session);
		if (this.state.selectedSessionId === previousId) this.set({ selectedSessionId: session.id });
		this.scheduleRefresh(session.workspaceId);
	}

	async closeSession(session: SessionSummary, force = false): Promise<void> {
		const result = await this.callWith(this.clientFor(session.workspaceId), "关闭会话", (c) =>
			c.request("session.close", { sessionId: session.id, force }),
		);
		if (!result) return;
		this.dropChat(session.id);
		if (this.state.selectedSessionId === session.id) this.set({ selectedSessionId: undefined });
		await this.refreshSessions(session.workspaceId);
	}

	/**
	 * Delete a session (the host moves its file to `~/.pier/trash/sessions`). `force` aborts a
	 * running agent first. Resolves to whether it was deleted.
	 */
	async deleteSession(session: SessionSummary, force = false): Promise<boolean> {
		const result = await this.callWith(this.clientFor(session.workspaceId), "删除会话", (c) =>
			c.request("session.delete", { workspaceId: session.workspaceId, sessionId: session.id, force }),
		);
		if (!result) return false;
		this.dropChat(session.id, false);
		this.drafts.delete(session.id);
		this.autoSend.delete(session.id);
		this.set((s) => ({
			sessions: {
				...s.sessions,
				[session.workspaceId]: (s.sessions[session.workspaceId] ?? []).filter((x) => x.id !== session.id),
			},
			...(s.selectedSessionId === session.id ? { selectedSessionId: undefined } : {}),
		}));
		await this.refreshSessions(session.workspaceId);
		return true;
	}

	async renameSession(session: SessionSummary, name: string): Promise<void> {
		const result = await this.callWith(this.clientFor(session.workspaceId), "重命名", (c) =>
			c.request("session.rename", { sessionId: session.id, name }),
		);
		if (result) this.upsertSession(result.session);
	}

	/** Whether the computer of a workspace can archive and bulk-clean sessions (protocol 1.14). */
	canArchiveSessions(workspaceId: string): boolean {
		return hostCanArchiveSessions(this.state.nodes[this.nodeOf(workspaceId)]?.hostInfo);
	}

	/** Archive or unarchive a session; archiving the open session returns home. Resolves to whether it worked. */
	async archiveSession(session: SessionSummary, archived: boolean): Promise<boolean> {
		const result = await this.callWith(this.clientFor(session.workspaceId), archived ? "归档会话" : "取消归档", (c) =>
			c.request("session.archive", { workspaceId: session.workspaceId, sessionId: session.id, archived }),
		);
		if (!result) return false;
		this.set((s) => {
			const list = s.sessions[session.workspaceId];
			const next = list?.map((x) => {
				if (x.id !== session.id) return x;
				const { archived: _previous, ...rest } = x;
				return archived ? { ...rest, archived: true } : rest;
			});
			return {
				...(next ? { sessions: { ...s.sessions, [session.workspaceId]: next } } : {}),
				...(archived && s.selectedSessionId === session.id ? { selectedSessionId: undefined } : {}),
			};
		});
		return true;
	}

	/**
	 * Archive or delete many sessions of a workspace (`session.cleanup`). With `dryRun` only
	 * reports what would happen and rejects with the host's error; otherwise errors are toasted
	 * and resolve to undefined. `onProgress` follows the host's progress when it reports it (1.52).
	 */
	async cleanupSessions(
		workspaceId: string,
		request: SessionCleanupRequest,
		dryRun = false,
		onProgress?: (progress: SessionCleanupProgress) => void,
	): Promise<SessionCleanupResult | undefined> {
		const client = this.clientFor(workspaceId);
		const params = { workspaceId, ...request, ...(dryRun ? { dryRun: true } : {}) };
		if (dryRun) {
			if (!client) throw new Error("尚未连接到 Pier Host");
			return client.request("session.cleanup", params);
		}
		const label = request.action === "archive" ? "归档会话" : "删除会话";
		const reports = onProgress && hostReportsCleanupProgress(this.state.nodes[this.nodeOf(workspaceId)]?.hostInfo);
		const operationId = reports ? crypto.randomUUID() : undefined;
		const result = await this.callWith(client, label, async (c) => {
			const off = operationId
				? c.onEvent((frame) => {
						const event = frame.event;
						if (event.type === "session.cleanupProgress" && event.operationId === operationId) {
							onProgress?.({ done: Number(event.done) || 0, total: Number(event.total) || 0 });
						}
					})
				: undefined;
			try {
				// Deleting many sessions can take a while; progress shows it is still going.
				return await c.request("session.cleanup", operationId ? { ...params, operationId } : params, {
					timeoutMs: CLEANUP_TIMEOUT_MS,
				});
			} finally {
				off?.();
			}
		});
		if (!result) return undefined;
		if (request.action === "delete") {
			const deleted = new Set(result.sessionIds);
			for (const id of deleted) {
				this.dropChat(id, false);
				this.drafts.delete(id);
				this.autoSend.delete(id);
			}
			this.set((s) => ({
				sessions: {
					...s.sessions,
					[workspaceId]: (s.sessions[workspaceId] ?? []).filter((x) => !deleted.has(x.id)),
				},
				...(s.selectedSessionId && deleted.has(s.selectedSessionId) ? { selectedSessionId: undefined } : {}),
			}));
		}
		await this.refreshSessions(workspaceId);
		const verb = request.action === "archive" ? "归档" : "删除";
		const skipped = result.skipped.length ? `，跳过 ${result.skipped.length} 个运行中或被占用的会话` : "";
		this.toast("info", `已${verb} ${result.sessionIds.length} 个会话${skipped}`);
		return result;
	}

	/** Fork into a new session and open it. Resolves to whether it succeeded. */
	async forkSession(session: SessionSummary, entryId: string): Promise<boolean> {
		const result = await this.callWith(this.clientFor(session.workspaceId), "分叉会话", (c) =>
			c.request("session.fork", { sessionId: session.id, entryId }),
		);
		if (!result) return false;
		if (result.selectedText) this.saveDraft(result.session.id, { text: result.selectedText, images: [] });
		this.upsertSession(result.session);
		this.selectSession(result.session);
		return true;
	}

	/**
	 * Send an edited version of an earlier message, as in ChatGPT. Hosts that can go back in a
	 * session (`session.rewind`, 1.72) drop the message and everything after it from the session
	 * itself and send the edit there; if that send fails, the edit goes to the composer so it is not
	 * lost. Older hosts fork the session just before the message and send the edit in the fork,
	 * leaving the original as it was. `fromEnd` counts the user messages after it in the transcript.
	 */
	async resendEdited(
		session: SessionSummary,
		original: { text: string },
		fromEnd: number,
		edit: { text: string; images: ReadonlyArray<{ data: string; mimeType: string; name?: string }> },
	): Promise<boolean> {
		const controller = this.chats.get(session.id);
		const inPlace = controller?.chat.capabilities?.rewind === true;
		const images = edit.images.map((image, i) => ({
			data: image.data,
			mimeType: image.mimeType,
			name: image.name ?? `image-${i + 1}`,
		}));
		const done = await this.callWith(this.clientFor(session.workspaceId), "编辑消息", async (c) => {
			const { points } = await c.request("session.forkPoints", { sessionId: session.id });
			const point = editedMessagePoint(points, original.text, fromEnd);
			if (!point) throw new Error("找不到这条消息在会话里的位置");
			if (inPlace) {
				await c.request("session.rewind", { sessionId: session.id, entryId: point.entryId });
				return { forked: undefined };
			}
			const forked = await c.request("session.fork", {
				sessionId: session.id,
				entryId: point.entryId,
				position: "before",
			});
			return { forked: forked.session };
		});
		if (!done) return false;
		if (done.forked) {
			this.saveDraft(done.forked.id, { text: edit.text, images });
			this.autoSend.add(done.forked.id);
			this.upsertSession(done.forked);
			this.selectSession(done.forked);
			return true;
		}
		const sent = await controller?.send(
			edit.text,
			images.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })),
			"auto",
		);
		if (sent !== undefined) return true;
		this.restoreToComposer(session.id, { text: edit.text, images });
		return false;
	}

	// ---- drafts ------------------------------------------------------------------------

	draft(sessionId: string): Draft {
		return this.drafts.get(sessionId) ?? { text: "", images: [] };
	}

	saveDraft(sessionId: string, draft: Draft): void {
		if (!draft.text && !draft.images.length && !draft.contexts?.length) this.drafts.delete(sessionId);
		else this.drafts.set(sessionId, draft);
	}

	// ---- updates -----------------------------------------------------------------------

	private onUpdateStatus(status: UpdateStatus): void {
		const announce =
			status.state === "available" &&
			status.version &&
			status.version !== this.announcedUpdate &&
			!(this.state.settings === "about" && this.state.settingsNode === LOCAL_NODE);
		this.set({ update: status });
		if (announce && status.version) {
			this.announcedUpdate = status.version;
			this.toast("info", `Pier v${status.version} 已发布，可在左下角的更新入口或“设置 → 关于与更新”中安装`);
		}
	}

	// ---- settings screen ---------------------------------------------------------------

	openSettings(section: SettingsSection = "general", node?: string): void {
		if (node !== undefined) this.setSettingsNode(node);
		// This app's update has been seen once its own page is shown.
		if (section === "about" && this.state.settingsNode === LOCAL_NODE && this.state.update.version) {
			this.announcedUpdate = this.state.update.version;
		}
		this.set({ ...NO_PAGE, settings: section });
		if (section === "models" || section === "account") void this.loadProviders();
	}

	closeSettings(): void {
		this.set(NO_PAGE);
	}

	openHostHub(): void {
		this.set({ ...NO_PAGE, hostHubOpen: true });
	}

	selectHostView(node: string, tab: "connection" | "shell" | "files"): void {
		this.set({ hostHubView: { node, tab } });
	}

	openScheduledTasks(): void {
		this.set({ ...NO_PAGE, scheduledTasksOpen: true });
		for (const node of this.clients.keys()) void this.loadTasks(node);
	}

	// ---- Agent studio ------------------------------------------------------------------------

	openImageStudio(src?: string): void {
		this.set({ ...NO_PAGE, imageStudioOpen: true, imageStudioInput: src });
	}

	takeImageStudioInput(): string | undefined {
		const src = this.state.imageStudioInput;
		if (src) this.set({ imageStudioInput: undefined });
		return src;
	}

	openStudio(): void {
		this.set({ ...NO_PAGE, studioOpen: true });
	}

	// ---- token usage page (1.68) ----------------------------------------------------------

	openUsage(): void {
		this.set({ ...NO_PAGE, usageOpen: true });
		this.loadUsage();
	}

	setUsageRange(range: UsageRange): void {
		if (range === this.state.usageRange) return;
		this.set({ usageRange: range });
		this.loadUsage();
	}

	/** Read the token usage of this computer and every paired one for the page's range. */
	loadUsage(): void {
		for (const node of [LOCAL_NODE, ...this.state.peers.map((p) => p.id)]) void this.loadUsageOf(node);
	}

	async loadUsageOf(node: string): Promise<void> {
		const range = this.state.usageRange;
		const previous = this.state.usageData[node];
		const put = (data: Omit<UsageNodeData, "range">) => {
			// Nothing new (the page asks again whenever computers change).
			if (data.state === previous?.state && range === previous.range && !data.stats && !data.error) return;
			// Statistics of another range stay out of this one's totals.
			const stats = data.stats ?? (previous?.range === range ? previous.stats : undefined);
			this.set((s) => ({ usageData: { ...s.usageData, [node]: { ...data, range, ...(stats ? { stats } : {}) } } }));
		};
		const client = this.openClient(node);
		if (!client?.host) return put({ state: "offline" });
		if (!hostReportsUsage(client.host)) return put({ state: "unsupported" });
		const seq = (this.usageLoadSeq.get(node) ?? 0) + 1;
		this.usageLoadSeq.set(node, seq);
		put({ state: "loading" });
		const current = () =>
			this.clients.get(node) === client && this.usageLoadSeq.get(node) === seq && this.state.usageRange === range;
		try {
			const timeZone = localTimeZone();
			const stats = await client.request(
				"usage.stats",
				{
					...(range === "all" ? {} : { since: usageSince(USAGE_RANGE_DAYS[range]) }),
					...(timeZone ? { timeZone } : {}),
				},
				{ timeoutMs: 180_000 },
			);
			if (current()) put({ state: "ok", stats });
		} catch (error) {
			if (current()) put({ state: "error", error: errorText(error) });
		}
	}

	async loadTasks(node: string): Promise<void> {
		const client = this.openClient(node);
		if (!client || !hostSupportsScheduledTasks(client.host)) return;
		const seq = (this.taskLoadSeq.get(node) ?? 0) + 1;
		this.taskLoadSeq.set(node, seq);
		try {
			const [{ tasks }, { runs }] = await Promise.all([client.request("task.list"), client.request("task.runs")]);
			if (this.clients.get(node) === client && this.taskLoadSeq.get(node) === seq)
				this.set((s) => ({ taskData: { ...s.taskData, [node]: { tasks, runs } } }));
		} catch (error) {
			if (this.clients.get(node) === client && this.taskLoadSeq.get(node) === seq)
				this.set((s) => ({
					taskData: {
						...s.taskData,
						[node]: {
							tasks: s.taskData[node]?.tasks ?? [],
							runs: s.taskData[node]?.runs ?? [],
							error: errorText(error),
						},
					},
				}));
		}
	}

	async requestTask<M extends Extract<MethodName, `task.${string}`>>(
		node: string,
		method: M,
		params: MethodParams<M>,
	): Promise<MethodResult<M>> {
		const client = this.openClient(node);
		if (!client || this.state.nodes[node]?.connection !== "open") throw new Error(`${this.nodeName(node)} 未连接`);
		if (!hostSupportsScheduledTasks(client.host)) throw new Error("请先更新这台电脑上的 Pier，以使用定时任务");
		const result = await client.request(method, params);
		await this.loadTasks(node);
		return result;
	}

	async openTaskRun(node: string, run: ScheduledTaskRun): Promise<void> {
		if (!run.sessionId) throw new Error("本次运行尚未创建会话");
		const client = this.openClient(node);
		if (!client || this.state.nodes[node]?.connection !== "open") throw new Error(`${this.nodeName(node)} 未连接`);
		const { session } = await client.request("session.open", {
			workspaceId: run.workspaceId,
			sessionId: run.sessionId,
		});
		await this.requestTask(node, "task.readRun", { runId: run.id });
		this.upsertSession(session);
		this.selectSession(session);
	}

	/**
	 * Choose the computer whose Pier the settings screen manages. Its settings are read afresh
	 * ("synced"); a sign-in running on the previous computer is cancelled.
	 */
	setSettingsNode(node: string): void {
		const target = node === LOCAL_NODE || this.state.peers.some((p) => p.id === node) ? node : LOCAL_NODE;
		if (target === this.state.settingsNode) return;
		if (this.state.auth) void this.cancelLogin();
		this.set((s) => ({
			settingsNode: target,
			settingsSync: s.settingsSync + 1,
			settingsSyncing: false,
			settingsSyncedAt: undefined,
			providers: target === LOCAL_NODE ? s.localProviders : undefined,
			providersError: undefined,
			extensionProgress: undefined,
		}));
		if (target !== LOCAL_NODE && this.state.nodes[target]?.connection !== "open") this.retryNode(target);
		else void this.loadProviders(target);
	}

	/** Whether the settings screen can manage a page on the chosen computer; the reason when not. */
	settingsBlocker(page: SettingsSection): string | undefined {
		const node = this.state.settingsNode;
		if (node === LOCAL_NODE) return undefined;
		return remotePageBlocker(page, this.nodeName(node), this.state.nodes[node]?.hostInfo);
	}

	/**
	 * Read the managed computer's settings again: its Pier's info (versions, configuration
	 * directory), providers and workspaces; the pages on screen reload everything else. A paired
	 * computer that is offline is reconnected first (the pages load once it is back).
	 */
	async syncSettings(): Promise<void> {
		const node = this.state.settingsNode;
		const name = node === LOCAL_NODE ? "本机" : this.nodeName(node);
		const client = this.openClient(node);
		if (!client) {
			if (node !== LOCAL_NODE) {
				this.retryNode(node);
				this.toast("warning", `${name} 暂时无法连接，正在重试；连接后会自动同步设置`);
			} else {
				this.toast("error", `同步失败：${this.settingsOffline().message}`);
			}
			return;
		}
		if (this.state.settingsSyncing) return;
		this.set((s) => ({ settingsSyncing: true, settingsSync: s.settingsSync + 1 }));
		const current = () => this.state.settingsNode === node && this.clients.get(node) === client;
		try {
			const [info, providers] = await Promise.all([
				client.request("host.info"),
				this.loadProviders(node, true),
				this.loadWorkspaces(node),
			]);
			if (!current()) return;
			this.patchNode(node, { hostInfo: info });
			if (providers) this.toast("info", `已同步 ${name} 的 Pier 设置`);
		} catch (error) {
			if (current()) this.toast("error", `同步 ${name} 的设置失败：${errorText(error)}`);
		} finally {
			if (this.state.settingsNode === node) this.set({ settingsSyncing: false });
		}
	}

	async checkForUpdates(): Promise<UpdateStatus> {
		const request = ++this.updateRequest;
		try {
			const status = await this.bridge.updates.check();
			if (request === this.updateRequest) this.set({ update: status });
			return this.state.update;
		} catch (error) {
			this.toast("error", `检查更新失败：${errorText(error)}`);
			return this.state.update;
		}
	}

	async cancelUpdateCheck(): Promise<void> {
		const request = ++this.updateRequest;
		try {
			const status = await this.bridge.updates.cancelCheck();
			if (request === this.updateRequest) this.set({ update: status });
		} catch (error) {
			this.toast("error", `取消检查失败：${errorText(error)}`);
		}
	}

	/** Download, install, and relaunch. The updater reports failures through its status. */
	async installUpdate(): Promise<void> {
		try {
			await this.bridge.updates.install();
		} catch (error) {
			if (this.state.update.state !== "error") this.toast("error", errorText(error));
		}
	}

	/** Pause the running download; installing again continues where it stopped. */
	async pauseUpdate(): Promise<void> {
		const request = ++this.updateRequest;
		try {
			const status = await this.bridge.updates.cancelInstall();
			if (request === this.updateRequest) this.set({ update: status });
		} catch (error) {
			this.toast("error", `暂停下载失败：${errorText(error)}`);
		}
	}

	async setUpdateAutoCheck(enabled: boolean): Promise<void> {
		const request = ++this.updateRequest;
		try {
			const status = await this.bridge.updates.setAutoCheck(enabled);
			if (request === this.updateRequest) this.set({ update: status });
		} catch (error) {
			this.toast("error", `保存更新设置失败：${errorText(error)}`);
		}
	}

	async setUpdateMirror(prefix: string): Promise<boolean> {
		const request = ++this.updateRequest;
		try {
			const status = await this.bridge.updates.setMirror(prefix);
			if (request !== this.updateRequest) return true;
			this.set({ update: status });
			void this.checkForUpdates();
			return true;
		} catch (error) {
			this.toast("error", `保存更新线路失败：${errorText(error)}`);
			return false;
		}
	}

	/**
	 * Sessions on a computer (this one by default) that are working or waiting for an answer;
	 * installing an update there stops them.
	 */
	async busySessionCount(node = LOCAL_NODE): Promise<number> {
		const client = this.clients.get(node);
		if (!client) return 0;
		const lists = await Promise.all(
			(this.state.nodes[node]?.workspaces ?? []).map((w) =>
				client.request("session.list", { workspaceId: w.id }).then(
					(r) => r.sessions,
					() => this.state.sessions[w.id] ?? [],
				),
			),
		);
		return lists
			.flat()
			.filter((s) => s.state === "streaming" || s.state === "retrying" || s.state === "compacting" || s.pendingUi)
			.length;
	}

	// ---- updates on paired computers ---------------------------------------------------

	private patchPeerUpdate(node: string, patch: Partial<PeerUpdateEntry>): void {
		this.set((s) => {
			const entry: PeerUpdateEntry = { ...s.peerUpdates[node], ...patch };
			for (const key of Object.keys(patch) as Array<keyof PeerUpdateEntry>) {
				if (patch[key] === undefined) delete entry[key];
			}
			return { peerUpdates: { ...s.peerUpdates, [node]: entry } };
		});
	}

	private onPeerUpdateStatus(node: string, status: AppUpdateStatus): void {
		// A download or verification failure there leaves Pier running: report it right away.
		const failed = status.state === "error" && this.state.peerUpdates[node]?.installing;
		this.patchPeerUpdate(node, { status, ...(failed ? { installing: undefined } : {}) });
		if (failed) this.toast("error", `${this.nodeName(node)}：${status.error ?? "更新失败"}`);
	}

	/** The open connection to a paired computer, or undefined while it is offline. */
	private openPeerClient(node: string): PierClient | undefined {
		const client = this.clients.get(node);
		return node !== LOCAL_NODE && client && this.state.nodes[node]?.connection === "open" ? client : undefined;
	}

	/**
	 * Read Pier's updater state on a paired computer (after every (re)connect), and announce the
	 * result of an install this computer started there.
	 */
	async loadPeerUpdate(node: string): Promise<void> {
		const client = this.openPeerClient(node);
		if (!client) return;
		const info = this.state.nodes[node]?.hostInfo;
		const installing = this.state.peerUpdates[node]?.installing;
		if (installing && info && info.version !== installing.from) {
			this.patchPeerUpdate(node, { installing: undefined });
			this.toast("info", `${this.nodeName(node)} 已更新到 Pier v${info.version}`);
		}
		if (!hostUpdatesRemotely(info)) {
			this.patchPeerUpdate(node, { tooOld: true, status: undefined });
			return;
		}
		try {
			const status = await client.request("update.status");
			if (this.clients.get(node) !== client) return;
			this.patchPeerUpdate(node, { status, tooOld: undefined });
			// Back on the old version without installing: the install failed there.
			if (installing && info?.version === installing.from && status.state === "error") {
				this.patchPeerUpdate(node, { installing: undefined });
				this.toast("error", `${this.nodeName(node)}：${status.error ?? "更新失败"}`);
			}
		} catch {
			// Transient; the next reconnect reads it again.
		}
	}

	/**
	 * Check for a new Pier release on a paired computer. `quiet` (the check made when its update
	 * page opens) leaves failures to the page instead of announcing them.
	 */
	async checkPeerUpdate(node: string, quiet = false): Promise<void> {
		const client = this.openPeerClient(node);
		if (!client || this.state.peerUpdates[node]?.busy) return;
		const previous = this.state.peerUpdates[node]?.status;
		this.patchPeerUpdate(node, { busy: "check" });
		try {
			const status = await client.request("update.check", {}, { timeoutMs: 120_000 });
			const current = this.state.peerUpdates[node]?.status;
			if (
				this.openPeerClient(node) !== client ||
				(current !== previous && current?.mirrorPrefix !== status.mirrorPrefix)
			)
				return;
			this.patchPeerUpdate(node, { status });
			if (status.state === "error" && !quiet) {
				this.toast("error", `${this.nodeName(node)}：${status.error ?? "检查更新失败"}`);
			}
		} catch (error) {
			if (!quiet) this.toast("error", `${this.nodeName(node)} 检查更新失败：${errorText(error)}`);
		} finally {
			this.patchPeerUpdate(node, { busy: undefined });
		}
	}

	async setPeerUpdateMirror(node: string, prefix: string): Promise<boolean> {
		const client = this.openPeerClient(node);
		if (!client) return false;
		const previous = this.state.peerUpdates[node]?.status;
		try {
			const status = await client.request("update.setMirror", { prefix });
			if (this.openPeerClient(node) !== client) return false;
			// A newer status event may already have arrived as the host rechecks the route.
			if (this.state.peerUpdates[node]?.status === previous) this.patchPeerUpdate(node, { status });
			return true;
		} catch (error) {
			this.toast("error", `${this.nodeName(node)} 保存更新线路失败：${errorText(error)}`);
			return false;
		}
	}

	/**
	 * Install the newest Pier release on a paired computer; Pier restarts there, and this
	 * computer reconnects once it is back.
	 */
	async installPeerUpdate(node: string): Promise<void> {
		const client = this.openPeerClient(node);
		if (!client || this.state.peerUpdates[node]?.busy) return;
		const from = this.state.nodes[node]?.hostInfo?.version ?? "";
		const name = this.nodeName(node);
		this.patchPeerUpdate(node, { busy: "install" });
		try {
			const status = await client.request("update.install", {}, { timeoutMs: 120_000 });
			const started = status.state === "downloading" || status.state === "installing";
			this.patchPeerUpdate(node, {
				status,
				...(started ? { installing: { from, ...(status.version ? { to: status.version } : {}) } } : {}),
			});
			if (started) {
				this.toast(
					"info",
					`正在更新 ${name}${status.version ? ` 到 Pier v${status.version}` : ""}，完成后会自动重新连接`,
				);
			} else if (status.state === "upToDate") {
				this.toast("info", `${name} 的 Pier v${status.currentVersion} 已是最新版本`);
			} else if (status.state === "error") {
				this.toast("error", `${name}：${status.error ?? "更新失败"}`);
			}
		} catch (error) {
			this.toast("error", `${name} 更新失败：${errorText(error)}`);
		} finally {
			this.patchPeerUpdate(node, { busy: undefined });
		}
	}

	// ---- misc --------------------------------------------------------------------------

	logs(): Promise<string[]> {
		return this.bridge.logs();
	}

	onLog(listener: (line: string) => void): () => void {
		return this.bridge.onLog(listener);
	}

	pickDirectory(): Promise<string | null> {
		return this.bridge.pickDirectory();
	}

	/** Ask where to save a download named `name` on this computer; null when cancelled. */
	saveLocalFile(name: string): Promise<LocalFileSink | null> {
		return this.bridge.saveFile(name);
	}

	/** Copy an image shown in a chat (a data URL) to the clipboard. */
	async copyImage(src: string): Promise<void> {
		try {
			await this.bridge.copyImage(src);
			this.toast("info", "已复制图片");
		} catch (error) {
			this.toast("error", `复制图片失败：${errorText(error)}`);
		}
	}

	/** Save an image shown in a chat (a base64 data URL) to a file on this computer. */
	async saveImage(src: string): Promise<void> {
		const image = parseDataUrl(src);
		if (!image) {
			this.toast("error", "无法保存这张图片");
			return;
		}
		let sink: LocalFileSink | null = null;
		try {
			sink = await this.saveLocalFile(imageFileName(image.mimeType));
			if (!sink) return;
			await sink.write(image.base64);
			const savedTo = (await sink.finish()) ?? sink.path;
			this.toast("info", savedTo ? `已保存图片到 ${savedTo}` : "已保存图片");
		} catch (error) {
			await sink?.abort().catch(() => {});
			this.toast("error", `保存图片失败：${errorText(error)}`);
		}
	}

	/**
	 * Browser location follows the workspace host. Default local browsing needs no managed session;
	 * `managed` (the panel's browser) launches a Pier-managed browser on this computer instead,
	 * drawn in the panel (1.69) or, on an older Host, in its own window.
	 */
	async openBrowser(
		workspaceId: string,
		url: string,
		controlled = false,
		transport: "webrtc" | "websockets" = "webrtc",
		managed = false,
	) {
		const parsed = new URL(url);
		if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
			throw new Error("请输入不带用户名和密码的 HTTP 或 HTTPS 地址");
		const node = this.nodeOf(workspaceId);
		if (node === LOCAL_NODE && !controlled && !managed) {
			await this.bridge.openExternal(parsed.href);
			return undefined;
		}
		const local = this.nodeClient(LOCAL_NODE);
		if (!local) throw new Error("尚未连接到本机 Pier Host");
		const version = local.host?.protocolVersion?.split(".").map(Number);
		const minor = version?.[0] === 1 ? (version[1] ?? 0) : 0;
		if (node !== LOCAL_NODE && minor < 48) throw new Error("请先更新本机 Pier（自动准备远程浏览器需要协议 1.48）");
		if (node === LOCAL_NODE && managed && !controlled && minor < 67)
			throw new Error("请先更新本机 Pier（面板中的浏览器需要协议 1.67）");
		return local.request(
			"browser.open",
			{
				workspaceId,
				url: parsed.href,
				controlled,
				...(node === LOCAL_NODE
					? {
							mode: "service" as const,
							...(managed && minor >= 67 ? { managed: true } : {}),
							...(managed && minor >= 69 ? { embedded: true, ...browserLocale() } : {}),
						}
					: { mode: "remote" as const, peerId: node, transport }),
			},
			{ timeoutMs: node === LOCAL_NODE ? 60_000 : BROWSER_OPEN_TIMEOUT_MS },
		);
	}

	/** Ask for files to upload to a web page in the panel's browser; empty when cancelled. */
	pickFiles(multiple: boolean): Promise<string[]> {
		return this.bridge.pickFiles(multiple);
	}

	/** Whether this computer's Host can drive the browsers it opens (`browser.control`, 1.67). */
	get canControlBrowsers(): boolean {
		const version = parseProtocolVersion(this.nodeClient(LOCAL_NODE)?.host?.protocolVersion ?? "");
		return !!version && version.major === 1 && version.minor >= 67;
	}

	/** Whether this computer's Host draws the panel's browser in the panel (`embedded`, 1.69). */
	get canEmbedBrowsers(): boolean {
		const version = parseProtocolVersion(this.nodeClient(LOCAL_NODE)?.host?.protocolVersion ?? "");
		return !!version && version.major === 1 && version.minor >= 69;
	}

	/** Drive a browser this window opened: the panel's address bar, tabs, element picking. */
	async browserControl(browserId: string, command: BrowserControl, timeoutMs = 30_000): Promise<BrowserControlResult> {
		const local = this.nodeClient(LOCAL_NODE);
		if (!local) throw new Error("尚未连接到本机 Pier Host");
		return local.request("browser.control", { browserId, command }, { timeoutMs });
	}

	/** Resolve localhost against the conversation/terminal's host before opening it locally. */
	async openWorkspaceUrl(url: string, workspaceId?: string, hostNode?: string): Promise<void> {
		const node = hostNode ?? (workspaceId ? this.nodeOf(workspaceId) : LOCAL_NODE);
		const remoteUrl = remoteServiceUrl(url);
		if (node === LOCAL_NODE || !remoteUrl) {
			try {
				await this.bridge.openExternal(url);
			} catch {
				this.toast("error", "无法打开网页，请检查链接和系统默认浏览器设置");
			}
			return;
		}
		const client = this.nodeClient(LOCAL_NODE);
		const browserWorkspace = workspaceId ?? this.state.nodes[node]?.workspaces[0]?.id;
		if (!browserWorkspace) {
			this.toast("info", "此链接位于远程主机。可在下方「端口」中映射后打开。");
			return;
		}
		if (!client) {
			this.toast("error", "尚未连接到本机 Pier Host");
			return;
		}
		try {
			const info = await client.request(
				"browser.open",
				{ peerId: node, workspaceId: browserWorkspace, url: remoteUrl, mode: "service" },
				{ timeoutMs: 60_000 },
			);
			await this.bridge.openExternal(info.localUrl);
		} catch (error) {
			this.toast("error", `无法打开远程网页：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	openExternal(url: string): void {
		void this.bridge.openExternal(url);
	}

	/** Whether local paths can be shown in the system file manager (desktop app only). */
	get canRevealPaths(): boolean {
		return Boolean(this.bridge.revealPath) && this.isLocalNode;
	}

	/** Whether this computer's paths can be shown in the system file manager, whatever is on screen. */
	get canRevealLocalPaths(): boolean {
		return Boolean(this.bridge.revealPath);
	}

	revealPath(path: string): void {
		const reveal = this.bridge.revealPath;
		if (!reveal) return;
		reveal(path).catch((error: unknown) =>
			this.toast("error", `无法在文件管理器中显示：${error instanceof Error ? error.message : String(error)}`),
		);
	}

	quit(): void {
		void this.bridge.quit();
	}
}

export const StoreContext = createContext<PierStore | null>(null);

export function useStore(): PierStore {
	const store = useContext(StoreContext);
	if (!store) throw new Error("PierStore missing");
	return store;
}

export function useAppState<T>(selector: (state: AppState) => T): T {
	const store = useStore();
	return useSyncExternalStore(store.subscribe, () => selector(store.getState()));
}

/**
 * Whether the main window may manage the shown computer: add and remove workspaces, change
 * approval policies, and edit files. Always true for this computer; for a paired computer,
 * when its host trusts paired devices (protocol 1.10 or later).
 */
export function useCanManageNode(): boolean {
	return useAppState((s) => s.node === LOCAL_NODE || hostAllowsRemoteManagement(s.hostInfo));
}

/** Whether this computer may manage the computer a workspace belongs to. */
export function useCanManageWorkspace(workspaceId: string | undefined): boolean {
	return useAppState((s) => {
		const node = (workspaceId && s.workspaceNodes[workspaceId]) || s.node;
		return node === LOCAL_NODE || hostAllowsRemoteManagement(s.nodes[node]?.hostInfo);
	});
}

/** Whether the computer of a workspace can archive and bulk-clean sessions (protocol 1.14). */
export function useCanArchiveSessions(workspaceId: string | undefined): boolean {
	return useAppState((s) => {
		const node = (workspaceId && s.workspaceNodes[workspaceId]) || s.node;
		return hostCanArchiveSessions(s.nodes[node]?.hostInfo);
	});
}

/** This computer and every paired computer, with their connection and workspaces. */
export function useComputers(): ComputerInfo[] {
	const store = useStore();
	const nodes = useAppState((s) => s.nodes);
	const peers = useAppState((s) => s.peers);
	const localName = useAppState((s) => s.localHostInfo?.hostName);
	const hostReady = useAppState((s) => s.host.state === "ready");
	// biome-ignore lint/correctness/useExhaustiveDependencies: the list is derived from these.
	return useMemo(() => store.computers(), [store, nodes, peers, localName, hostReady]);
}

/** Whether any computer other than this one is paired (workspaces then show their computer). */
export function useHasPeers(): boolean {
	return useAppState((s) => s.peers.length > 0);
}

/** Workspaces of the computer the settings screen manages (for project-scoped settings). */
export function useSettingsWorkspaces(): WorkspaceInfo[] {
	return useAppState((s) => (s.nodes[s.settingsNode] ?? EMPTY_NODE).workspaces);
}

/** The computer the settings screen manages, and whether it can be reached. */
export interface SettingsTarget {
	node: string;
	name: string;
	local: boolean;
	/** Its Pier Host can be called right now. */
	online: boolean;
	connection: ClientState | "none";
	hostInfo?: HostInfo | undefined;
	connectError?: string | undefined;
	revoked: boolean;
}

export function useSettingsTarget(): SettingsTarget {
	const store = useStore();
	const node = useAppState((s) => s.settingsNode);
	const state = useAppState((s) => s.nodes[s.settingsNode] ?? EMPTY_NODE);
	const hostReady = useAppState((s) => s.host.state === "ready");
	const localConnection = useAppState((s) => s.localConnection);
	const peers = useAppState((s) => s.peers);
	const localName = useAppState((s) => s.localHostInfo?.hostName);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the name is derived from these.
	return useMemo(() => {
		const local = node === LOCAL_NODE;
		return {
			node,
			name: store.nodeName(node),
			local,
			online: hostReady && localConnection === "open" && (local || state.connection === "open"),
			connection: state.connection,
			hostInfo: state.hostInfo,
			connectError: state.connectError,
			revoked: state.revoked === true,
		};
	}, [store, node, state, hostReady, localConnection, peers, localName]);
}

const EMPTY_VIEW: ChatView | undefined = undefined;

export function useChatView(chat: ChatController | undefined): ChatView | undefined {
	return useSyncExternalStore(chat?.subscribe ?? noopSubscribe, chat ? chat.getView : () => EMPTY_VIEW);
}

function noopSubscribe(): () => void {
	return () => {};
}
