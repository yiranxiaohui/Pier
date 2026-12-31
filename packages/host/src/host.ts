import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { normalizeUpdateMirror } from "@pier/client";
import { keyFingerprint } from "@pier/crypto";
import {
	type AccountLine,
	type AgentConfigRuntime,
	type AgentConfigScope,
	type AgentInstallationResult,
	type AppUpdateStatus,
	type EventFrame,
	type ExtensionReloadSummary,
	type ExtensionScope,
	type HandoffBlock,
	type HandoffInfo,
	type HandoffSource,
	type HostInfo,
	handoffDisplayText,
	isMethodName,
	isProtocolCompatible,
	type KnownMessages,
	LOCAL_ONLY_EVENTS,
	LOCAL_ONLY_METHODS,
	type MethodName,
	MethodParamsSchemas,
	type MethodResult,
	type ParsedMethodParams,
	type PierHostEvent,
	PierProtocolError,
	PROTOCOL_VERSION,
	parseClientFrame,
	parseHandoffPrompt,
	type ResourceRuntime,
	type ResponseFrame,
	type WorkspaceInfo,
	YUNLIAN_LINES,
} from "@pier/protocol";
import { accountApi, requireAccountApi } from "./account-route.ts";
import { type BrowserOptions, LocalBrowsers } from "./browser/browsers.ts";
import { BrowserControllers } from "./browser/controllers.ts";
import { type RemoteBrowserOptions, RemoteBrowsers } from "./browser/remote-browsers.ts";
import { HostTunnels } from "./browser/tunnels.ts";
import { ClaudeCodeRuntime, type ClaudeCodeRuntimeOptions, claudeConfigDir } from "./claude/claude-runtime.ts";
import { CodexRuntime, type CodexRuntimeOptions, codexHome } from "./codex/codex-runtime.ts";
import { ConfigStore } from "./config.ts";
import {
	badFrameResponse,
	Connection,
	type ConnectionKind,
	type RemoteDevice,
	type RequestHandler,
	type Transport,
} from "./connection.ts";
import { ContextLimitStore } from "./context-limits.ts";
import { DiagnosticLog } from "./diagnostic-log.ts";
import { GitService, samePath } from "./git.ts";
import { buildHandoffRecord, buildNativeHandoffNote } from "./handoff.ts";
import { HermesRuntime, type HermesRuntimeOptions } from "./hermes/hermes-runtime.ts";
import { absoluteHostDirectory, listHostDirectories, listHostDrives } from "./host-directories.ts";
import { hostFileTarget } from "./host-files.ts";
import { HostProcessManager } from "./host-processes.ts";
import { HostStatsSampler } from "./host-stats.ts";
import { ImageStudioService } from "./image-studio.ts";
import { errorMessage, type ManagedSession, runtimeName } from "./managed-session.ts";
import { ModelPriceSync } from "./model-price-sync.ts";
import { loginStatus, NativeAccounts, nativeRuntime, profileEnv } from "./native-accounts.ts";
import {
	buildConversation,
	closeTurns,
	conversationCharacters,
	fitConversation,
} from "./native-handoff/conversation.ts";
import { NativeLogins } from "./native-login.ts";
import { NativeQuotaCache } from "./native-quota-cache.ts";
import { LoopbackRelays } from "./oauth-loopback.ts";
import { OpenCodeRuntime, type OpenCodeRuntimeOptions, opencodeConfigDir } from "./opencode/opencode-runtime.ts";
import { detectPackageManagers } from "./package-managers.ts";
import {
	accountPath,
	archivedSessionsPath,
	configPath,
	contextLimitsPath,
	defaultPierDir,
	extensionTrashDir,
	locksDir,
	peersPath,
	progressDir,
	sessionTrashDir,
} from "./paths.ts";
import { PeerManager, type PeerManagerOptions } from "./peers/peers.ts";
import { addPeerOverSsh, type SshAddHooks } from "./peers/ssh/add.ts";
import { AccountManager } from "./pi/account.ts";
import { PiEnvironment, type PiEnvironmentOptions } from "./pi/environment.ts";
import { ExtensionManager, type ExtensionTarget } from "./pi/extensions.ts";
import { PiInstaller, type PiInstallerOptions } from "./pi/installer.ts";
import { ModelPrices } from "./pi/model-prices.ts";
import { NewApiManager } from "./pi/newapi.ts";
import { PackageCatalog, type PackageCatalogOptions } from "./pi/package-catalog.ts";
import { PiRuntime } from "./pi/pi-runtime.ts";
import { ProviderManager } from "./pi/providers.ts";
import { PI_PATH_OVERRIDE, PiLoader } from "./pi/sdk.ts";
import { PiSettingsFiles } from "./pi/settings-files.ts";
import { setStreamIdleTimeoutLog } from "./pi/stream-idle-timeout.ts";
import { LocalPortForwards } from "./ports/forwards.ts";
import { HostPortSampler } from "./ports/listening.ts";
import { ProgressStore } from "./progress-store.ts";
import { realPathSync } from "./real-path.ts";
import { type PairingCaller, RemoteAccess, type RemoteAccessOptions } from "./remote/remote-access.ts";
import { AgentConfigFiles } from "./runtimes/agent-config.ts";
import { ClaudePlugins } from "./runtimes/claude-plugins.ts";
import { CodexPlugins } from "./runtimes/codex-plugins.ts";
import { AgentInstaller, type AgentInstallerOptions, type InstallableRuntime } from "./runtimes/installation.ts";
import { configureInstallationPath } from "./runtimes/installation-path.ts";
import { McpManager } from "./runtimes/mcp.ts";
import { testMcp } from "./runtimes/mcp-client.ts";
import type { PluginManagers } from "./runtimes/plugin-files.ts";
import { SkillManager } from "./runtimes/skills.ts";
import type { AgentRuntime } from "./runtimes/types.ts";
import { ScheduledTasks } from "./scheduled-tasks.ts";
import { SessionArchiveStore } from "./session-archive.ts";
import { SessionPool } from "./session-pool.ts";
import { needsTitle, summarizeTitle } from "./session-titles.ts";
import type { AppShell, AppUpdater, ShellMethod, TerminalProvider } from "./shell.ts";
import { SpeechService } from "./speech.ts";
import { standaloneExecutable } from "./standalone/self.ts";
import { HostTerminals } from "./terminals.ts";
import { UsageStatsCollector } from "./usage-stats.ts";
import {
	createWorkspaceDirectory,
	createWorkspaceFile,
	deleteWorkspacePath,
	listWorkspaceDirectory,
	previewWorkspaceFile,
	readPreviewBytes,
	readWorkspaceBytes,
	readWorkspaceFile,
	writeWorkspaceFile,
} from "./workspace-files.ts";
import { transferWorkspacePath } from "./workspace-path-transfers.ts";
import { WorkspaceUploads } from "./workspace-uploads.ts";
import { XraySources } from "./xray/sources.ts";

export const PIER_HOST_VERSION = "0.3.49";

/**
 * With `deferPiLoad`, how long the Host waits for a request that needs pi before loading it
 * unasked. Clients ask right after connecting (the desktop app with `provider.list`), so this
 * mostly matters to hosts nobody uses yet; it leaves a slow desktop window time to connect.
 */
const PI_LOAD_DELAY_MS = 5000;

/** Methods that need the pi SDK: model providers, the default model and pi packages. */
const PI_METHODS: ReadonlySet<MethodName> = new Set<MethodName>([
	"provider.list",
	"provider.login",
	"provider.loginRespond",
	"provider.loginCancel",
	"provider.logout",
	"provider.saveCustom",
	"provider.removeCustom",
	"provider.probeModels",
	"model.setContextWindow",
	"model.setDefault",
	"extension.list",
	"extension.install",
	"extension.remove",
	"extension.update",
	"extension.checkUpdates",
	"extension.setEnabled",
	"extension.delete",
]);

function agentPathOverride(runtime: InstallableRuntime): string {
	return runtime === "codex" ? "PIER_CODEX_PATH" : runtime === "opencode" ? "PIER_OPENCODE_PATH" : "PIER_CLAUDE_PATH";
}

/**
 * How the single-file Pier running without its desktop (`pier run` or the installed service)
 * is updated, for the "unsupported" update status that paired computers show.
 */
export function standaloneUpdateHint(): string | undefined {
	if (!standaloneExecutable.path) return undefined;
	return standaloneExecutable.installed
		? "该电脑运行的是 Pier 单文件版，但当前没有可用的远程更新器。请用 pier start 启动已安装的 systemd 服务，或在该电脑上运行 pier update；下载慢或卡住时可加 --mirror ghfast（或 gh-proxy、ghproxy）选择下载线路"
		: "该电脑运行的是 Pier 单文件版（未安装为服务），不能在这里远程更新。请在该电脑上重新运行安装脚本，或下载新版单文件替换";
}

/** How Pier introduces itself to NewAPI sites (their login sessions list shows the system). */
function pierUserAgent(): string {
	const system = { win32: "Windows", darwin: "Mac OS", linux: "Linux" }[process.platform as string];
	return `Pier/${PIER_HOST_VERSION}${system ? ` (${system})` : ""}`;
}

/** The source a handoff record names (1.81). */
function handoffSourceOf(block: HandoffBlock): HandoffSource {
	return {
		sessionId: block.sessionId ?? "",
		runtime: block.runtime,
		...(block.title ? { title: block.title } : {}),
		...(block.mode ? { mode: block.mode } : {}),
	};
}

/** Context window assumed for a native handoff (1.87) when the target's default model does not say. */
const DEFAULT_HANDOFF_WINDOW = 200_000;
/** Bounds of the tokens a converted conversation may take. */
const MIN_HANDOFF_BUDGET = 16_000;
const MAX_HANDOFF_BUDGET = 160_000;
/** Longest record of the turns of a converted conversation that did not fit. */
const EARLIER_RECORD_CHARS = 24_000;

/** Unauthenticated connections are closed after this long without a successful `host.hello`. */
export const HELLO_TIMEOUT_MS = 10_000;

/** Messages `session.messages` returns when the client does not say how many (1.85). */
const DEFAULT_TRANSCRIPT_PAGE = 100;

/**
 * How long `session.abort` waits for the run to stop. Past it the request fails with `TIMEOUT`, so
 * that the client says the agent did not stop instead of waiting until its own request times out.
 */
export const ABORT_WAIT_MS = 20_000;

export interface PierHostOptions {
	pierDir?: string;
	/** A ready environment, or options to create one. */
	env?: PiEnvironment | PiEnvironmentOptions;
	/**
	 * Do not wait for pi in `create` (the sidecar): load it when a request needs it, or
	 * `PI_LOAD_DELAY_MS` later, so the Host listens and answers what needs no pi first.
	 * Requests that need pi wait for it (see `PiEnvironment.deferLoad`).
	 */
	deferPiLoad?: boolean;
	/** Token local clients must present in `host.hello`. Required for local connections. */
	localToken: string;
	uiTimeoutMs?: number;
	idleTimeoutMs?: number;
	/** How long `session.abort` waits for the run to stop (default {@link ABORT_WAIT_MS}). */
	abortWaitMs?: number;
	eventLogCapacity?: number;
	sweepIntervalMs?: number;
	/** Remote access overrides (tests, CLI flags). Saved settings live in config.json. */
	remote?: RemoteAccessOptions;
	/** Outgoing connections to paired computers (tests). */
	peers?: PeerManagerOptions;
	/** Adding computers over SSH (tests). */
	sshAdd?: Pick<SshAddHooks, "knownHostsFiles" | "sshDir" | "executable" | "fetch">;
	/** Diagnostic log sink (stderr in the sidecar). */
	log?: (message: string) => void;
	/** Site of the personal center (tests). Defaults to 云链API and its lines. */
	accountSite?: string;
	/** Lines of the personal center's site (tests); win over `accountSite`. */
	accountLines?: AccountLine[];
	/** Where `extension.search` looks (tests). Defaults to pi.dev with the npm registry as fallback. */
	packageCatalog?: PackageCatalogOptions;
	/** The desktop app the host runs in (its updater and terminals), when there is one. */
	shell?: AppShell;
	/** Native updater for an installed standalone service. */
	updater?: AppUpdater;
	/**
	 * Terminals the host runs itself without the desktop app (`pty-terminals.ts`); the app's
	 * `shell` runs its own instead.
	 */
	terminals?: TerminalProvider;
	/**
	 * Agent runtimes besides pi (1.22). Each is on by default and available when its CLI is
	 * installed; `false` turns one off.
	 */
	agents?: {
		claudeCode?: ClaudeCodeRuntimeOptions | false;
		codex?: CodexRuntimeOptions | false;
		opencode?: OpenCodeRuntimeOptions | false;
		hermes?: HermesRuntimeOptions | false;
	};
	/**
	 * Configuration directories of Claude Code, Codex and OpenCode for `agentConfig.*` (tests).
	 * Default to the runtimes' own (`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `XDG_CONFIG_HOME`, else
	 * `~/.claude` / `~/.codex` / `~/.config/opencode`).
	 */
	agentConfigDirs?: Partial<Record<AgentConfigRuntime, string>>;
	/** Shared skill home (tests); defaults to the current user's home. */
	resourceHome?: string;
	/** Installer dependencies for tests; production always downloads official native releases. */
	agentInstaller?: Pick<
		AgentInstallerOptions,
		"fetch" | "probe" | "homeDirectory" | "configurePath" | "opencodeTarget"
	>;
	/** pi's installer (tests: a fake command runner). */
	piInstaller?: Pick<PiInstallerOptions, "fetch" | "run" | "platform" | "findNode">;
	/**
	 * Reads the user's PATH again and adds its new entries to this process (main.ts: the registry on
	 * Windows, the login shell on macOS / Linux unless the Host started in a terminal). Run before
	 * installing pi, so a Node.js installed while the Host runs is found without a restart.
	 */
	refreshPath?: () => Promise<string[] | undefined>;
	browser?: BrowserOptions;
	remoteBrowser?: RemoteBrowserOptions;
	/**
	 * Whether a long first prompt is summarized into the session's name with the default model
	 * (session-titles.ts). On by default; tests turn it off so their model responses stay in order.
	 */
	sessionTitles?: boolean;
}

/** Remote methods recorded in the audit log. */
const AUDITED_METHODS = new Set<MethodName>([
	"host.killProcess",
	"skills.save",
	"skills.import",
	"skills.setEnabled",
	"skills.delete",
	"mcp.save",
	"mcp.setEnabled",
	"mcp.delete",
	"mcp.test",
	"plugins.install",
	"plugins.setEnabled",
	"plugins.uninstall",
	"tunnel.open",
	"browser.remoteOpen",
	"browser.remoteClose",
	"browser.remoteTransport",
	"browser.attach",
	"browser.action",
	"task.create",
	"task.update",
	"task.setStatus",
	"task.delete",
	"task.run",
	"task.stop",
	"task.readRun",
	"session.create",
	"session.open",
	"session.close",
	"session.delete",
	"session.archive",
	"session.cleanup",
	"session.fork",
	"session.rewind",
	"session.handoff",
	"session.rename",
	"session.prompt",
	"session.steer",
	"session.followUp",
	"session.abort",
	"session.compact",
	"session.subagentStop",
	"session.reload",
	"model.set",
	"thinking.set",
	"fast.set",
	"speed.set",
	"contextLimit.set",
	"session.setContextWindow",
	"ui.respond",
	// Managing the computer (open to paired devices since 1.10).
	"workspace.add",
	"workspace.remove",
	"workspace.setPolicy",
	"workspace.previewFile",
	"workspace.authorizeFilePreview",
	"workspace.writeFile",
	"workspace.createFile",
	"workspace.createDirectory",
	"workspace.deletePath",
	"workspace.transferPath",
	"workspace.uploadStart",
	"host.uploadStart",
	"host.readFile",
	"host.writeFile",
	"host.createFile",
	"host.createDirectory",
	"host.deletePath",
	"host.transferPath",
	"workspace.uploadFinish",
	"model.setContextWindow",
	"model.setDefault",
	"provider.login",
	"provider.logout",
	"provider.saveCustom",
	"provider.removeCustom",
	"newapi.useToken",
	"newapi.authorizeStart",
	"account.setLine",
	"account.authorizeStart",
	"account.login",
	"account.register",
	"account.useToken",
	"account.logout",
	"extension.install",
	"extension.remove",
	"extension.update",
	"extension.setEnabled",
	"extension.delete",
	"update.install",
	"update.setMirror",
	"runtime.install",
	"runtime.setAutoUpdate",
	"runtime.setAccountProxy",
	"runtime.updateProxySources",
	"runtime.updateAccount",
	"runtime.loginStart",
	"suggestions.set",
	"progress.set",
	"speech.configure",
	"settings.update",
	"settings.write",
	"agentConfig.update",
	"agentConfig.write",
	// Git source control (1.28).
	"git.stage",
	"git.unstage",
	"git.discard",
	"git.commit",
	"git.checkout",
	"git.deleteBranch",
	"git.fetch",
	"git.pull",
	"git.push",
	"git.stash",
	"git.init",
	"git.addWorktree",
	"git.removeWorktree",
	"git.pruneWorktrees",
	// Opening a shell on this computer (1.18); what is typed into it is not recorded.
	"terminal.open",
	// Pairing new devices on behalf of this computer (1.84).
	"pairing.start",
	"pairing.cancel",
	"pairing.respond",
]);

/** `browser.remoteControl` operations recorded in the audit log (1.67). */
const AUDITED_BROWSER_CONTROLS = new Set(["navigate", "newTab", "pick", "capture"]);

/** The paired device behind a remote connection calling `pairing.*` (1.84); local windows are none. */
function pairingCaller(connection: Connection): PairingCaller | undefined {
	return connection.kind === "remote" && connection.device ? { connection, device: connection.device } : undefined;
}

function auditDetail(method: MethodName, params: Record<string, unknown>): Record<string, unknown> | undefined {
	switch (method) {
		case "host.killProcess":
			return { pid: params.pid, force: params.force === true };
		case "skills.save":
		case "skills.import":
		case "skills.setEnabled":
		case "skills.delete":
		case "mcp.save":
		case "mcp.setEnabled":
		case "mcp.delete":
		case "mcp.test":
			return { runtime: params.runtime, scope: params.scope, name: params.name, workspaceId: params.workspaceId };
		case "plugins.install":
			return { runtime: params.runtime, id: params.id };
		case "plugins.setEnabled":
			return { runtime: params.runtime, id: params.id, enabled: params.enabled, workspaceId: params.workspaceId };
		case "plugins.uninstall":
			return { runtime: params.runtime, id: params.id, keepData: params.keepData, workspaceId: params.workspaceId };
		case "tunnel.open":
			return { host: params.host, port: params.port };
		case "browser.remoteOpen":
		case "browser.remoteClose":
		case "browser.remoteTransport":
		case "browser.attach":
			return { workspaceId: params.workspaceId, browserId: params.browserId };
		case "browser.action":
			return { workspaceId: params.workspaceId, action: (params.command as { action?: string })?.action };
		case "browser.remoteControl":
			return { browserId: params.browserId, op: (params.command as { op?: string })?.op };
		case "task.create":
			return { workspaceId: params.workspaceId, runtime: params.runtime };
		case "task.update":
		case "task.setStatus":
		case "task.delete":
		case "task.run":
		case "task.stop":
			return { taskId: params.taskId };
		case "task.readRun":
			return { runId: params.runId };
		case "pairing.respond":
			return { requestId: params.requestId, accept: params.accept };
		case "runtime.install":
			return { runtime: params.runtime, ...(params.source ? { source: params.source } : {}) };
		case "runtime.loginStart":
			return { runtime: params.runtime };
		case "runtime.updateAccount":
			return { runtime: params.runtime, action: (params.change as { action: string }).action };
		case "runtime.updateProxySources":
			return { action: params.action };
		case "runtime.setAccountProxy":
			return { runtime: params.runtime, enabled: params.proxy !== null };
		case "runtime.setAutoUpdate":
			return { runtime: params.runtime, enabled: params.enabled };
		case "suggestions.set":
			return { enabled: params.enabled };
		case "progress.set":
			return {
				...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
				...(params.everySteps !== undefined ? { everySteps: params.everySteps } : {}),
			};
		case "session.prompt":
		case "session.steer":
		case "session.followUp":
			return {
				textLength: typeof params.text === "string" ? params.text.length : 0,
				images: Array.isArray(params.images) ? params.images.length : 0,
			};
		case "ui.respond": {
			const response = (params.response ?? {}) as Record<string, unknown>;
			return {
				requestId: params.requestId,
				...(response.decision ? { decision: response.decision } : {}),
				...(response.confirmed !== undefined ? { confirmed: response.confirmed } : {}),
				...(response.cancelled ? { cancelled: true } : {}),
			};
		}
		case "session.subagentStop":
			return params.subagentId === undefined ? { all: true } : { subagentId: params.subagentId };
		case "model.set":
			return { provider: params.provider, modelId: params.modelId };
		case "thinking.set":
			return { level: params.level };
		case "speed.set":
			return { speed: params.speed };
		case "fast.set":
			return { enabled: params.enabled };
		case "session.setContextWindow":
			return { contextWindow: params.contextWindow, ...(params.asDefault ? { asDefault: true } : {}) };
		case "contextLimit.set":
			return { limit: params.limit, ...(params.asDefault ? { asDefault: true } : {}) };
		case "workspace.add":
			return { path: params.path, ...(params.policy ? { policy: params.policy } : {}) };
		case "workspace.remove":
			return { workspaceId: params.workspaceId };
		case "session.archive":
			return { workspaceId: params.workspaceId, archived: params.archived };
		case "session.handoff":
			return { workspaceId: params.workspaceId, source: params.sessionId, runtime: params.runtime ?? "pi" };
		case "session.cleanup":
			return {
				workspaceId: params.workspaceId,
				action: params.action,
				...(params.modifiedBefore ? { modifiedBefore: params.modifiedBefore } : {}),
				...(params.scope ? { scope: params.scope } : {}),
				...(params.dryRun ? { dryRun: true } : {}),
			};
		case "workspace.setPolicy":
			return { workspaceId: params.workspaceId, policy: params.policy };
		case "workspace.writeFile":
			return {
				workspaceId: params.workspaceId,
				path: params.path,
				bytes: typeof params.text === "string" ? Buffer.byteLength(params.text) : 0,
			};
		case "workspace.previewFile":
		case "workspace.createFile":
		case "workspace.createDirectory":
		case "workspace.deletePath":
			return { workspaceId: params.workspaceId, path: params.path };
		case "workspace.transferPath":
			return {
				workspaceId: params.workspaceId,
				path: params.path,
				destinationWorkspaceId: params.destinationWorkspaceId,
				destinationPath: params.destinationPath,
				mode: params.mode,
				overwrite: params.overwrite === true,
			};
		case "workspace.authorizeFilePreview":
		case "workspace.readBytes":
			return { workspaceId: params.workspaceId, path: params.path, expectedRealPath: params.expectedRealPath };
		case "workspace.uploadStart":
			return {
				workspaceId: params.workspaceId,
				path: params.path,
				bytes: params.size,
				...(params.overwrite ? { overwrite: true } : {}),
			};
		case "host.readBytes":
		case "host.uploadStart":
		case "host.readFile":
		case "host.createFile":
		case "host.createDirectory":
		case "host.deletePath":
			return { directory: params.directory, path: params.path };
		case "host.writeFile":
			return {
				directory: params.directory,
				path: params.path,
				bytes: typeof params.text === "string" ? Buffer.byteLength(params.text) : 0,
			};
		case "host.transferPath":
			return {
				directory: params.directory,
				path: params.path,
				destinationDirectory: params.destinationDirectory,
				destinationPath: params.destinationPath,
				mode: params.mode,
				overwrite: params.overwrite === true,
			};
		case "workspace.uploadFinish":
			return { uploadId: params.uploadId };
		case "model.setContextWindow":
			return { provider: params.provider, modelId: params.modelId, contextWindow: params.contextWindow };
		case "model.setDefault":
			return { provider: params.provider, modelId: params.modelId };
		case "provider.login":
			return { providerId: params.providerId, method: params.method };
		case "provider.logout":
		case "provider.removeCustom":
			return { providerId: params.providerId };
		case "provider.saveCustom": {
			const provider = (params.provider ?? {}) as Record<string, unknown>;
			return { providerId: provider.id };
		}
		case "extension.install":
		case "extension.remove":
			return { source: params.source, ...(params.scope ? { scope: params.scope } : {}) };
		case "extension.update":
			return params.source ? { source: params.source } : undefined;
		case "extension.setEnabled":
			return { type: params.type, path: params.path, enabled: params.enabled };
		case "extension.delete":
			return { type: params.type ?? "extensions", path: params.path };
		case "settings.update":
			return {
				scope: params.scope,
				...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
				keys: Array.isArray(params.changes)
					? params.changes.map((c) => ((c as { path?: string[] }).path ?? []).join("."))
					: [],
			};
		case "settings.write":
			return {
				scope: params.scope,
				...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
				bytes: typeof params.text === "string" ? Buffer.byteLength(params.text) : 0,
			};
		case "git.stage":
		case "git.unstage":
		case "git.discard":
			return {
				workspaceId: params.workspaceId,
				paths: Array.isArray(params.paths) ? params.paths.length : "all",
			};
		case "git.commit":
			return {
				workspaceId: params.workspaceId,
				...(params.amend ? { amend: true } : {}),
				...(params.all ? { all: true } : {}),
			};
		case "git.checkout":
		case "git.deleteBranch":
			return { workspaceId: params.workspaceId, branch: params.branch, ...(params.create ? { create: true } : {}) };
		case "git.fetch":
		case "git.pull":
		case "git.push":
		case "git.stash":
		case "git.init":
		case "git.pruneWorktrees":
			return { workspaceId: params.workspaceId, ...(params.action ? { action: params.action } : {}) };
		case "git.addWorktree":
			return {
				workspaceId: params.workspaceId,
				path: params.path,
				...(params.branch ? { branch: params.branch } : {}),
				...(params.create ? { create: true } : {}),
			};
		case "git.removeWorktree":
			return { workspaceId: params.workspaceId, path: params.path, ...(params.force ? { force: true } : {}) };
		case "terminal.open":
			return params.cwd ? { cwd: params.cwd } : undefined;
		case "agentConfig.update":
			// Key names only: values may be API keys.
			return {
				runtime: params.runtime,
				scope: params.scope,
				...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
				keys: Array.isArray(params.changes)
					? params.changes.map((c) => ((c as { path?: string[] }).path ?? []).join("."))
					: [],
			};
		case "agentConfig.write":
			return {
				runtime: params.runtime,
				scope: params.scope,
				...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
				bytes: typeof params.text === "string" ? Buffer.byteLength(params.text) : 0,
			};
		default:
			return undefined;
	}
}

interface HandlerContext {
	connection: Connection;
	after(fn: () => void): void;
}

function uploadResume(connection: Connection, resume: ParsedMethodParams<"workspace.uploadStart">["resume"]) {
	if (!resume) return undefined;
	const peer = connection.kind === "local" ? "local" : `device:${connection.device?.id}`;
	return { ...resume, peer };
}

type Handlers = {
	[M in MethodName]: (ctx: HandlerContext, params: ParsedMethodParams<M>) => Promise<MethodResult<M>> | MethodResult<M>;
};

function tokensEqual(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

function toProtocolError(error: unknown): PierProtocolError {
	if (error instanceof PierProtocolError) return error;
	return new PierProtocolError("INTERNAL", error instanceof Error ? error.message : String(error));
}

/**
 * Pier Host: owns workspaces and the session pool and serves the Pier protocol
 * to any number of connections, independent of the transport.
 */
export class PierHost implements RequestHandler {
	readonly imageStudio: ImageStudioService;
	readonly speech: SpeechService;
	readonly pierDir: string;
	readonly config: ConfigStore;
	readonly env: PiEnvironment;
	readonly pool: SessionPool;
	/** Progress updates of sessions (1.78). */
	private readonly progress: ProgressStore;
	readonly tasks: ScheduledTasks;
	readonly remote: RemoteAccess;
	readonly providers: ProviderManager;
	readonly newapi: NewApiManager;
	readonly account: AccountManager;
	readonly loopback = new LoopbackRelays();
	private readonly logins = new NativeLogins();
	private readonly quotas = new NativeQuotaCache((runtime, id, quota) =>
		this.broadcast({ type: "runtime.accountQuotaUpdated", runtime, id, quota }),
	);
	readonly browserControllers = new BrowserControllers();
	readonly tunnels = new HostTunnels();
	readonly browsers: LocalBrowsers;
	readonly remoteBrowsers: RemoteBrowsers;
	readonly portForwards: LocalPortForwards;
	readonly ports = new HostPortSampler();
	readonly processes = new HostProcessManager();
	readonly extensions: ExtensionManager;
	readonly packageCatalog: PackageCatalog;
	readonly settings: PiSettingsFiles;
	private readonly accounts: NativeAccounts;
	private readonly proxies: XraySources;
	readonly agentConfig: AgentConfigFiles;
	readonly plugins: PluginManagers;
	readonly skills: SkillManager;
	readonly mcp: McpManager;
	readonly agentInstaller: AgentInstaller;
	readonly piInstaller: PiInstaller;
	readonly peers: PeerManager;
	private readonly diagnostics = new DiagnosticLog();
	private readonly log: (message: string) => void;
	private readonly sessionTitles: boolean;
	private readonly connections = new Set<Connection>();
	private readonly localToken: string;
	private readonly handlers: Handlers;
	private readonly stats = new HostStatsSampler();
	private readonly usage: UsageStatsCollector;
	private readonly modelPrices: ModelPriceSync;
	private readonly shell: AppShell | undefined;
	private readonly updater: AppUpdater | undefined;
	private readonly terminals: HostTerminals;
	private readonly uploads: WorkspaceUploads;
	private readonly git = new GitService();
	private readonly offUpdaterStatus: (() => void) | undefined;
	private readonly offStreamIdleLog: () => void;
	/** Running `peer.sshAdd` operations by `<connectionId>:<operationId>`. */
	private readonly sshOperations = new Map<string, AbortController>();
	private readonly sshAddOptions: PierHostOptions["sshAdd"];
	private readonly abortWaitMs: number;
	private shuttingDown = false;

	private constructor(options: PierHostOptions, env: PiEnvironment) {
		if (!options.localToken || options.localToken.length < 16) {
			throw new Error("PierHost requires a local token of at least 16 characters");
		}
		this.pierDir = options.pierDir ?? defaultPierDir();
		mkdirSync(this.pierDir, { recursive: true, mode: 0o700 });
		this.config = new ConfigStore(configPath(this.pierDir));
		this.proxies = new XraySources(this.pierDir, this.config, () => this.pool.all());
		this.imageStudio = new ImageStudioService(join(this.pierDir, "image-studio.json"));
		this.speech = new SpeechService(join(this.pierDir, "speech.json"));
		this.env = env;
		this.localToken = options.localToken;
		const log = (message: string) => {
			this.recordLog(message);
			options.log?.(message);
		};
		this.log = log;
		this.abortWaitMs = options.abortWaitMs ?? ABORT_WAIT_MS;
		this.offStreamIdleLog = setStreamIdleTimeoutLog(log);
		this.sessionTitles = options.sessionTitles !== false;
		this.progress = new ProgressStore(progressDir(this.pierDir), log);
		const agents = options.agents ?? {};
		const accountLines =
			options.accountLines ??
			(options.accountSite ? [{ id: "custom", name: "自定义站点", url: options.accountSite }] : YUNLIAN_LINES);
		const managedDirectory = join(this.pierDir, "agents");
		const installationHome = options.agentInstaller?.homeDirectory;
		const onQuota: CodexRuntimeOptions["onQuota"] = (id, windows) => {
			if (windows) this.quotas.update("codex", id, windows);
			else this.quotas.invalidate("codex", id);
		};
		const codexProxy = () => this.proxies.resolve(this.config.accountProxy("codex"));
		const codexEnv = agents.codex ? agents.codex.env : undefined;
		const nativeRuntimes = {
			"claude-code":
				agents.claudeCode === false
					? undefined
					: new ClaudeCodeRuntime({
							log,
							managedDirectory,
							installationHome,
							accountProxy: () => this.proxies.resolve(this.config.accountProxy("claude-code")),
							...agents.claudeCode,
						}),
			codex:
				agents.codex === false
					? undefined
					: new CodexRuntime({
							log,
							managedDirectory,
							installationHome,
							accountLines,
							accountProxy: codexProxy,
							...agents.codex,
							...(options.agentConfigDirs?.codex
								? { env: { ...(codexEnv ?? process.env), CODEX_HOME: options.agentConfigDirs.codex } }
								: {}),
							onQuota,
						}),
		};
		const opencode =
			agents.opencode === false ? undefined : new OpenCodeRuntime({ installationHome, ...agents.opencode });
		this.accounts = new NativeAccounts(this.config, this.proxies, (id, directory, accountProxy) => {
			if (id === "codex") {
				const options = agents.codex || {};
				return new CodexRuntime({
					log,
					managedDirectory,
					installationHome,
					accountLines,
					...options,
					onQuota,
					accountProxy,
					officialAccount: true,
					env: profileEnv(id, directory, options.env),
				});
			}
			return new ClaudeCodeRuntime({
				log,
				managedDirectory,
				installationHome,
				...(agents.claudeCode || {}),
				accountProxy,
				officialAccount: true,
				configDir: directory,
			});
		});
		this.pool = new SessionPool({
			accounts: this.accounts,
			runtimes: [
				new PiRuntime(env),
				...Object.values(nativeRuntimes).filter((r) => r !== undefined),
				...(opencode ? [opencode] : []),
				...(agents.hermes === false
					? []
					: [new HermesRuntime({ log, clientVersion: PIER_HOST_VERSION, ...agents.hermes })]),
			],
			log,
			config: this.config,
			locksDir: locksDir(this.pierDir),
			trashDir: sessionTrashDir(this.pierDir),
			archive: new SessionArchiveStore(archivedSessionsPath(this.pierDir), log),
			contextLimits: new ContextLimitStore(contextLimitsPath(this.pierDir), log),
			contextWindows: new ContextLimitStore(join(this.pierDir, "context-windows.json"), log),
			progress: this.progress,
			...(options.uiTimeoutMs === undefined ? {} : { uiTimeoutMs: options.uiTimeoutMs }),
			...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
			...(options.eventLogCapacity === undefined ? {} : { eventLogCapacity: options.eventLogCapacity }),
			...(options.sweepIntervalMs === undefined ? {} : { sweepIntervalMs: options.sweepIntervalMs }),
			onSessionListChanged: (session) =>
				this.broadcast({ type: "session.listChanged", workspaceId: session.workspaceId }),
			onSessionActivity: (session) => {
				this.tasks?.activity(session);
				const summary = session.summary();
				this.broadcast({
					type: "session.activity",
					workspaceId: summary.workspaceId,
					sessionId: summary.id,
					state: summary.state,
					pendingUi: summary.pendingUi ?? 0,
				});
			},
			onSessionClosed: (session) => {
				this.tasks?.sessionClosed(session);
				this.proxies.sessionClosed(session);
				for (const connection of this.connections) connection.subscriptions.delete(session);
				this.broadcast({ type: "session.listChanged", workspaceId: session.workspaceId });
			},
		});
		this.modelPrices = new ModelPriceSync({ file: join(this.pierDir, "model-prices.json"), log });
		this.usage = new UsageStatsCollector({
			workspaces: () => this.config.listWorkspaces(),
			storedSessions: (workspace) => this.pool.storedSessions(workspace),
			isArchived: (sessionId) => this.pool.isArchived(sessionId),
			// Pier's price file (synced, else bundled), then the installed pi's catalog.
			prices: () => {
				this.modelPrices.refreshIfStale();
				return new ModelPrices([...this.modelPrices.indexes(), this.providers.catalogPriceIndex()]);
			},
			log,
		});
		this.tasks = new ScheduledTasks({
			file: join(this.pierDir, "scheduled-tasks.json"),
			pool: this.pool,
			workspace: (id) => this.requireWorkspace(id),
			log,
			onChanged: () => this.broadcast({ type: "task.changed" }),
			onSessionCreated: (workspaceId) => this.broadcast({ type: "session.listChanged", workspaceId }),
		});
		this.extensions = new ExtensionManager({
			agentDir: env.agentDir,
			sdk: () => env.ready(),
			trashDir: extensionTrashDir(this.pierDir),
			onProgress: (progress) => this.broadcast({ type: "extension.progress", ...progress }),
			log,
		});
		this.agentInstaller = new AgentInstaller(managedDirectory, {
			log,
			...options.agentInstaller,
			autoUpdateTarget: (runtime) => {
				const settings = this.config.agentUpdate(runtime);
				const agent = runtime === "codex" ? agents.codex : runtime === "opencode" ? agents.opencode : agents.claudeCode;
				if (!settings.enabled || agent === false || agent?.executable || process.env[agentPathOverride(runtime)])
					return;
				const executable = (runtime === "opencode" ? opencode : nativeRuntimes[runtime])?.executable();
				return executable ? { executable, source: settings.source } : undefined;
			},
			currentOpenCode: () => opencode?.executable(),
			onInstalled: (runtime) => {
				this.pool.runtime(runtime).installationChanged?.();
				this.accounts.changed(runtime, true);
				if (nativeRuntime(runtime)) this.quotas.invalidate(runtime);
				this.broadcast({ type: "runtime.changed", runtime });
			},
		});
		this.piInstaller = new PiInstaller({
			...(installationHome ? { home: installationHome } : {}),
			configurePath: (bin) =>
				(options.agentInstaller?.configurePath ?? configureInstallationPath)(bin, {
					home: installationHome ?? homedir(),
				}),
			...(options.refreshPath ? { refreshPath: options.refreshPath } : {}),
			...options.piInstaller,
			locate: () => env.loader.locate(),
			log,
			autoUpdateSource: () => {
				const settings = this.config.agentUpdate("pi");
				return settings.enabled && !process.env[PI_PATH_OVERRIDE] ? settings.source : undefined;
			},
			// A pi installed while the Host runs is loaded now; an updated one after a restart.
			onInstalled: async () => {
				await env.ready().catch(() => undefined);
				this.broadcast({ type: "runtime.changed", runtime: "pi" });
			},
		});
		env.onLoaded(() => {
			log(`pi ${env.version} loaded`);
			void this.providers
				.fillCapabilities()
				.catch(() => 0)
				.finally(() => {
					this.broadcast({ type: "runtime.changed", runtime: "pi" });
					this.broadcast({ type: "provider.changed" });
				});
		});
		// Clients that connected meanwhile saw `piLoading`: tell them it failed too (`host.info`).
		env.onDeferredLoadEnded((loaded) => {
			if (!loaded && !this.shuttingDown) this.broadcast({ type: "runtime.changed", runtime: "pi" });
		});
		this.packageCatalog = new PackageCatalog({ userAgent: pierUserAgent(), log, ...options.packageCatalog });
		this.settings = new PiSettingsFiles(env.agentDir);
		this.agentConfig = new AgentConfigFiles({
			"claude-code": () =>
				options.agentConfigDirs?.["claude-code"] ??
				claudeConfigDir(agents.claudeCode ? agents.claudeCode.configDir : undefined),
			codex: () => options.agentConfigDirs?.codex ?? codexHome(agents.codex ? agents.codex.env : undefined),
			opencode: () =>
				options.agentConfigDirs?.opencode ??
				opencodeConfigDir({ ...process.env, ...(agents.opencode ? agents.opencode.env : undefined) }),
		});
		this.plugins = {
			"claude-code": new ClaudePlugins(this.agentConfig, () => nativeRuntimes["claude-code"]?.executable()),
			codex: new CodexPlugins(this.agentConfig, nativeRuntimes.codex, codexProxy, codexEnv),
		};
		this.skills = new SkillManager({
			home: options.resourceHome ?? homedir(),
			agentDir: env.agentDir,
			trashDir: join(this.pierDir, "trash", "skills"),
			extensions: this.extensions,
			configs: this.agentConfig,
			plugins: this.plugins,
		});
		this.mcp = new McpManager({
			home: options.resourceHome,
			agentDir: env.agentDir,
			pierDir: this.pierDir,
			configs: this.agentConfig,
			plugins: this.plugins,
		});
		env.setMcpConfig((cwd) => this.mcp.piConfig(cwd));
		this.providers = new ProviderManager(env, {
			onChanged: () => {
				// Open sessions keep the model object they resolved; pick up edited capabilities.
				for (const session of this.pool.all()) session.refreshModel();
				this.broadcast({ type: "provider.changed" });
			},
			log,
		});
		this.newapi = new NewApiManager({ log, userAgent: pierUserAgent() });
		this.account = new AccountManager(this.newapi, {
			lines: accountLines,
			file: accountPath(this.pierDir),
			log,
		});
		this.remote = new RemoteAccess(
			this.pierDir,
			this.config,
			{
				hostId: () => this.config.hostId,
				hostName: () => this.config.hostName,
				connect: (transport, device) => this.connect(transport, "remote", device),
				broadcastLocal: (event) => this.broadcast(event),
				remoteConnections: () => [...this.connections].filter((c) => c.kind === "remote"),
				log,
			},
			options.remote,
		);
		this.peers = new PeerManager(
			peersPath(this.pierDir),
			{
				hostId: () => this.config.hostId,
				hostName: () => this.config.hostName,
				hostVersion: () => PIER_HOST_VERSION,
				identity: () => this.remote.identity,
				verifyLocalToken: (token) => this.verifyLocalToken(token),
				broadcastLocal: (event) => this.broadcast(event),
				log,
				p2pEnabled: () => this.remote.p2pEnabled,
			},
			options.peers,
		);
		this.shell = options.shell;
		this.updater = options.updater ?? options.shell;
		this.sshAddOptions = options.sshAdd;
		this.portForwards = new LocalPortForwards((peerId) => this.peers.openClient(peerId));
		this.browsers = new LocalBrowsers(
			this.pierDir,
			(peerId) => this.peers.openClient(peerId),
			this.browserControllers,
			options.browser,
		);
		this.remoteBrowsers = new RemoteBrowsers(
			this.pierDir,
			this.browserControllers,
			() => this.remote.browserIceServers(),
			options.remoteBrowser,
		);
		this.terminals = new HostTerminals(this.shell ?? options.terminals, { log });
		this.uploads = new WorkspaceUploads({ log });
		this.offUpdaterStatus = this.updater?.onUpdateStatus((status) => this.broadcast({ type: "update.status", status }));
		this.handlers = this.createHandlers();
	}

	/** Record entry-point diagnostics too, without redirecting stdout (the shell control channel). */
	recordLog(message: string): void {
		this.diagnostics.append(message);
	}

	static async create(options: PierHostOptions): Promise<PierHost> {
		const env =
			options.env instanceof PiEnvironment
				? options.env
				: options.deferPiLoad
					? PiEnvironment.unloaded({ loader: new PiLoader({ log: options.log }), ...options.env })
					: await PiEnvironment.create({ loader: new PiLoader({ log: options.log }), ...options.env });
		const host = new PierHost(options, env);
		// A pi loaded later fills them in when it loads (`env.onLoaded`).
		if (env.loaded) await host.providers.fillCapabilities().catch(() => 0);
		if (options.deferPiLoad) host.loadPiSoon();
		await host.proxies.restore();
		host.pool.startSweeper();
		await host.remote.apply();
		host.tasks.start();
		host.agentInstaller.startAutoUpdates();
		host.piInstaller.startAutoUpdates();
		if (options.agents?.codex !== false) void host.agentInstaller.repairInstallations();
		return host;
	}

	/**
	 * Load pi when a request needs it, or `PI_LOAD_DELAY_MS` from now (see `deferPiLoad`); no-op
	 * when it is loaded, loading or not installed. Also after the PATH changed: pi may be in it now.
	 */
	loadPiSoon(): void {
		if (!this.shuttingDown) this.env.deferLoad(PI_LOAD_DELAY_MS);
	}

	info(): HostInfo {
		return {
			hostId: this.config.hostId,
			hostName: this.config.hostName,
			version: PIER_HOST_VERSION,
			protocolVersion: PROTOCOL_VERSION,
			platform: platform(),
			piVersion: this.env.version ?? "",
			...(this.env.loading ? { piLoading: true } : {}),
			agentDir: this.env.agentDir,
			...(this.terminals.supported ? { terminals: true } : {}),
		};
	}

	/** The desktop or standalone updater status; unsupported on unmanaged builds. */
	updateStatus(): AppUpdateStatus {
		if (this.updater?.updateStatus) return this.updater.updateStatus;
		// Without any desktop app, say how this single-file Pier updates instead.
		const error = this.shell ? undefined : standaloneUpdateHint();
		return {
			state: "unsupported",
			currentVersion: PIER_HOST_VERSION,
			autoCheck: false,
			downloaded: 0,
			...(error ? { error } : {}),
		};
	}

	private async updateRequest(method: ShellMethod): Promise<AppUpdateStatus> {
		const updater = this.updater;
		if (!updater?.updateStatus || updater.updateStatus.state === "unsupported") {
			throw new PierProtocolError(
				"UNSUPPORTED",
				updater?.updateStatus?.error ?? "Pier on this computer has no supported updater",
			);
		}
		try {
			return await updater.request(method);
		} catch (error) {
			throw new PierProtocolError("INTERNAL", error instanceof Error ? error.message : String(error));
		}
	}

	/** Send a host-scoped event to local connections only. */
	private broadcastLocal(event: PierHostEvent): void {
		const frame: EventFrame = { type: "evt", event };
		for (const connection of this.connections) {
			if (connection.authenticated && connection.kind === "local") connection.send(frame);
		}
	}

	/** Whether `token` is this host's local token (the desktop UI and local tools). */
	verifyLocalToken(token: unknown): boolean {
		return typeof token === "string" && tokensEqual(token, this.localToken);
	}

	get connectionCount(): number {
		return this.connections.size;
	}

	/** Attach a new transport. Feed incoming text frames to `connection.receive()`. */
	connect(transport: Transport, kind: ConnectionKind, device?: RemoteDevice): Connection {
		const connection = new Connection(kind, transport, this, device);
		this.connections.add(connection);
		const timer = setTimeout(() => {
			if (!connection.authenticated) connection.close(4401, "host.hello timeout");
		}, HELLO_TIMEOUT_MS);
		timer.unref?.();
		return connection;
	}

	disconnected(connection: Connection): void {
		this.imageStudio.cancel(connection.connectionId);
		this.speech.cancel(connection.connectionId);
		this.portForwards.connectionClosed(connection);
		this.browsers.connectionClosed(connection);
		this.remoteBrowsers.connectionClosed(connection);
		this.browserControllers.connectionClosed(connection);
		this.tunnels.connectionClosed(connection);
		this.connections.delete(connection);
		this.remote.connectionClosed(connection);
		this.providers.connectionClosed(connection.connectionId);
		this.newapi.connectionClosed(connection.connectionId);
		this.logins.close(connection.connectionId);
		this.loopback.connectionClosed(connection.connectionId);
		this.terminals.connectionClosed(connection);
		this.uploads.connectionClosed(connection.connectionId);
		for (const [key, controller] of this.sshOperations) {
			if (key.startsWith(`${connection.connectionId}:`)) controller.abort();
		}
		for (const session of connection.subscriptions) session.unsubscribe(connection.connectionId);
		connection.subscriptions.clear();
	}

	/** Send a host-scoped event to every authenticated connection (local-only events only to local ones). */
	broadcast(event: PierHostEvent): void {
		const frame: EventFrame = { type: "evt", event };
		const localOnly = LOCAL_ONLY_EVENTS.has(event.type);
		for (const connection of this.connections) {
			if (!connection.authenticated) continue;
			if (localOnly && connection.kind !== "local") continue;
			connection.send(frame);
		}
	}

	async handle(connection: Connection, raw: string): Promise<{ response: ResponseFrame; after: Array<() => void> }> {
		const after: Array<() => void> = [];
		const frame = parseClientFrame(raw);
		if (!frame) return { response: badFrameResponse(raw), after };
		const fail = (error: unknown): { response: ResponseFrame; after: Array<() => void> } => ({
			response: { type: "res", id: frame.id, ok: false, error: toProtocolError(error).toJSON() },
			after: [],
		});

		try {
			if (!isMethodName(frame.method)) {
				throw new PierProtocolError("BAD_REQUEST", `Unknown method ${frame.method}`);
			}
			const method = frame.method;
			if (!connection.authenticated && method !== "host.hello") {
				throw new PierProtocolError("UNAUTHENTICATED", "Call host.hello first");
			}
			if (connection.kind !== "local" && LOCAL_ONLY_METHODS.has(method)) {
				throw new PierProtocolError("FORBIDDEN", `${method} is only available on this computer`);
			}
			if (this.shuttingDown) throw new PierProtocolError("CONFLICT", "Host is shutting down");
			const schema = MethodParamsSchemas[method];
			const parsed = schema.safeParse(frame.params);
			if (!parsed.success) {
				throw new PierProtocolError("BAD_REQUEST", `Invalid params for ${method}`, parsed.error.issues);
			}
			const download =
				method === "workspace.readBytes" ? (parsed.data as ParsedMethodParams<"workspace.readBytes">) : undefined;
			const previewDownload = download?.offset === 0 && (download.preview || download.expectedRealPath !== undefined);
			const hostDownload =
				method === "host.readBytes" && (parsed.data as ParsedMethodParams<"host.readBytes">).offset === 0;
			// The panel polls its browser's state every second: only what navigates or reads the page.
			const browserControl =
				method === "browser.remoteControl" &&
				AUDITED_BROWSER_CONTROLS.has((parsed.data as ParsedMethodParams<"browser.remoteControl">).command.op);
			if (connection.device && (AUDITED_METHODS.has(method) || previewDownload || hostDownload || browserControl)) {
				const params = (parsed.data ?? {}) as Record<string, unknown>;
				const detail = auditDetail(method, params);
				this.remote.record({
					event: method,
					deviceId: connection.device.id,
					deviceName: connection.device.name,
					...(typeof params.sessionId === "string" ? { sessionId: params.sessionId } : {}),
					...(detail ? { detail } : {}),
				});
			}
			// pi installed while the Host runs is loaded on first use; without pi these methods fail with
			// a message that says how to install it.
			if (PI_METHODS.has(method)) await this.env.ready();
			const handler = this.handlers[method] as (ctx: HandlerContext, params: unknown) => unknown;
			const result = await handler({ connection, after: (fn) => after.push(fn) }, parsed.data);
			return { response: { type: "res", id: frame.id, ok: true, result: result ?? {} }, after };
		} catch (error) {
			const response = fail(error);
			if (frame.method === "host.hello" && !connection.authenticated) {
				response.after.push(() => connection.close(4401, "Authentication failed"));
			}
			return response;
		}
	}

	/** pi's installation status: the job, the loaded pi, and a newer pi on disk waiting for a restart. */
	private async piInstallation(): Promise<AgentInstallationResult> {
		const agent = await this.pool.runtime("pi").info();
		const location = this.env.state().location;
		const installed = location.state === "found" ? location.installation.version : undefined;
		return {
			installation: this.piInstaller.status(),
			agent,
			autoUpdate: this.config.agentUpdate("pi").enabled,
			...(this.env.version && installed && installed !== this.env.version ? { installedVersion: installed } : {}),
		};
	}

	private requireWorkspace(workspaceId: string): WorkspaceInfo {
		const workspace = this.config.getWorkspace(workspaceId);
		if (!workspace) throw new PierProtocolError("NOT_FOUND", `Workspace ${workspaceId} not found`);
		return workspace;
	}

	/**
	 * `session.handoff` (1.81): a new session of `runtime` that continues `sessionId`. With
	 * `mode: "native"` (1.87, the default for runtimes with `nativeHandoff`) the new session holds the
	 * source's conversation in its own format and its first message carries a short note; when the
	 * conversation cannot be converted, or with `mode: "record"`, its first message carries a record of
	 * the source session and of the workspace instead.
	 */
	private async handoffSession(
		params: ParsedMethodParams<"session.handoff">,
	): Promise<{ session: ManagedSession; handoff: HandoffInfo }> {
		const workspace = this.requireWorkspace(params.workspaceId);
		const source = await this.pool.open(workspace, { sessionId: params.sessionId });
		if (source.busy) {
			throw new PierProtocolError(
				"CONFLICT",
				"The session is still running or waiting for an answer; let it finish or stop it before handing it off",
			);
		}
		if (params.accountId && (params.runtime !== source.runtimeId || !nativeRuntime(source.runtimeId))) {
			throw new PierProtocolError("BAD_REQUEST", "账号切换仅支持同一个 Codex 或 Claude Code 对话。");
		}
		const target = params.accountId
			? this.pool.accountRuntime(params.runtime, params.accountId)
			: this.pool.runtime(params.runtime);
		const verify = () => {
			if (params.sourceSeq !== undefined && (source.busy || source.currentSeq !== params.sourceSeq))
				throw new PierProtocolError("CONFLICT", "原会话已更新，请等待本轮结束后再切换账号。");
			if (params.expectedApi) {
				if (params.accountId !== "host") throw new PierProtocolError("BAD_REQUEST", "请选择主机 API。");
				requireAccountApi(this.agentConfig, target.id, workspace.path, params.accountId, params.expectedApi);
			}
		};
		verify();
		const snapshot = source.snapshot();
		const title = (snapshot.session.name?.trim() || snapshot.session.firstMessage.trim()).slice(0, 200) || undefined;
		const [git, commits] = await Promise.all([
			this.git.status(workspace.path).catch(() => undefined),
			this.git
				.log(workspace.path, 5)
				.then((result) => result.commits)
				.catch(() => undefined),
		]);
		const agent = runtimeName(source.runtimeId);
		const from: HandoffSource = { sessionId: source.id, runtime: source.runtimeId, ...(title ? { title } : {}) };
		const name = params.name ?? `接续：${(title ?? "未命名会话").replace(/^(?:接续：)+/, "")}`.slice(0, 200);
		let fallbackReason: string | undefined;
		const nativeSupported = !!target.capabilities.nativeHandoff && !!target.importConversation;
		if (params.mode === "native" && !nativeSupported) {
			fallbackReason = `${target.name} cannot take a conversation in its own format`;
		}
		if (params.mode !== "record" && nativeSupported) {
			const info = await target.info();
			if (!info.available) {
				throw new PierProtocolError("CONFLICT", info.reason ?? `${target.name} is not available on this computer`);
			}
			const conversation = buildConversation({
				messages: snapshot.messages,
				source: { runtime: source.runtimeId, agent, sessionId: source.id, ...(title ? { title } : {}) },
				cwd: workspace.path,
			});
			if (conversation.turns.length) {
				try {
					fitConversation(conversation, {
						budget: await this.handoffBudget(target, workspace.path),
						record: (messages) => {
							const record = buildHandoffRecord({
								agent,
								sessionId: source.id,
								...(title ? { title } : {}),
								messages,
								workspacePath: workspace.path,
								scope: "earlier",
								maxChars: EARLIER_RECORD_CHARS,
							});
							return { body: record.body, omittedTurns: record.omittedTurns };
						},
					});
					closeTurns(conversation);
					verify();
					const session = await this.pool.importConversation(
						workspace,
						target.id,
						conversation,
						name,
						params.accountId,
					);
					const native: HandoffSource = { ...from, mode: "native" };
					session.setPendingHandoff(native, {
						runtime: source.runtimeId,
						sessionId: source.id,
						...(title ? { title } : {}),
						mode: "native",
						body: buildNativeHandoffNote({
							agent,
							sessionId: source.id,
							...(title ? { title } : {}),
							workspacePath: workspace.path,
							...(git ? { git } : {}),
							...(commits?.length ? { commits } : {}),
							summarizedTurns: conversation.summarizedTurns,
						}),
					});
					return {
						session,
						handoff: {
							source: native,
							mode: "native",
							turns: conversation.totalTurns,
							nativeTurns: conversation.turns.length,
							shortenedTurns: conversation.summarizedTurns,
							omittedTurns: conversation.omittedTurns,
							characters: conversationCharacters(conversation),
						},
					};
				} catch (error) {
					fallbackReason = errorMessage(error);
					this.log(`handing ${source.id} to ${target.id} in its own format failed: ${fallbackReason}`);
				}
			}
		}
		const record = buildHandoffRecord({
			agent,
			sessionId: source.id,
			...(title ? { title } : {}),
			messages: snapshot.messages,
			...(snapshot.errorMessage ? { errorMessage: snapshot.errorMessage } : {}),
			workspacePath: workspace.path,
			...(git ? { git } : {}),
			...(commits?.length ? { commits } : {}),
		});
		verify();
		const session = await this.pool.create(workspace, name, params.runtime, params.accountId);
		session.setPendingHandoff(from, {
			runtime: source.runtimeId,
			sessionId: source.id,
			...(title ? { title } : {}),
			body: record.body,
		});
		return {
			session,
			handoff: {
				source: from,
				mode: "record",
				turns: record.turns,
				shortenedTurns: record.shortenedTurns,
				omittedTurns: record.omittedTurns,
				characters: record.body.length,
				...(fallbackReason ? { fallbackReason } : {}),
			},
		};
	}

	/**
	 * Tokens a converted conversation may take in `runtime`'s context (1.87): half the window of the
	 * model its new sessions start with, so that the work that follows has room.
	 */
	private async handoffBudget(runtime: AgentRuntime, cwd: string): Promise<number> {
		const defaults = await runtime.newSessionDefaults(cwd).catch(() => undefined);
		const window = defaults?.model?.contextWindow ?? DEFAULT_HANDOFF_WINDOW;
		return Math.max(MIN_HANDOFF_BUDGET, Math.min(MAX_HANDOFF_BUDGET, Math.floor(window / 2)));
	}

	/**
	 * Stop a session's run and wait for it, but no longer than `abortWaitMs`: an agent that does not
	 * stop by then (a step its runtime cannot interrupt) keeps stopping in the background, and the
	 * request fails with `TIMEOUT` instead of leaving the client waiting without an answer.
	 */
	private async abortSession(session: ManagedSession): Promise<void> {
		const stopping = session.abort();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<"late">((resolve) => {
			timer = setTimeout(() => resolve("late"), this.abortWaitMs);
		});
		try {
			if ((await Promise.race([stopping, late])) !== "late") return;
		} finally {
			clearTimeout(timer);
		}
		const seconds = Math.round(this.abortWaitMs / 100) / 10;
		this.log(`session ${session.id} (${session.runtimeId}): still ${session.state} ${seconds} s after a stop request`);
		const id = session.id;
		stopping.then(
			() => this.log(`session ${id} (${session.runtimeId}): stopped late, now ${session.state}`),
			(error: unknown) => this.log(`session ${id} (${session.runtimeId}): stopping failed: ${errorMessage(error)}`),
		);
		throw new PierProtocolError(
			"TIMEOUT",
			`已请求停止，但 Agent 在 ${seconds} 秒内没有停下。它停下后会话会自动更新；一直停不下时，可以重启会话所在电脑上的 Pier Host。`,
		);
	}

	/**
	 * Names a session after a first prompt too long to read as its title, in the background. A name
	 * given in the meantime wins; when no title comes back the prompt stays the title.
	 */
	private titleSession(session: ManagedSession, text: string): void {
		// Titles use pi's default model.
		if (!this.env.loaded) return;
		summarizeTitle(this.env, session.summary().cwd, text)
			.then(async (title) => {
				if (!title || this.shuttingDown || this.pool.get(session.id) !== session || session.summary().name) return;
				const summary = await session.rename(title);
				this.broadcast({ type: "session.listChanged", workspaceId: summary.workspaceId });
			})
			.catch((error: unknown) => this.log(`session title: ${errorMessage(error)}`));
	}

	private extensionTarget(workspaceId: string | undefined): ExtensionTarget | undefined {
		if (!workspaceId) return undefined;
		const workspace = this.requireWorkspace(workspaceId);
		return { id: workspace.id, path: workspace.path };
	}

	/**
	 * Apply an extension change to open sessions: idle ones reload right away (like `/reload`),
	 * busy ones are left for the user to reload. `workspaceId` limits it to one workspace
	 * (project settings changed).
	 */
	private async applyExtensionChange(workspaceId?: string): Promise<ExtensionReloadSummary> {
		const summary = await this.reloadSessions(workspaceId, "extension change");
		this.broadcast({ type: "extension.changed", ...(workspaceId ? { workspaceId } : {}) });
		return summary;
	}

	/** Reload idle open sessions (of one workspace, when given) so they pick up changed settings. */
	private async reloadSessions(workspaceId: string | undefined, reason: string): Promise<ExtensionReloadSummary> {
		const summary: ExtensionReloadSummary = { reloaded: 0, pending: 0, failed: 0 };
		for (const session of this.pool.all()) {
			if (workspaceId && session.workspaceId !== workspaceId) continue;
			// pi settings and extensions only apply to pi sessions.
			if (!session.capabilities.piExtensions || !session.capabilities.reload) continue;
			if (session.busy) {
				summary.pending++;
				continue;
			}
			try {
				await session.reload();
				summary.reloaded++;
			} catch (error) {
				summary.failed++;
				this.log(`reload after ${reason} failed for ${session.id}: ${error instanceof Error ? error.message : error}`);
			}
		}
		return summary;
	}

	/**
	 * Apply a settings file change: reload the affected idle sessions (unless `reload` is false)
	 * and tell every connection. Settings also hold packages and the default model, so the
	 * extension and provider views refresh too.
	 */
	private async applySettingsChange(
		scope: ExtensionScope,
		workspaceId: string | undefined,
		reload: boolean,
	): Promise<ExtensionReloadSummary> {
		const target = scope === "project" ? workspaceId : undefined;
		const summary = reload
			? await this.reloadSessions(target, "settings change")
			: { reloaded: 0, pending: 0, failed: 0 };
		this.broadcast({ type: "settings.changed", scope, ...(target ? { workspaceId: target } : {}) });
		this.broadcast({ type: "extension.changed", ...(target ? { workspaceId: target } : {}) });
		if (scope === "user") this.broadcast({ type: "provider.changed" });
		return summary;
	}

	private settingsWorkspace(scope: ExtensionScope, workspaceId: string | undefined): string | undefined {
		if (scope === "project" && !workspaceId)
			throw new PierProtocolError("BAD_REQUEST", "Project scope needs a workspaceId");
		return scope === "project" && workspaceId ? this.requireWorkspace(workspaceId).path : undefined;
	}

	/** The workspace directory an agent configuration file of `scope` lives in (none for `user`). */
	private agentConfigWorkspace(scope: AgentConfigScope, workspaceId: string | undefined): string | undefined {
		if (scope === "user") return undefined;
		if (!workspaceId) throw new PierProtocolError("BAD_REQUEST", `The ${scope} scope needs a workspaceId`);
		return this.requireWorkspace(workspaceId).path;
	}

	/**
	 * A Claude Code, Codex or OpenCode configuration file changed: the runtime forgets what it read
	 * from it (models), and every connection is told. Open sessions keep their settings until
	 * reopened (OpenCode's shared server reloads once no turn is running).
	 */
	private applyAgentConfigChange(
		runtime: AgentConfigRuntime,
		scope: AgentConfigScope,
		workspaceId: string | undefined,
	): void {
		this.pool.runtimes.find((r) => r.id === runtime)?.configChanged?.();
		if (scope !== "user") this.accounts.changed(runtime);
		if (scope === "user" && nativeRuntime(runtime)) this.quotas.invalidate(runtime, "host");
		this.broadcast({
			type: "agentConfig.changed",
			runtime,
			scope,
			...(scope !== "user" && workspaceId ? { workspaceId } : {}),
		});
	}

	private subscribeConnection(
		ctx: HandlerContext,
		session: ManagedSession,
		sinceSeq?: number,
		epoch?: string,
		known?: KnownMessages,
		tail?: number,
	) {
		const pending = session.subscribe(ctx.connection, sinceSeq, epoch, known, tail);
		ctx.connection.subscriptions.add(session);
		ctx.after(pending.start);
		return pending.result;
	}

	private async applyResourceChange(
		runtime: ResourceRuntime,
		workspaceId?: string,
		scope: AgentConfigScope = "user",
	): Promise<void> {
		if (runtime === "pi") await this.applyExtensionChange(workspaceId);
		else this.applyAgentConfigChange(runtime, scope, workspaceId);
		this.broadcast({ type: "resources.changed", runtime, ...(workspaceId ? { workspaceId } : {}) });
	}

	private createHandlers(): Handlers {
		return {
			"skills.list": (_ctx, p) => this.skills.list(p.runtime, this.extensionTarget(p.workspaceId)),
			"skills.read": (_ctx, p) => this.skills.read(p.runtime, p.path, this.extensionTarget(p.workspaceId)),
			"skills.save": async (_ctx, p) => {
				const result = await this.skills.save(
					p.runtime,
					p.scope,
					p.name,
					p.text,
					this.extensionTarget(p.workspaceId),
					p.path,
					p.expectedRevision,
				);
				await this.applyResourceChange(p.runtime, p.workspaceId);
				return result;
			},
			"skills.import": async (_ctx, p) => {
				const result = await this.skills.import(
					p.runtime,
					p.scope,
					p.sourcePath,
					p.name,
					this.extensionTarget(p.workspaceId),
				);
				await this.applyResourceChange(p.runtime, p.workspaceId);
				return result;
			},
			"skills.setEnabled": async (_ctx, p) => {
				const result = await this.skills.setEnabled(p.runtime, p.path, p.enabled, this.extensionTarget(p.workspaceId));
				await this.applyResourceChange(p.runtime, p.workspaceId);
				return result;
			},
			"skills.delete": async (_ctx, p) => {
				const result = await this.skills.delete(
					p.runtime,
					p.path,
					this.extensionTarget(p.workspaceId),
					p.expectedRevision,
				);
				await this.applyResourceChange(p.runtime, p.workspaceId);
				return result;
			},
			"mcp.list": (_ctx, p) => this.mcp.list(p.runtime, this.extensionTarget(p.workspaceId)),
			"mcp.save": async (_ctx, p) => {
				const result = this.mcp.save(
					p.runtime,
					p.scope,
					p.name,
					p.config,
					p.enabled,
					this.extensionTarget(p.workspaceId),
					p.expectedRevision,
					p.create,
				);
				await this.applyResourceChange(p.runtime, p.workspaceId);
				return result;
			},
			"mcp.setEnabled": async (_ctx, p) => {
				const result = this.mcp.setEnabled(
					p.runtime,
					p.scope,
					p.name,
					p.enabled,
					p.expectedRevision,
					this.extensionTarget(p.workspaceId),
				);
				await this.applyResourceChange(p.runtime, p.workspaceId);
				return result;
			},
			"mcp.delete": async (_ctx, p) => {
				const result = this.mcp.delete(
					p.runtime,
					p.scope,
					p.name,
					p.expectedRevision,
					this.extensionTarget(p.workspaceId),
				);
				await this.applyResourceChange(p.runtime, p.workspaceId);
				return result;
			},
			"mcp.test": (_ctx, p) =>
				testMcp(
					this.mcp.connectionServer(p.runtime, p.scope, p.name, this.extensionTarget(p.workspaceId)),
					p.workspaceId ? this.requireWorkspace(p.workspaceId).path : undefined,
				),
			"plugins.list": async (_ctx, p) => {
				if (p.runtime !== "claude-code" && p.runtime !== "codex") return { items: [], errors: [] };
				const { plugins, errors } = await this.plugins[p.runtime].list(this.extensionTarget(p.workspaceId));
				return {
					items: plugins.map(({ skills: _skills, mcpServers: _servers, managed: _managed, ...info }) => info),
					errors,
				};
			},
			"plugins.install": async (_ctx, p) => {
				await this.plugins.codex.install(p.id);
				await this.applyResourceChange(p.runtime);
				return { installed: true };
			},
			"plugins.setEnabled": async (_ctx, p) => {
				if (p.runtime !== "claude-code" && p.runtime !== "codex")
					throw new PierProtocolError("BAD_REQUEST", "此 Agent 不支持插件管理");
				const result = await this.plugins[p.runtime].setEnabled(p.id, p.enabled, this.extensionTarget(p.workspaceId));
				await this.applyResourceChange(
					p.runtime,
					p.workspaceId,
					p.runtime === "codex" && p.workspaceId ? "project" : "user",
				);
				return result;
			},
			"plugins.uninstall": async (_ctx, p) => {
				if (p.runtime !== "claude-code" && p.runtime !== "codex")
					throw new PierProtocolError("BAD_REQUEST", "此 Agent 不支持插件管理");
				await this.plugins[p.runtime].uninstall(p.id, p.keepData, this.extensionTarget(p.workspaceId));
				await this.applyResourceChange(p.runtime, p.workspaceId);
				return { uninstalled: true };
			},
			"host.ports": () => this.ports.sample(),
			"host.processes": () => this.processes.sample(),
			"host.killProcess": (_ctx, params) => this.processes.kill(params.pid, params.startToken, params.force),
			"portForward.open": (ctx, params) => this.portForwards.open(ctx.connection, params),
			"portForward.list": (ctx) => ({ forwards: this.portForwards.list(ctx.connection) }),
			"portForward.close": (ctx, params) => ({ closed: this.portForwards.close(ctx.connection, params.id) }),
			"tunnel.open": (ctx, params) => this.tunnels.open(ctx.connection, params.host, params.port),
			"tunnel.read": (ctx, params) => this.tunnels.read(ctx.connection, params.tunnelId),
			"tunnel.write": (ctx, params) => this.tunnels.write(ctx.connection, params.tunnelId, params.data, params.end),
			"tunnel.close": (ctx, params) => ({ closed: this.tunnels.close(ctx.connection, params.tunnelId) }),
			"browser.open": (ctx, params) => {
				if (!params.peerId) this.requireWorkspace(params.workspaceId);
				return this.browsers.open(ctx.connection, params);
			},
			"browser.remoteOpen": (ctx, params) => {
				this.requireWorkspace(params.workspaceId);
				return this.remoteBrowsers.open(ctx.connection, params);
			},
			"browser.remoteClose": async (ctx, params) => ({
				closed: await this.remoteBrowsers.close(ctx.connection, params.browserId),
			}),
			"browser.remoteTransport": (ctx, params) =>
				this.remoteBrowsers.setTransport(ctx.connection, params.browserId, params.transport),
			"browser.setTransport": (ctx, params) =>
				this.browsers.setTransport(ctx.connection, params.browserId, params.transport),
			"browser.control": (ctx, params) => this.browsers.control(ctx.connection, params.browserId, params.command),
			"browser.remoteControl": (ctx, params) =>
				this.remoteBrowsers.control(ctx.connection, params.browserId, params.command),
			"browser.list": (ctx) => ({
				browsers: this.browsers.list(ctx.connection),
				preparations: this.browsers.preparations(ctx.connection),
			}),
			"browser.close": async (ctx, params) => ({ closed: await this.browsers.close(ctx.connection, params.browserId) }),
			"browser.attach": (ctx, params) => {
				this.requireWorkspace(params.workspaceId);
				this.browserControllers.attach(ctx.connection, params.workspaceId, params.browserId);
				return { attached: true };
			},
			"browser.detach": (ctx, params) => ({
				detached: this.browserControllers.detach(params.browserId, ctx.connection),
			}),
			"browser.action": (_ctx, params) => {
				this.requireWorkspace(params.workspaceId);
				return this.browserControllers.action(params.workspaceId, params.command, params.browserId);
			},
			"browser.result": (ctx, params) => ({
				accepted: this.browserControllers.respond(ctx.connection, params.requestId, params.result, params.error),
			}),
			"task.list": () => ({ tasks: this.tasks.list() }),
			"task.create": (_ctx, params) => ({ task: this.tasks.create(params) }),
			"task.update": (_ctx, params) => ({ task: this.tasks.update(params.taskId, params.task) }),
			"task.setStatus": (_ctx, params) => ({ task: this.tasks.setStatus(params.taskId, params.status) }),
			"task.delete": (_ctx, params) => ({ deleted: this.tasks.delete(params.taskId) }),
			"task.run": (_ctx, params) => ({ run: this.tasks.run(params.taskId) }),
			"task.stop": async (_ctx, params) => ({ stopped: await this.tasks.stop(params.taskId) }),
			"task.runs": (_ctx, params) => ({ runs: this.tasks.runs(params?.taskId) }),
			"task.readRun": (_ctx, params) => ({ run: this.tasks.readRun(params.runId) }),
			"host.hello": (ctx, params) => {
				if (!isProtocolCompatible(params.protocolVersion)) {
					throw new PierProtocolError(
						"PROTOCOL_MISMATCH",
						`Host speaks protocol ${PROTOCOL_VERSION}; client speaks ${params.protocolVersion}. Please upgrade.`,
						{ hostVersion: PROTOCOL_VERSION },
					);
				}
				const device = ctx.connection.device;
				if (ctx.connection.kind === "local") {
					if (!this.verifyLocalToken(params.token)) {
						throw new PierProtocolError("UNAUTHENTICATED", "Invalid local token");
					}
				} else if (!device || !this.remote.isRegistered(device.id)) {
					// The secure channel authenticated the device; it may have been revoked since.
					throw new PierProtocolError("UNAUTHENTICATED", "This device is no longer paired");
				}
				ctx.connection.authenticated = true;
				ctx.connection.client = params.client;
				ctx.connection.setCoalesceWindow(params.coalesceMs ?? 0);
				ctx.connection.imageRefs = params.imageRefs === true;
				return {
					protocolVersion: PROTOCOL_VERSION,
					host: this.info(),
					connectionId: ctx.connection.connectionId,
					...(device ? { device: { id: device.id, name: device.name } } : {}),
				};
			},
			"host.info": () => this.info(),
			"host.logs": () => ({ lines: this.diagnostics.read() }),
			"host.listDirectories": (_ctx, params) => listHostDirectories(params?.path),
			"host.listDrives": () => listHostDrives(),
			"host.files": async (_ctx, params) => {
				const target = hostFileTarget(params.directory);
				const { directory } = target;
				const parent = dirname(directory);
				const listing = await listWorkspaceDirectory(target.root, target.path);
				return {
					...listing,
					path: "",
					entries: listing.entries.map((entry) => ({ ...entry, path: target.local(entry.path) })),
					directory,
					separator: sep,
					...(directory !== parent ? { parent } : {}),
				};
			},
			"host.readBytes": async (_ctx, params) => {
				const target = hostFileTarget(params.directory, params.path);
				const result = await readWorkspaceBytes(target.root, target.path, params.offset, params.length);
				return { ...result, path: target.local(result.path) };
			},
			"host.uploadStart": (ctx, params) =>
				this.uploads.start(
					ctx.connection.connectionId,
					absoluteHostDirectory(params.directory),
					params.path,
					params.size,
					params.overwrite,
					uploadResume(ctx.connection, params.resume),
				),
			"host.readFile": async (_ctx, params) => {
				const target = hostFileTarget(params.directory, params.path);
				const result = await readWorkspaceFile(target.root, target.path);
				return { ...result, path: target.local(result.path) };
			},
			"host.writeFile": async (_ctx, params) => {
				const target = hostFileTarget(params.directory, params.path);
				const result = await writeWorkspaceFile(target.root, target.path, params.text, params.expectedModifiedAt);
				return { ...result, path: target.local(result.path) };
			},
			"host.createFile": async (_ctx, params) => {
				const target = hostFileTarget(params.directory, params.path);
				const result = await createWorkspaceFile(target.root, target.path);
				return { ...result, path: target.local(result.path) };
			},
			"host.createDirectory": async (_ctx, params) => {
				const target = hostFileTarget(params.directory, params.path);
				const result = await createWorkspaceDirectory(target.root, target.path);
				return { path: target.local(result.path) };
			},
			"host.deletePath": async (_ctx, params) => {
				const target = hostFileTarget(params.directory, params.path);
				const result = await deleteWorkspacePath(target.root, target.path);
				return { ...result, path: target.local(result.path) };
			},
			"host.transferPath": async (_ctx, params) => {
				const source = hostFileTarget(params.directory, params.path);
				const destination = hostFileTarget(params.destinationDirectory, params.destinationPath);
				const result = await transferWorkspacePath(
					source.root,
					source.path,
					destination.root,
					destination.path,
					params.mode,
					params.overwrite,
				);
				return { ...result, sourcePath: source.local(result.sourcePath), path: destination.local(result.path) };
			},
			"host.stats": () => this.stats.sample(),
			"usage.stats": (_ctx, params) =>
				this.usage.stats({
					...(params?.since ? { since: params.since } : {}),
					...(params?.timeZone ? { timeZone: params.timeZone } : {}),
				}),
			"host.packageManagers": async () => ({ managers: await detectPackageManagers() }),

			"update.status": () => this.updateStatus(),
			"update.check": () => this.updateRequest("update.check"),
			"update.setMirror": async (_ctx, { prefix }) => {
				const updater = this.updater;
				if (
					!updater?.setMirror ||
					updater.updateStatus?.mirrorPrefix === undefined ||
					updater.updateStatus.state === "unsupported"
				) {
					throw new PierProtocolError("UNSUPPORTED", "这台电脑上的 Pier 不支持远程修改更新线路");
				}
				try {
					prefix = normalizeUpdateMirror(prefix);
				} catch (error) {
					throw new PierProtocolError("BAD_REQUEST", (error as Error).message);
				}
				return updater.setMirror(prefix);
			},
			"update.install": async (ctx) => {
				const status = await this.updateRequest("update.install");
				const device = ctx.connection.device;
				if (device && (status.state === "downloading" || status.state === "installing")) {
					// Tell whoever sits at this computer why Pier is about to restart.
					this.broadcastLocal({
						type: "host.notice",
						level: "info",
						message: `${device.name} 正在远程更新 Pier${status.version ? ` 到 v${status.version}` : ""}，完成后 Pier 会自动重启`,
					});
				}
				return status;
			},

			"workspace.list": () => ({ workspaces: this.config.listWorkspaces() }),
			"workspace.add": (_ctx, params) => {
				if (!isAbsolute(params.path)) throw new PierProtocolError("BAD_REQUEST", "Workspace path must be absolute");
				const path = resolve(params.path);
				if (!existsSync(path) || !statSync(path).isDirectory()) {
					throw new PierProtocolError("BAD_REQUEST", `Not a directory: ${path}`);
				}
				const real = realPathSync(path);
				const workspace = this.config.addWorkspace({
					path: real,
					name: params.name ?? (basename(real) || real),
					...(params.policy ? { policy: params.policy } : {}),
				});
				this.broadcast({ type: "workspace.changed" });
				return { workspace };
			},
			"workspace.remove": async (_ctx, params) => {
				this.tasks.removeWorkspace(params.workspaceId);
				for (const session of this.pool.all()) {
					if (session.workspaceId === params.workspaceId) await this.pool.close(session.id, true);
				}
				const removed = this.config.removeWorkspace(params.workspaceId);
				if (removed) this.broadcast({ type: "workspace.changed" });
				return { removed };
			},
			"workspace.setPolicy": (_ctx, params) => {
				const workspace = this.config.setWorkspacePolicy(params.workspaceId, params.policy);
				if (!workspace) throw new PierProtocolError("NOT_FOUND", `Workspace ${params.workspaceId} not found`);
				this.broadcast({ type: "workspace.changed" });
				return { workspace };
			},

			"workspace.files": (_ctx, params) =>
				listWorkspaceDirectory(this.requireWorkspace(params.workspaceId).path, params.path),
			"workspace.readFile": (_ctx, params) =>
				readWorkspaceFile(this.requireWorkspace(params.workspaceId).path, params.path),
			"workspace.previewFile": (_ctx, params) =>
				previewWorkspaceFile(this.requireWorkspace(params.workspaceId).path, params.path),
			"workspace.authorizeFilePreview": (_ctx, params) =>
				previewWorkspaceFile(this.requireWorkspace(params.workspaceId).path, params.path, params.expectedRealPath),
			"workspace.writeFile": (_ctx, params) =>
				writeWorkspaceFile(
					this.requireWorkspace(params.workspaceId).path,
					params.path,
					params.text,
					params.expectedModifiedAt,
				),
			"workspace.createFile": (_ctx, params) =>
				createWorkspaceFile(this.requireWorkspace(params.workspaceId).path, params.path),
			"workspace.createDirectory": (_ctx, params) =>
				createWorkspaceDirectory(this.requireWorkspace(params.workspaceId).path, params.path),
			"workspace.deletePath": (_ctx, params) =>
				deleteWorkspacePath(
					this.requireWorkspace(params.workspaceId).path,
					params.path,
					params.expectedModifiedAt,
					params.expectedSize,
				),
			"workspace.transferPath": (_ctx, params) =>
				transferWorkspacePath(
					this.requireWorkspace(params.workspaceId).path,
					params.path,
					this.requireWorkspace(params.destinationWorkspaceId).path,
					params.destinationPath,
					params.mode,
					params.overwrite,
				),
			"workspace.readBytes": (_ctx, params) => {
				const root = this.requireWorkspace(params.workspaceId).path;
				return params.preview || params.expectedRealPath
					? readPreviewBytes(root, params.path, params.offset, params.length, params.expectedRealPath)
					: readWorkspaceBytes(root, params.path, params.offset, params.length);
			},
			"workspace.uploadStart": (ctx, params) =>
				this.uploads.start(
					ctx.connection.connectionId,
					this.requireWorkspace(params.workspaceId).path,
					params.path,
					params.size,
					params.overwrite ?? false,
					uploadResume(ctx.connection, params.resume),
				),
			"workspace.uploadChunk": (ctx, params) =>
				this.uploads.chunk(ctx.connection.connectionId, params.uploadId, params.offset, params.data),
			"workspace.uploadFinish": (ctx, params) => this.uploads.finish(ctx.connection.connectionId, params.uploadId),
			"workspace.uploadCancel": (ctx, params) => this.uploads.cancel(ctx.connection.connectionId, params.uploadId),

			"git.status": (_ctx, params) => this.git.status(this.requireWorkspace(params.workspaceId).path),
			"git.diff": (_ctx, params) =>
				this.git.diff(
					this.requireWorkspace(params.workspaceId).path,
					params.path,
					params.staged ?? false,
					params.origPath,
				),
			"git.log": (_ctx, params) =>
				this.git.log(this.requireWorkspace(params.workspaceId).path, params.limit, params.skip),
			"git.show": (_ctx, params) => this.git.show(this.requireWorkspace(params.workspaceId).path, params.commit),
			"git.branches": (_ctx, params) => this.git.branches(this.requireWorkspace(params.workspaceId).path),
			"git.stage": (_ctx, params) => this.git.stage(this.requireWorkspace(params.workspaceId).path, params.paths),
			"git.unstage": (_ctx, params) => this.git.unstage(this.requireWorkspace(params.workspaceId).path, params.paths),
			"git.discard": (_ctx, params) => this.git.discard(this.requireWorkspace(params.workspaceId).path, params.paths),
			"git.commit": (_ctx, params) =>
				this.git.commit(
					this.requireWorkspace(params.workspaceId).path,
					params.message,
					params.amend ?? false,
					params.all ?? false,
				),
			"git.checkout": (_ctx, params) =>
				this.git.checkout(
					this.requireWorkspace(params.workspaceId).path,
					params.branch,
					params.create ?? false,
					params.startPoint,
				),
			"git.deleteBranch": (_ctx, params) =>
				this.git.deleteBranch(this.requireWorkspace(params.workspaceId).path, params.branch, params.force ?? false),
			"git.fetch": (_ctx, params) => this.git.fetch(this.requireWorkspace(params.workspaceId).path),
			"git.pull": (_ctx, params) =>
				this.git.pull(this.requireWorkspace(params.workspaceId).path, params.rebase ?? false),
			"git.push": (_ctx, params) =>
				this.git.push(this.requireWorkspace(params.workspaceId).path, params.force ?? false),
			"git.stash": (_ctx, params) =>
				this.git.stash(this.requireWorkspace(params.workspaceId).path, params.action, params.message),
			"git.init": (_ctx, params) => this.git.init(this.requireWorkspace(params.workspaceId).path),
			"git.worktrees": async (_ctx, params) => {
				const { worktrees } = await this.git.worktrees(this.requireWorkspace(params.workspaceId).path);
				const workspaces = this.config.listWorkspaces();
				for (const worktree of worktrees) {
					const workspace = workspaces.find((w) => samePath(w.path, worktree.path));
					if (workspace) worktree.workspaceId = workspace.id;
				}
				return { worktrees };
			},
			"git.addWorktree": (_ctx, params) =>
				this.git.addWorktree(this.requireWorkspace(params.workspaceId).path, params.path, {
					branch: params.branch,
					create: params.create,
					startPoint: params.startPoint,
				}),
			"git.removeWorktree": (_ctx, params) =>
				this.git.removeWorktree(this.requireWorkspace(params.workspaceId).path, params.path, params.force ?? false),
			"git.pruneWorktrees": (_ctx, params) => this.git.pruneWorktrees(this.requireWorkspace(params.workspaceId).path),

			"session.list": async (_ctx, params) => ({
				sessions: await this.pool.list(this.requireWorkspace(params.workspaceId)),
			}),
			"runtime.list": async () => ({
				runtimes: (await this.pool.runtimeInfos()).map((info) =>
					nativeRuntime(info.id) ? { ...info, accountApi: accountApi(this.agentConfig, info.id) } : info,
				),
			}),
			"runtime.installStatus": async (_ctx, params) => {
				if (params.runtime === "pi") return this.piInstallation();
				return {
					installation: this.agentInstaller.status(params.runtime),
					agent: {
						...(await this.pool.runtime(params.runtime).info(params.refresh)),
						...(nativeRuntime(params.runtime) ? { accountApi: accountApi(this.agentConfig, params.runtime) } : {}),
					},
					autoUpdate: this.config.agentUpdate(params.runtime).enabled,
					accountProxy: this.proxies.describe(this.config.accountProxy(params.runtime)).proxy,
					...(nativeRuntime(params.runtime) ? { accounts: this.accounts.list(params.runtime) } : {}),
				};
			},
			"runtime.proxySources": () => this.proxies.list(),
			"runtime.testProxyNode": (_ctx, { id }) => this.proxies.test(id),
			"runtime.updateProxySources": async (_ctx, params) => {
				const result = await this.proxies.change(params);
				for (const runtime of ["codex", "claude-code"] as const) this.broadcast({ type: "runtime.changed", runtime });
				return result;
			},
			"runtime.updateAccount": (_ctx, { runtime, change }) => {
				this.pool.runtime(runtime);
				return this.proxies.bind("proxy" in change ? change.proxy : null, (proxy) => {
					if (change.action === "remove" || change.action === "edit") this.logins.ensureIdle(runtime, change.id);
					if (change.action === "create") change.proxy = proxy ?? undefined;
					if (change.action === "edit") change.proxy = proxy;
					const accounts = this.accounts.update({ runtime, change }, (id) =>
						this.pool.all().some((s) => s.accountId === id),
					);
					if (change.action === "edit" || change.action === "remove") this.quotas.invalidate(runtime, change.id);
					this.pool.clearStoredLists();
					this.broadcast({ type: "runtime.changed", runtime });
					if (change.action === "edit" || change.action === "remove")
						for (const ws of this.config.listWorkspaces())
							this.broadcast({ type: "session.listChanged", workspaceId: ws.id });
					return { accounts };
				});
			},
			"runtime.loginStart": async ({ connection }, { runtime, id }) => {
				const { executable } = await this.pool.runtime(runtime).info();
				if (!executable) throw new PierProtocolError("CONFLICT", "请先安装对应的 Agent。");
				if (connection.isClosed || this.shuttingDown) throw new PierProtocolError("CONFLICT", "连接已断开。");
				return this.logins.start(
					connection.connectionId,
					connection.kind !== "local",
					runtime,
					this.accounts.forLogin(runtime, id),
					executable,
				);
			},
			"runtime.loginWait": async ({ connection }, { flowId }) => {
				const { status, runtime, accountId } = await this.logins.wait(connection.connectionId, flowId);
				this.pool.accountRuntime(runtime, accountId).configChanged?.();
				this.quotas.invalidate(runtime, accountId);
				this.broadcast({ type: "runtime.changed", runtime });
				return { status };
			},
			"runtime.loginCancel": ({ connection }, { flowId }) => ({
				cancelled: this.logins.cancel(connection.connectionId, flowId),
			}),
			"runtime.loginCallback": ({ connection }, { flowId, query }) =>
				this.logins.callback(connection.connectionId, flowId, query),
			"runtime.accountStatus": async (_ctx, { runtime, id }) => {
				const { executable } = await this.pool.runtime(runtime).info();
				const account = this.accounts.forLogin(runtime, id);
				const status = executable ? await loginStatus(runtime, executable, account) : "unknown";
				if (status === "signed-out" || status === "other") this.quotas.invalidate(runtime, id);
				return { status };
			},
			"runtime.accountQuota": async (_ctx, params) => {
				const agent = this.pool.accountRuntime(params.runtime, params.id);
				try {
					return await this.quotas.read(params, async () => (await agent.accountQuota?.()) ?? []);
				} catch {
					// CLI errors and stderr can contain private account or proxy details.
					throw new PierProtocolError("INTERNAL", "暂时无法获取订阅额度，请检查网络或更新 Agent 后重试。");
				}
			},
			"runtime.setAccountProxy": (_ctx, params) => {
				const { runtime } = params;
				const agent = this.pool.runtime(runtime);
				return this.proxies.bind(params.proxy, (proxy) => {
					if (this.config.accountProxy(runtime) !== (proxy ?? undefined)) {
						this.logins.ensureIdle(runtime, "host");
						this.config.setAccountProxy(runtime, proxy);
						agent.configChanged?.();
						this.quotas.invalidate(runtime, "host");
						this.broadcast({ type: "runtime.changed", runtime });
					}
					const result = this.proxies.describe(proxy ?? undefined);
					return { ...result, proxy: result.proxy ?? null };
				});
			},
			"runtime.setAutoUpdate": (_ctx, { runtime, enabled }) => {
				this.pool.runtime(runtime);
				this.config.setAgentUpdate(runtime, { enabled });
				if (!enabled) {
					if (runtime === "pi") this.piInstaller.disableAutoUpdate();
					else this.agentInstaller.disableAutoUpdate(runtime);
				}
				this.broadcast({ type: "runtime.changed", runtime });
				return { enabled };
			},
			"suggestions.get": () => ({ enabled: this.config.promptSuggestions }),
			"suggestions.set": (_ctx, { enabled }) => {
				this.pool.setPromptSuggestions(enabled);
				return { enabled: this.config.promptSuggestions };
			},
			"progress.get": () => this.config.progressUpdates,
			"progress.set": (_ctx, params) =>
				this.pool.setProgressUpdates({
					...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
					...(params.everySteps !== undefined ? { everySteps: params.everySteps } : {}),
				}),
			"progress.list": (_ctx, { sessionId }) => {
				const entries = this.progress.list(sessionId);
				return { ...(this.pool.get(sessionId)?.progressState() ?? { count: entries.length }), entries };
			},
			"runtime.install": async (ctx, params) => {
				if (params.runtime === "pi") {
					if (process.env[PI_PATH_OVERRIDE])
						throw new PierProtocolError(
							"CONFLICT",
							`当前使用 ${PI_PATH_OVERRIDE} 指定的 pi，请在那里更新，或移除此环境变量后再使用 Pier 安装`,
						);
					const installation = this.piInstaller.start(params.source);
					// Background updates keep the route of the last manual installation.
					this.config.setAgentUpdate("pi", { source: installation.source ?? "official" });
					const device = ctx.connection.device;
					if (device)
						this.broadcastLocal({
							type: "host.notice",
							level: "info",
							message: `${device.name} 正在远程安装或更新 pi`,
						});
					return this.piInstallation();
				}
				const agent = this.pool.runtime(params.runtime);
				const override = agentPathOverride(params.runtime);
				if (process.env[override])
					throw new PierProtocolError(
						"CONFLICT",
						`当前使用 ${override} 指定的程序，请先移除此环境变量再使用 Pier 安装`,
					);
				// Publication retains the old command if Windows prevents replacing an executable in use.
				const installation = this.agentInstaller.start(params.runtime, params.source);
				this.config.setAgentUpdate(params.runtime, { source: installation.source ?? "official" });
				const device = ctx.connection.device;
				if (device)
					this.broadcastLocal({
						type: "host.notice",
						level: "info",
						message: `${device.name} 正在远程安装或更新 ${agent.name}`,
					});
				return {
					installation,
					agent: await agent.info(),
					...(nativeRuntime(params.runtime) ? { accounts: this.accounts.list(params.runtime) } : {}),
					autoUpdate: this.config.agentUpdate(params.runtime).enabled,
					accountProxy: this.proxies.describe(this.config.accountProxy(params.runtime)).proxy,
				};
			},
			"session.create": async (_ctx, params) => {
				const session = await this.pool.create(
					this.requireWorkspace(params.workspaceId),
					params.name,
					params.runtime,
					params.accountId,
				);
				this.broadcast({ type: "session.listChanged", workspaceId: params.workspaceId });
				return { session: session.summary() };
			},
			"session.open": async (_ctx, params) => {
				const workspace = this.requireWorkspace(params.workspaceId);
				const target = "sessionId" in params ? { sessionId: params.sessionId } : { path: params.path };
				const session = await this.pool.open(workspace, target);
				return { session: session.summary() };
			},
			"session.close": async (_ctx, params) => ({ closed: await this.pool.close(params.sessionId, params.force) }),
			"session.delete": async (_ctx, params) => {
				const workspace = this.requireWorkspace(params.workspaceId);
				const deleted = await this.pool.delete(workspace, params.sessionId, params.force);
				if (deleted) this.broadcast({ type: "session.listChanged", workspaceId: workspace.id });
				return { deleted };
			},
			"session.archive": async (_ctx, params) => {
				const workspace = this.requireWorkspace(params.workspaceId);
				const session = await this.pool.setArchived(workspace, params.sessionId, params.archived);
				this.broadcast({ type: "session.listChanged", workspaceId: workspace.id });
				return { session };
			},
			"session.cleanup": async (ctx, params) => {
				const workspace = this.requireWorkspace(params.workspaceId);
				const { operationId } = params;
				const result = await this.pool.cleanup(workspace, {
					action: params.action,
					...(params.modifiedBefore ? { modifiedBefore: new Date(params.modifiedBefore) } : {}),
					...(params.scope ? { scope: params.scope } : {}),
					...(params.dryRun ? { dryRun: true } : {}),
					...(operationId
						? {
								onProgress: (done: number, total: number) =>
									ctx.connection.send({
										type: "evt",
										event: {
											type: "session.cleanupProgress",
											operationId,
											workspaceId: workspace.id,
											action: params.action,
											done,
											total,
										},
									}),
							}
						: {}),
				});
				if (!params.dryRun && result.sessionIds.length) {
					this.broadcast({ type: "session.listChanged", workspaceId: workspace.id });
				}
				return result;
			},
			"session.forkPoints": async (_ctx, params) => ({
				// A handoff record is context, not what the user wrote (1.81).
				points: (await this.pool.require(params.sessionId).forkPoints()).map((point) => ({
					...point,
					text: handoffDisplayText(point.text),
				})),
			}),
			"session.fork": async (_ctx, params) => {
				const source = this.pool.require(params.sessionId);
				const { session, selectedText } = await this.pool.fork(source, params.entryId, params.position ?? "before");
				// Forking before a message that carried a handoff record keeps the record for the fork's
				// first message (1.81).
				const parsed = selectedText === undefined ? undefined : parseHandoffPrompt(selectedText);
				if (parsed?.handoff) session.setPendingHandoff(handoffSourceOf(parsed.handoff), parsed.handoff);
				this.broadcast({ type: "session.listChanged", workspaceId: session.workspaceId });
				return parsed === undefined
					? { session: session.summary() }
					: { session: session.summary(), selectedText: parsed.text };
			},
			"session.rewind": async (_ctx, params) => {
				const session = this.pool.require(params.sessionId);
				const points = await (async () => session.forkPoints())().catch(() => []);
				const handoff = parseHandoffPrompt(points.find((p) => p.entryId === params.entryId)?.text ?? "").handoff;
				await session.rewind(params.entryId);
				// Going back before the message that carried a handoff record sends it again with the next one.
				if (handoff) session.setPendingHandoff(handoffSourceOf(handoff), handoff);
				this.broadcast({ type: "session.listChanged", workspaceId: session.workspaceId });
				return { session: session.summary() };
			},
			"session.handoff": async (_ctx, params) => {
				const { session, handoff } = await this.handoffSession(params);
				this.broadcast({ type: "session.listChanged", workspaceId: session.workspaceId });
				return { session: session.summary(), handoff };
			},
			"session.rename": async (_ctx, params) => {
				const summary = await this.pool.require(params.sessionId).rename(params.name);
				this.broadcast({ type: "session.listChanged", workspaceId: summary.workspaceId });
				return { session: summary };
			},
			"session.subscribe": async (ctx, params) => {
				let session = this.pool.get(params.sessionId);
				if (!session && params.workspaceId) {
					// Opening and subscribing in one request saves the client a round trip (1.63).
					const device = ctx.connection.device;
					let recorded = false;
					const recordOpen = () => {
						if (!device || recorded) return;
						recorded = true;
						this.remote.record({
							event: "session.open",
							deviceId: device.id,
							deviceName: device.name,
							sessionId: params.sessionId,
						});
					};
					const preview =
						params.preview && !params.known && !params.epoch
							? (messages: unknown[]) => {
									recordOpen();
									ctx.connection.send({
										type: "evt",
										sessionId: params.sessionId,
										event: { type: "session.preview", messages },
									});
								}
							: undefined;
					session = await this.pool.open(
						this.requireWorkspace(params.workspaceId),
						{ sessionId: params.sessionId },
						preview,
					);
					recordOpen();
				}
				return this.subscribeConnection(
					ctx,
					session ?? this.pool.require(params.sessionId),
					params.sinceSeq,
					params.epoch,
					params.known,
					params.tail,
				);
			},
			"session.unsubscribe": (ctx, params) => {
				const session = this.pool.get(params.sessionId);
				if (!session) return { unsubscribed: false };
				ctx.connection.subscriptions.delete(session);
				return { unsubscribed: session.unsubscribe(ctx.connection.connectionId) };
			},
			"session.snapshot": (ctx, params) =>
				this.pool.require(params.sessionId).snapshot(undefined, {
					...(params.tail ? { tail: params.tail } : {}),
					...(ctx.connection.imageRefs ? { imageRefs: true } : {}),
				}),
			"session.messages": (ctx, params) =>
				this.pool
					.require(params.sessionId)
					.messagesBefore(
						params.before,
						params.limit ?? DEFAULT_TRANSCRIPT_PAGE,
						params.fingerprint,
						ctx.connection.imageRefs,
					),
			"session.image": (_ctx, params) => this.pool.require(params.sessionId).image(params.ref),
			"session.commands": async (_ctx, params) => ({
				commands: await this.pool.require(params.sessionId).commands(),
			}),
			"session.reload": async (_ctx, params) => {
				const session = this.pool.require(params.sessionId);
				const wasExternal = session.externalWriter;
				await session.reload();
				if (wasExternal && !session.externalWriter)
					this.broadcast({ type: "session.listChanged", workspaceId: session.workspaceId });
				return { reloaded: true as const };
			},

			"session.prompt": async (_ctx, params) => {
				const session = this.pool.require(params.sessionId);
				if (params.expectedApi)
					requireAccountApi(
						this.agentConfig,
						session.runtimeId,
						session.workspacePath,
						session.accountId,
						params.expectedApi,
					);
				const { name, firstMessage } = session.summary();
				const prompt = session.withPendingHandoff(params.text);
				await session.prompt(prompt.text, params.images, params.streamingBehavior);
				prompt.sent();
				if (this.sessionTitles && !name && !firstMessage && needsTitle(params.text)) {
					this.titleSession(session, params.text);
				}
				return { accepted: true as const };
			},
			"session.steer": async (_ctx, params) => ({
				queue: await this.pool.require(params.sessionId).steer(params.text, params.images),
			}),
			"session.followUp": async (_ctx, params) => ({
				queue: await this.pool.require(params.sessionId).followUp(params.text, params.images),
			}),
			"session.abort": async (_ctx, params) => {
				const session = this.pool.require(params.sessionId);
				this.tasks.sessionAborting(session);
				await this.abortSession(session);
				return { aborted: true as const };
			},
			"session.compact": (_ctx, params) => this.pool.require(params.sessionId).compact(params.instructions),
			"session.subagentTranscript": (ctx, params) =>
				this.pool
					.require(params.sessionId)
					.subagentTranscript(params.subagentId, params.from ?? 0, ctx.connection.imageRefs),
			"session.subagentStop": async (_ctx, params) => ({
				stopped: await this.pool.require(params.sessionId).stopSubagents(params.subagentId),
			}),

			"model.list": async (_ctx, params) => {
				if (params?.sessionId) {
					const session = this.pool.require(params.sessionId);
					const models = await this.pool.sessionRuntime(session).listModels(session.workspacePath);
					const { model: current, thinkingLevel } = session.modelState();
					return current ? { models, current, thinkingLevel } : { models, thinkingLevel };
				}
				const runtime = this.pool.accountRuntime(params?.runtime, params?.accountId);
				const directory = params?.workspaceId ? this.requireWorkspace(params.workspaceId).path : undefined;
				const models = await runtime.listModels(directory);
				if (directory) {
					const { model, thinkingLevel } = await runtime.newSessionDefaults(directory, models);
					return model ? { models, current: model, thinkingLevel } : { models, thinkingLevel };
				}
				return { models };
			},
			"model.set": async (_ctx, params) => ({
				model: await this.pool
					.require(params.sessionId)
					.setModel(params.provider, params.modelId, params.persist ?? false),
			}),
			"thinking.set": async (_ctx, params) => ({
				level: await this.pool.require(params.sessionId).setThinking(params.level, params.persist ?? false),
			}),
			"fast.set": async (_ctx, params) => ({
				enabled:
					(await this.pool
						.require(params.sessionId)
						.setSpeed(params.enabled === undefined ? undefined : params.enabled ? "fast" : "standard")) !== "standard",
			}),
			"speed.set": async (_ctx, params) => ({
				speed: await this.pool.require(params.sessionId).setSpeed(params.speed),
			}),
			"session.setContextWindow": (_ctx, params) =>
				this.pool.setContextWindow(params.sessionId, params.contextWindow ?? undefined, params.asDefault),
			"contextLimit.set": (_ctx, params) =>
				this.pool.setContextLimit(params.sessionId, params.limit ?? undefined, params.asDefault ?? false),
			"model.setContextWindow": async (_ctx, params) => ({
				model: await this.providers.setContextWindow(params.provider, params.modelId, params.contextWindow),
			}),
			"model.setDefault": async (_ctx, params) => ({
				defaultModel: await this.providers.setDefault(params.provider, params.modelId),
			}),

			"imageStudio.listModels": (_ctx, params) => this.imageStudio.listModels(params),
			"imageStudio.providers": () => this.imageStudio.providers(),
			"imageStudio.saveProvider": (_ctx, params) => this.imageStudio.saveProvider(params),
			"imageStudio.removeProvider": (_ctx, params) => this.imageStudio.removeProvider(params.id),
			"imageStudio.create": (ctx, params) => this.imageStudio.create(ctx.connection.connectionId, params),
			"imageStudio.cancel": (ctx, params) => ({
				cancelled: this.imageStudio.cancel(ctx.connection.connectionId, params.id),
			}),
			"speech.status": () => this.speech.status(),
			"speech.configure": (_ctx, params) => this.speech.configure(params),
			"speech.transcribe": (ctx, params) => this.speech.transcribe(ctx.connection.connectionId, params),
			"speech.cancel": (ctx, params) => ({ cancelled: this.speech.cancel(ctx.connection.connectionId, params.id) }),
			"provider.list": () => this.providers.list(),
			"provider.login": (ctx, params) => {
				const { flowId, start } = this.providers.login(ctx.connection, params.providerId, params.method);
				ctx.after(start);
				return { flowId };
			},
			"provider.loginRespond": (ctx, params) => ({
				accepted: this.providers.respond(
					ctx.connection.connectionId,
					params.flowId,
					params.promptId,
					params.value,
					params.cancelled,
				),
			}),
			"provider.loginCancel": (ctx, params) => ({
				cancelled: this.providers.cancel(ctx.connection.connectionId, params.flowId),
			}),
			"provider.logout": async (_ctx, params) => ({ removed: await this.providers.logout(params.providerId) }),
			"provider.saveCustom": (ctx, params) =>
				this.providers.saveCustom(
					params.provider,
					params.apiKeyRef ? this.newapi.resolveKey(ctx.connection.connectionId, params.apiKeyRef) : params.apiKey,
					params.create ?? false,
				),
			"provider.removeCustom": async (_ctx, params) => ({
				removed: await this.providers.removeCustom(params.providerId),
			}),
			"provider.probeModels": async (ctx, { apiKeyRef, ...params }) => ({
				models: await this.providers.probeModels(
					apiKeyRef ? { ...params, apiKey: this.newapi.resolveKey(ctx.connection.connectionId, apiKeyRef) } : params,
				),
			}),

			"newapi.login": (ctx, params) => this.newapi.login(ctx.connection.connectionId, params),
			"newapi.verify": (ctx, params) => this.newapi.verify(ctx.connection.connectionId, params.sessionId, params.code),
			"newapi.createToken": (ctx, params) =>
				this.newapi.createToken(ctx.connection.connectionId, params.sessionId, params.name, params.group),
			"newapi.useToken": (ctx, params) =>
				this.newapi.useToken(ctx.connection.connectionId, params.sessionId, params.tokenId),
			"newapi.close": async (ctx, params) => ({
				closed: await this.newapi.close(ctx.connection.connectionId, params.sessionId),
			}),
			"newapi.authorizeStart": (ctx, params) => this.newapi.authorizeStart(ctx.connection.connectionId, params.baseUrl),
			"newapi.authorizeWait": (ctx, params) => this.newapi.authorizeWait(ctx.connection.connectionId, params.flowId),
			"account.status": () => this.account.getStatus(),
			"account.setLine": (_ctx, params) => this.account.setLine(params.line),
			"account.login": (_ctx, params) => this.account.login(params),
			"account.verify": (_ctx, params) => this.account.verify(params.code),
			"account.authorizeStart": (ctx, params) =>
				this.account.authorizeStart(ctx.connection.connectionId, params?.redirectUri),
			"account.authorizeWait": (ctx, params) => this.account.authorizeWait(ctx.connection.connectionId, params.flowId),
			"account.authorizeCallback": (ctx, params) =>
				this.account.authorizeCallback(ctx.connection.connectionId, params.flowId, params.query),
			"account.authorizeCancel": (ctx, params) => ({
				cancelled: this.account.authorizeCancel(ctx.connection.connectionId, params.flowId),
			}),
			"account.sendCode": (_ctx, params) => this.account.sendCode(params.email),
			"account.register": (_ctx, params) => this.account.register(params),
			"account.overview": () => this.account.overview(),
			"account.createToken": (_ctx, params) => this.account.createToken(params.name, params.group),
			"account.useToken": (ctx, params) => this.account.useToken(ctx.connection.connectionId, params.tokenId),
			"account.logout": () => this.account.logout(),
			"newapi.authorizeCancel": (ctx, params) => ({
				cancelled: this.newapi.authorizeCancel(ctx.connection.connectionId, params.flowId),
			}),
			"loopback.open": (ctx, params) => this.loopback.open(ctx.connection.connectionId, params?.claudePort),
			"loopback.next": (ctx, params) => this.loopback.next(ctx.connection.connectionId, params.relayId),
			"loopback.respond": (ctx, { relayId, requestId, ...page }) => ({
				responded: this.loopback.respond(ctx.connection.connectionId, relayId, requestId, page),
			}),
			"loopback.close": (ctx, params) => ({ closed: this.loopback.close(ctx.connection.connectionId, params.relayId) }),

			"extension.list": (_ctx, params) => this.extensions.list(this.extensionTarget(params?.workspaceId)),
			"extension.install": async (_ctx, params) => {
				const scope = params.scope ?? "user";
				const target = this.extensionTarget(params.workspaceId);
				const pkg = await this.extensions.install(params.source, scope, target);
				const reload = await this.applyExtensionChange(scope === "project" ? target?.id : undefined);
				return pkg ? { package: pkg, reload } : { reload };
			},
			"extension.remove": async (_ctx, params) => {
				const target = this.extensionTarget(params.workspaceId);
				const removed = await this.extensions.remove(params.source, params.scope, target);
				const reload = removed
					? await this.applyExtensionChange(params.scope === "project" ? target?.id : undefined)
					: { reloaded: 0, pending: 0, failed: 0 };
				return { removed, reload };
			},
			"extension.update": async (_ctx, params) => {
				const target = this.extensionTarget(params?.workspaceId);
				await this.extensions.update(params?.source, target);
				return { reload: await this.applyExtensionChange() };
			},
			"extension.checkUpdates": async (_ctx, params) => ({
				updates: await this.extensions.checkUpdates(this.extensionTarget(params?.workspaceId)),
			}),
			"extension.setEnabled": async (_ctx, params) => {
				const target = this.extensionTarget(params.workspaceId);
				const resource = await this.extensions.setEnabled(params.type, params.path, params.enabled, target);
				const reload = await this.applyExtensionChange(resource.scope === "project" ? target?.id : undefined);
				return { resource, reload };
			},
			"extension.delete": async (_ctx, params) => {
				const target = this.extensionTarget(params.workspaceId);
				const scope = await this.extensions.delete(params.path, target, params.type);
				return {
					deleted: true,
					reload: await this.applyExtensionChange(scope === "project" ? target?.id : undefined),
				};
			},

			"extension.search": (_ctx, params) => this.packageCatalog.search(params ?? {}),

			"settings.get": (_ctx, params) => {
				const workspace = params?.workspaceId ? this.requireWorkspace(params.workspaceId) : undefined;
				return {
					agentDir: this.env.agentDir,
					user: this.settings.read("user"),
					...(workspace
						? { project: { ...this.settings.read("project", workspace.path), workspaceId: workspace.id } }
						: {}),
				};
			},
			"settings.update": async (_ctx, params) => {
				const path = this.settingsWorkspace(params.scope, params.workspaceId);
				const changes = params.changes.map((c) => (c.value === undefined ? { path: c.path } : c));
				const { file, changed } = this.settings.update(params.scope, path, changes);
				const reload = changed
					? await this.applySettingsChange(params.scope, params.workspaceId, params.reload ?? true)
					: { reloaded: 0, pending: 0, failed: 0 };
				return { file, changed, reload };
			},
			"settings.write": async (_ctx, params) => {
				const path = this.settingsWorkspace(params.scope, params.workspaceId);
				const { file, changed } = this.settings.write(params.scope, path, params.text, params.expectedModifiedAt);
				const reload = changed
					? await this.applySettingsChange(params.scope, params.workspaceId, true)
					: { reloaded: 0, pending: 0, failed: 0 };
				return { file, changed, reload };
			},

			"agentConfig.get": async (_ctx, params) => {
				const workspace = params.workspaceId ? this.requireWorkspace(params.workspaceId) : undefined;
				const scopes = this.agentConfig.scopes(params.runtime);
				const files = scopes
					.filter((scope) => scope === "user" || workspace)
					.map((scope) => this.agentConfig.read(params.runtime, scope, workspace?.path));
				const runtime = this.pool.runtimes.find((r) => r.id === params.runtime);
				const available = runtime ? (await runtime.info()).available : false;
				return {
					runtime: params.runtime,
					format: this.agentConfig.format(params.runtime),
					configDir: this.agentConfig.configDir(params.runtime),
					scopes,
					files,
					...(workspace ? { workspaceId: workspace.id } : {}),
					available,
				};
			},
			"agentConfig.update": (ctx, params) => {
				const path = this.agentConfigWorkspace(params.scope, params.workspaceId);
				const changes = params.changes.map(({ path, value, apiKeyRef }) =>
					apiKeyRef !== undefined
						? { path, value: this.newapi.resolveKey(ctx.connection.connectionId, apiKeyRef) }
						: value === undefined
							? { path }
							: { path, value },
				);
				const result = this.agentConfig.update(params.runtime, params.scope, path, changes);
				if (result.changed) this.applyAgentConfigChange(params.runtime, params.scope, params.workspaceId);
				return result;
			},
			"agentConfig.write": (_ctx, params) => {
				const path = this.agentConfigWorkspace(params.scope, params.workspaceId);
				const result = this.agentConfig.write(
					params.runtime,
					params.scope,
					path,
					params.text,
					params.expectedModifiedAt,
				);
				if (result.changed) this.applyAgentConfigChange(params.runtime, params.scope, params.workspaceId);
				return result;
			},

			"ui.respond": (ctx, params) => ({
				accepted: this.pool
					.require(params.sessionId)
					.respondUi(params.requestId, params.response, ctx.connection.connectionId),
			}),

			"terminal.open": async (ctx, params) => {
				const { info, start } = await this.terminals.open(ctx.connection, params);
				ctx.after(start);
				return info;
			},
			"terminal.write": (ctx, params) => ({
				written: this.terminals.write(ctx.connection, params.terminalId, params.data, params.binary ?? false),
			}),
			"terminal.resize": (ctx, params) => ({
				resized: this.terminals.resize(ctx.connection, params.terminalId, params.cols, params.rows),
			}),
			"terminal.close": (ctx, params) => ({ closed: this.terminals.close(ctx.connection, params.terminalId) }),

			"device.list": () => ({ devices: this.remote.listDevices() }),
			"device.revoke": (_ctx, params) => ({ revoked: this.remote.revoke(params.deviceId) }),
			"device.rename": (_ctx, params) => ({ device: this.remote.rename(params.deviceId, params.name) }),
			"pairing.start": (ctx) => this.remote.startPairing(pairingCaller(ctx.connection)),
			"pairing.cancel": (ctx) => ({ cancelled: this.remote.cancelPairing(pairingCaller(ctx.connection)) }),
			"pairing.respond": (ctx, params) => ({
				accepted: this.remote.respondPairing(params.requestId, params.accept, pairingCaller(ctx.connection)),
			}),

			"remote.status": () => this.remote.status(),
			"remote.configure": (_ctx, params) => this.remote.configure(params),

			"peer.list": () => ({ peers: this.peers.list() }),
			"peer.pair": async (_ctx, params) => ({ peer: await this.peers.pair(params.uri) }),
			"peer.update": (_ctx, params) => ({ peer: this.peers.update(params.peerId, params.addresses, params.relays) }),
			"peer.remove": (_ctx, params) => ({ removed: this.peers.remove(params.peerId) }),
			"peer.sshAdd": async (ctx, params) => {
				const key = `${ctx.connection.connectionId}:${params.operationId}`;
				if (this.sshOperations.has(key)) throw new PierProtocolError("CONFLICT", "This operation is already running");
				const controller = new AbortController();
				this.sshOperations.set(key, controller);
				try {
					return await addPeerOverSsh(
						params,
						{
							...this.sshAddOptions,
							pierDir: this.pierDir,
							version: PIER_HOST_VERSION,
							deviceFingerprint: () => keyFingerprint(this.remote.identity.publicKey),
							relay: () => this.remote.relaySettings(),
							pair: (uri, extraAddresses) => this.peers.pair(uri, extraAddresses),
							log: this.log,
						},
						(update) =>
							ctx.connection.send({
								type: "evt",
								event: { type: "peer.sshProgress", operationId: params.operationId, ...update },
							}),
						controller.signal,
					);
				} finally {
					this.sshOperations.delete(key);
				}
			},
			"peer.sshCancel": (ctx, params) => {
				const controller = this.sshOperations.get(`${ctx.connection.connectionId}:${params.operationId}`);
				controller?.abort();
				return { cancelled: controller !== undefined };
			},
		};
	}

	async shutdown(): Promise<void> {
		if (this.shuttingDown) return;
		this.shuttingDown = true;
		this.env.cancelDeferredLoad();
		this.imageStudio.shutdown();
		this.speech.shutdown();
		this.portForwards.shutdown();
		await this.browsers.shutdown();
		await this.remoteBrowsers.shutdown();
		this.browserControllers.shutdown();
		this.tunnels.shutdown();
		this.offUpdaterStatus?.();
		this.offStreamIdleLog();
		if (this.updater !== this.shell) this.updater?.close();
		await this.tasks.shutdown();
		this.broadcast({ type: "host.notice", level: "warning", message: "Pier host is shutting down" });
		this.providers.shutdown();
		this.account.shutdown();
		this.newapi.shutdown();
		this.logins.close();
		this.loopback.closeAll();
		this.peers.shutdown();
		this.terminals.shutdown();
		await this.agentInstaller.shutdown();
		await this.piInstaller.shutdown();
		await this.uploads.shutdown();
		await this.remote.shutdown();
		await this.pool.disposeAll();
		this.proxies.shutdown();
		for (const connection of [...this.connections]) connection.close(1001, "Host shutting down");
	}
}
