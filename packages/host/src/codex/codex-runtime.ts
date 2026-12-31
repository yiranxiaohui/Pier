import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	type AccountLine,
	type AgentRuntimeInfo,
	accountProxyEnv,
	handoffDisplayText,
	type ModelInfo,
	type NativeQuotaWindow,
	PierProtocolError,
	type ThinkingLevel,
	type WorkspaceInfo,
} from "@pier/protocol";
import type { ManagedSession, ManagedSessionOptions } from "../managed-session.ts";
import { codexRollout, rolloutName, uuidv7 } from "../native-handoff/codex.ts";
import type { ImportConversation } from "../native-handoff/conversation.ts";
import { type CodexRateLimits, codexQuota, quotaTimeout } from "../native-quota.ts";
import { findExecutable, probeVersion } from "../runtimes/executable.ts";
import { AgentInstaller } from "../runtimes/installation.ts";
import type { AgentRuntime, ForkResult, SessionPreview, StoredSession, UsageRecord } from "../runtimes/types.ts";
import { ExternalChangeGuard } from "../session-lock.ts";
import { CodexAppServer } from "./app-server.ts";
import {
	CODEX_CAPABILITIES,
	CodexSession,
	type CodexSessionHost,
	type CodexThreadStart,
	codexContextConfig,
} from "./codex-session.ts";
import { codexPolicy, convertTurns, previewTurns, storedSubagents, toModelInfo } from "./convert.ts";
import {
	type CodexModelConfig,
	codexGroupOverrides,
	codexModelConfig,
	codexModelList,
	fetchProviderModels,
	isYunlianGroup,
} from "./provider-models.ts";
import { CodexUsageReader } from "./usage.ts";

export interface CodexRuntimeOptions {
	onQuota?: (id: string, windows?: NativeQuotaWindow[]) => void;
	officialAccount?: boolean;
	accountLines?: readonly AccountLine[];
	accountProxy?: () => string | undefined;
	installationHome?: string;
	managedDirectory?: string;
	/** `codex` executable. Defaults to `PIER_CODEX_PATH`, then `codex` on `PATH`. */
	executable?: string;
	/** Arguments that start the app server (tests use a fake server). Defaults to `["app-server"]`. */
	args?: string[];
	env?: NodeJS.ProcessEnv;
	/** Version reported by Pier to Codex. */
	clientVersion?: string;
	log?: (message: string) => void;
}

type Json = Record<string, unknown>;

/** Codex's home directory (`config.toml`, `auth.json`, sessions): `CODEX_HOME` or `~/.codex`. */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
	return env.CODEX_HOME || join(homedir(), ".codex");
}

const MODELS_TTL_MS = 10 * 60 * 1000;
/** A custom provider that did not list its models is asked again after this long. */
const MODELS_RETRY_MS = 30 * 1000;
/** How long a custom provider gets to list its models. */
const PROVIDER_MODELS_TIMEOUT_MS = 6000;
const LIST_LIMIT = 200;
/** The shared app server stops after this long without open Codex sessions. */
const IDLE_SHUTDOWN_MS = 5 * 60 * 1000;

interface CountCacheEntry {
	mtimeMs: number;
	size: number;
	count: number;
}

/** The models offered in one workspace (its project config may pick another provider or model). */
interface ModelsEntry {
	list: ModelInfo[];
	expires: number;
	/** The list is what the custom provider reported, not Codex's catalog. */
	fromProvider: boolean;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function hasActiveWriter(error: unknown): boolean {
	return /already has an active writer/i.test(errorText(error));
}

/** Codex, driven through `codex app-server` with the user's own Codex install and login. */
export class CodexRuntime implements AgentRuntime {
	readonly id = "codex";
	/** Set by NativeAccounts for isolated profiles. */
	readonly accountId?: string;
	readonly name = "Codex";
	readonly capabilities = CODEX_CAPABILITIES;
	/** Only threads using the same network settings can share a child process. */
	private readonly servers = new Map<
		string,
		{ server: CodexAppServer; executable: string; timer: ReturnType<typeof setTimeout> }
	>();
	private readonly sessionServers = new Map<CodexSession, CodexAppServer>();
	private readonly sessions = new Map<string, CodexSession>();
	/** Sessions that follow sub-agent threads, by sub-agent thread id. */
	private readonly adopted = new Map<string, CodexSession>();
	/** Models by workspace directory (`""` without one). */
	private readonly models = new Map<string, ModelsEntry>();
	private readonly modelsPending = new Map<string, Promise<ModelsEntry>>();
	/** Bumped when the configuration changes, so lists read before are not cached. */
	private modelsGeneration = 0;
	private versionPromise: Promise<string | undefined> | undefined;
	private versionFor: string | undefined;
	private readonly counts = new Map<string, CountCacheEntry>();
	private readonly usageReader = new CodexUsageReader();
	private readonly log: (message: string) => void;

	constructor(private readonly options: CodexRuntimeOptions = {}) {
		this.log = options.log ?? (() => {});
	}

	executable(): string | undefined {
		if (this.options.executable) return this.options.executable;
		return findExecutable(
			"codex",
			process.env.PIER_CODEX_PATH,
			this.options.managedDirectory
				? AgentInstaller.executable(this.options.managedDirectory, this.id, this.options.installationHome)
				: undefined,
		);
	}

	installationChanged(): void {
		this.versionFor = undefined;
		this.versionPromise = undefined;
		this.forgetModels();
		for (const entry of this.servers.values()) entry.executable = "";
	}

	/** Reuse an app server only for the same proxy. Existing sessions retain their process. */
	server(proxy = ""): CodexAppServer {
		const executable = this.executable();
		if (!executable) throw new PierProtocolError("CONFLICT", "Codex (`codex`) is not installed on this computer");
		const existing = this.servers.get(proxy);
		if (existing) {
			if (existing.executable === executable || this.inUse(existing.server)) {
				existing.timer.refresh();
				return existing.server;
			}
			clearTimeout(existing.timer);
			void existing.server.close();
		}
		const env = proxy ? { ...(this.options.env ?? process.env), ...accountProxyEnv(proxy) } : this.options.env;
		const server = new CodexAppServer({
			executable,
			...(this.options.args ? { args: this.options.args } : {}),
			...(env ? { env } : {}),
			clientName: "pier",
			clientVersion: this.options.clientVersion ?? "0.0.0",
			log: this.log,
		});
		// Account notifications have no thread ID. Listen once per shared server, never on
		// short-lived probes or on a previous login's still-running threads.
		const generation = this.modelsGeneration;
		server.onNotification((method, params) => {
			if (method !== "account/updated" && method !== "account/rateLimits/updated") return;
			if (generation !== this.modelsGeneration || this.servers.get(proxy)?.server !== server) return;
			if (method === "account/updated") return this.options.onQuota?.(this.accountId ?? "host");
			const windows = codexQuota(params as CodexRateLimits);
			if (windows.length) this.options.onQuota?.(this.accountId ?? "host", windows);
		});
		server.setRequestHandler(async (method, params) => {
			const threadId = String(params.threadId ?? params.conversationId ?? "");
			const session = this.sessions.get(threadId) ?? this.adopted.get(threadId);
			if (!session || this.sessionServers.get(session) !== server)
				throw new Error(`No open Pier session for ${method}`);
			return session.handleServerRequest(method, params);
		});
		const timer = setTimeout(() => {
			if (this.inUse(server)) {
				timer.refresh();
				return;
			}
			this.servers.delete(proxy);
			void server.close();
		}, IDLE_SHUTDOWN_MS);
		timer.unref?.();
		this.servers.set(proxy, { server, executable, timer });
		return server;
	}

	private inUse(server: CodexAppServer): boolean {
		for (const active of this.sessionServers.values()) if (active === server) return true;
		return false;
	}

	/** A rollout can pin a different provider from the workspace. Ask Codex for the effective
	 * configuration and account kind without requesting a token refresh or reading auth files. */
	private async serverFor(cwd?: string, pinnedProvider?: string): Promise<CodexAppServer> {
		const proxy = this.options.accountProxy?.();
		const env = this.options.env ?? process.env;
		if (
			!this.options.officialAccount &&
			(!proxy || (pinnedProvider && pinnedProvider !== "openai") || env.OPENAI_BASE_URL)
		)
			return this.server();
		const candidate = this.server(proxy);
		const { config } = await candidate.request<{ config: Json }>("config/read", { ...(cwd ? { cwd } : {}) });
		const provider = pinnedProvider ?? config.model_provider ?? "openai";
		if (provider !== "openai" || config.openai_base_url || config.forced_login_method === "api") {
			if (this.options.officialAccount)
				throw new PierProtocolError("CONFLICT", "当前项目使用自定义接口，请选择主机配置或改用官方服务商。");
			return this.server();
		}
		const { account } = await candidate.request<{ account: { type: string } | null }>("account/read", {
			refreshToken: false,
		});
		if (account?.type === "chatgpt") return candidate;
		if (this.options.officialAccount) {
			this.configChanged();
			throw new PierProtocolError("CONFLICT", "请先在「账号管理」中登录所选 ChatGPT 账号。");
		}
		// A signed-out or unrecognized account may acquire a ChatGPT login while the server lives.
		// Only an explicit API key should opt this OpenAI process out of its configured proxy.
		return account?.type === "apiKey" ? this.server() : candidate;
	}

	/** A fresh app server sees a new login even when an older thread is still running. */
	async accountQuota() {
		const executable = this.executable();
		if (!executable) return [];
		const proxy = this.options.accountProxy?.();
		const env = this.options.env ?? process.env;
		const server = new CodexAppServer({
			executable,
			args: this.options.args,
			env: proxy ? { ...env, ...accountProxyEnv(proxy) } : env,
			cwd: homedir(),
			clientName: "pier",
			clientVersion: this.options.clientVersion ?? "0.0.0",
			requestTimeoutMs: 10_000,
		});
		const read = async () => {
			const { account } = await server.request<{ account: { type: string } | null }>("account/read", {
				refreshToken: false,
			});
			if (account?.type !== "chatgpt") return [];
			return codexQuota(await server.request<CodexRateLimits>("account/rateLimits/read", undefined));
		};
		try {
			return await quotaTimeout(read());
		} finally {
			await server.close();
		}
	}

	async info(refresh = false): Promise<AgentRuntimeInfo> {
		const executable = this.executable();
		if (!executable) {
			return {
				id: this.id,
				name: this.name,
				available: false,
				reason: "未找到 Codex，请在「设置 → Agent 配置 → Codex」安装，再到「账号管理」登录，或设置 PIER_CODEX_PATH。",
				capabilities: this.capabilities,
			};
		}
		if (refresh || this.versionFor !== executable) {
			this.versionFor = executable;
			this.versionPromise = this.options.args ? Promise.resolve(undefined) : probeVersion(executable);
		}
		const version = await this.versionPromise;
		return {
			id: this.id,
			name: this.name,
			available: true,
			...(version ? { version } : {}),
			executable,
			capabilities: this.capabilities,
		};
	}

	private sessionHost(cwd: string, server: CodexAppServer): CodexSessionHost {
		return {
			server: () => server,
			configGeneration: () => this.modelsGeneration,
			groupOverrides: (provider) => this.groupOverrides(server, cwd, provider),
			model: (id) => this.models.get(cwd)?.list.find((m) => m.id === id),
			selectableModel: async (id) => (await this.listModels(cwd)).find((m) => m.id === id),
			defaultModel: () => this.models.get(cwd)?.list[0],
			register: (session) => {
				this.sessions.set(session.id, session);
				this.sessionServers.set(session, server);
				return () => {
					this.sessionServers.delete(session);
					if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
				};
			},
			adopt: (threadId, session) => {
				this.adopted.set(threadId, session);
				return () => {
					if (this.adopted.get(threadId) === session) this.adopted.delete(threadId);
				};
			},
			turns: (threadId) => this.readTurns(server, threadId),
			version: async () => (await this.info()).version,
			log: this.log,
		};
	}

	private async groupOverrides(server: CodexAppServer, cwd: string, provider: unknown): Promise<Json> {
		if (!isYunlianGroup(provider)) return {};
		const { config } = await server.request<{ config: Json }>("config/read", { cwd });
		return codexGroupOverrides(provider, config, this.options.accountLines);
	}

	/** Approximate number of prompts and replies in a rollout file (cached by size and mtime). */
	private messageCount(path: string | undefined): number {
		if (!path) return 0;
		try {
			const stat = statSync(path);
			const cached = this.counts.get(path);
			if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.count;
			let count = 0;
			for (const line of readFileSync(path, "utf8").split("\n")) {
				if (!line.includes('"type":"item_completed"')) continue;
				if (/"item":\{"type":"(UserMessage|AgentMessage)"/.test(line)) count++;
			}
			this.counts.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, count });
			return count;
		} catch {
			return 0;
		}
	}

	/** Local history must also work while an account is signed out. */
	private async historyServer(workspace: WorkspaceInfo): Promise<CodexAppServer> {
		return this.options.officialAccount ? this.server(this.options.accountProxy?.()) : this.serverFor(workspace.path);
	}

	async listSessions(workspace: WorkspaceInfo): Promise<StoredSession[]> {
		if (!this.executable()) return [];
		if (
			this.options.officialAccount &&
			!this.options.args &&
			!existsSync(join(this.configDir(), "sessions")) &&
			!existsSync(join(this.configDir(), "archived_sessions"))
		)
			return [];
		const server = await this.historyServer(workspace);
		// Codex has two independent cursors. Older servers may ignore or reject the archive filter.
		const [current, archived] = await Promise.all([
			this.listThreads(server, workspace, false),
			this.listThreads(server, workspace, true).catch((error) => {
				this.log(`listing archived Codex threads failed: ${errorText(error)}`);
				return [];
			}),
		]);
		const sessions = new Map(current.map((s) => [s.id, s]));
		for (const entry of archived) if (!sessions.has(entry.id)) sessions.set(entry.id, entry);
		for (const entry of sessions.values()) {
			this.sessions.get(entry.id)?.syncArchive(!!entry.archived, entry.path);
		}
		return [...sessions.values()];
	}

	private async listThreads(
		server: CodexAppServer,
		workspace: WorkspaceInfo,
		archived: boolean,
	): Promise<StoredSession[]> {
		const sessions: StoredSession[] = [];
		let cursor: string | null | undefined;
		do {
			const page = await server.request<{ data?: Json[]; nextCursor?: string | null }>("thread/list", {
				cwd: workspace.path,
				...(archived ? { archived: true } : {}),
				limit: LIST_LIMIT,
				sortKey: "updated_at",
				sortDirection: "desc",
				// An omitted filter hides conversations from groups used before the server started.
				modelProviders: [],
				sourceKinds: ["cli", "vscode", "exec", "appServer"],
				...(cursor ? { cursor } : {}),
			});
			for (const thread of page.data ?? []) {
				if (thread.ephemeral === true) continue;
				const path = typeof thread.path === "string" ? thread.path : undefined;
				const name = typeof thread.name === "string" && thread.name ? thread.name : undefined;
				sessions.push({
					id: String(thread.id),
					archived,
					...(typeof thread.modelProvider === "string" ? { modelProvider: thread.modelProvider } : {}),
					...(path ? { path } : {}),
					...(name ? { name } : {}),
					cwd: typeof thread.cwd === "string" ? thread.cwd : workspace.path,
					created: new Date(Number(thread.createdAt ?? 0) * 1000),
					modified: new Date(Number(thread.updatedAt ?? thread.createdAt ?? 0) * 1000),
					messageCount: this.messageCount(path),
					firstMessage: handoffDisplayText(String(thread.preview ?? "")).slice(0, 200),
					...(typeof thread.forkedFromId === "string" ? { parentSessionPath: thread.forkedFromId } : {}),
				});
			}
			cursor = page.nextCursor;
		} while (cursor && sessions.length < 1000);
		return sessions;
	}

	/** The thread's requests and its sub-agents' (1.68), from the rollout files Codex writes. */
	usage(_workspace: WorkspaceInfo, stored: StoredSession): Promise<UsageRecord[]> {
		return stored.path ? this.usageReader.usage(stored.path) : Promise.resolve([]);
	}

	async create(options: ManagedSessionOptions): Promise<ManagedSession> {
		const workspace = options.workspace();
		await this.listModels(workspace.path).catch(() => []);
		const policy = codexPolicy(workspace.policy);
		const generation = this.modelsGeneration;
		const server = await this.serverFor(workspace.path);
		const response = await server.request<Json>("thread/start", {
			cwd: workspace.path,
			approvalPolicy: policy.approvalPolicy,
			sandbox: policy.sandbox,
			...codexContextConfig(options.contextLimit, options.contextWindow),
		});
		const model = this.threadModel(workspace.path, response.model);
		return CodexSession.start(options, this.sessionHost(workspace.path, server), {
			generation,
			thread: (response.thread ?? {}) as Json,
			...(model ? { model } : {}),
			effort: (response.reasoningEffort as string | null | undefined) ?? null,
			serviceTier: response.serviceTier as string | null | undefined,
		});
	}

	/** Every turn of a thread, oldest first, with full items. */
	private async readTurns(server: CodexAppServer, threadId: string): Promise<Json[]> {
		const turns: Json[] = [];
		let cursor: string | null | undefined;
		do {
			const page = await server.request<{ data?: Json[]; nextCursor?: string | null }>("thread/turns/list", {
				threadId,
				itemsView: "full",
				sortDirection: "asc",
				limit: 100,
				...(cursor ? { cursor } : {}),
			});
			turns.push(...(page.data ?? []));
			cursor = page.nextCursor;
		} while (cursor && turns.length < 5000);
		return turns;
	}

	/**
	 * Keep the token usage Codex reports per thread until `stop()`. Codex replays a thread's latest
	 * usage right after answering `thread/resume` or `thread/fork`, before the Pier session that
	 * would listen for it exists.
	 */
	private captureTokenUsage(server: CodexAppServer): { of: (threadId: string) => Json | undefined; stop: () => void } {
		const reports = new Map<string, Json>();
		const stop = server.onNotification((method, params) => {
			if (method !== "thread/tokenUsage/updated" || typeof params.threadId !== "string") return;
			const usage = params.tokenUsage;
			if (usage && typeof usage === "object") reports.set(params.threadId, usage as Json);
		});
		return { of: (threadId) => reports.get(threadId), stop };
	}

	async open(options: ManagedSessionOptions, stored: StoredSession, preview?: SessionPreview): Promise<ManagedSession> {
		const workspace = options.workspace();
		const server = stored.archived
			? await this.historyServer(workspace)
			: await this.serverFor(workspace.path, stored.modelProvider);
		let opening = true;
		try {
			// Codex can read the recent text of indexed threads before it resumes them.
			// Neither missing summaries nor a late answer should delay or replace the snapshot.
			if (preview) {
				void server
					.request<{ data?: Json[] }>("thread/turns/list", {
						threadId: stored.id,
						itemsView: "summary",
						sortDirection: "desc",
						limit: 3,
					})
					.then(({ data }) => {
						if (!opening || !data?.length) return;
						const messages = previewTurns(data);
						if (messages.length) preview(messages);
					})
					.catch(() => {});
			}
			// Resume already reports the thread's model. Provider discovery is only needed
			// for the model picker and must not hold up a stored conversation.
			void this.listModels(workspace.path).catch(() => {});
			const start = await this.loadStored(server, options, stored);
			return CodexSession.start(options, this.sessionHost(workspace.path, server), start);
		} finally {
			opening = false;
		}
	}

	/** Read the same saved history whether we obtained the writer or another Codex client owns it. */
	private async loadStored(
		server: CodexAppServer,
		options: ManagedSessionOptions,
		stored: StoredSession,
	): Promise<CodexThreadStart> {
		const workspace = options.workspace();
		const usage = this.captureTokenUsage(server);
		let resumed = false;
		try {
			const generation = this.modelsGeneration;
			let response: Json | undefined;
			if (!stored.archived) {
				const policy = codexPolicy(workspace.policy);
				const overrides = await this.groupOverrides(server, workspace.path, stored.modelProvider);
				try {
					response = await server.request<Json>("thread/resume", {
						threadId: stored.id,
						cwd: workspace.path,
						approvalPolicy: policy.approvalPolicy,
						sandbox: policy.sandbox,
						excludeTurns: true,
						...codexContextConfig(options.contextLimit, options.contextWindow, overrides),
					});
					resumed = true;
				} catch (error) {
					if (!hasActiveWriter(error)) throw error;
				}
			}
			response ??= await server.request<Json>("thread/read", { threadId: stored.id, includeTurns: false });
			const thread = (response.thread ?? {}) as Json;
			const path = typeof thread.path === "string" ? thread.path : stored.path;
			// Take the stamp before paging so a write during the read triggers another refresh.
			const reader =
				!stored.archived && !resumed
					? { changes: new ExternalChangeGuard(path), retry: () => this.loadStored(server, options, stored) }
					: undefined;
			const turns = await this.readTurns(server, stored.id);
			const tokenUsage = usage.of(stored.id);
			return {
				generation,
				archived: stored.archived,
				reader,
				thread: { ...thread, path, name: thread.name ?? stored.name },
				...(typeof response.model === "string" ? { model: response.model } : {}),
				effort: (response.reasoningEffort as string | null | undefined) ?? null,
				serviceTier: response.serviceTier as string | null | undefined,
				messages: convertTurns(turns),
				subagents: storedSubagents(turns),
				...(tokenUsage ? { tokenUsage } : {}),
			};
		} catch (error) {
			// A failed history read after a successful retry must not strand the writer in Pier.
			if (resumed) await server.request("thread/unsubscribe", { threadId: stored.id }).catch(() => {});
			throw error;
		} finally {
			usage.stop();
		}
	}

	/**
	 * A new Codex thread holding the conversation (1.87): its rollout is written where Codex keeps
	 * its own, then the thread is resumed like a stored one, which also adds it to Codex's index.
	 */
	async importConversation(options: ManagedSessionOptions, conversation: ImportConversation): Promise<ManagedSession> {
		const workspace = options.workspace();
		const server = await this.serverFor(workspace.path);
		const [info, config] = await Promise.all([
			this.info(),
			server.request<{ config?: Json }>("config/read", { cwd: workspace.path }).catch(() => undefined),
		]);
		const modelProvider = typeof config?.config?.model_provider === "string" ? config.config.model_provider : undefined;
		const now = new Date();
		const threadId = uuidv7(now.getTime());
		const name = rolloutName(threadId, now);
		const path = join(codexHome(this.options.env ?? process.env), "sessions", ...name.dir, name.file);
		const lines = codexRollout(conversation, {
			threadId,
			cliVersion: info.version ?? "0.0.0",
			...(modelProvider ? { modelProvider } : {}),
			now: now.getTime(),
		});
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${lines.join("\n")}\n`, { flag: "wx", mode: 0o600 });
		let session: ManagedSession | undefined;
		try {
			session = await this.open(options, {
				id: threadId,
				...(modelProvider ? { modelProvider } : {}),
				path,
				cwd: workspace.path,
				created: now,
				modified: now,
				messageCount: 0,
				firstMessage: "",
			});
			const prompts = session.snapshot().messages.filter((m) => (m as { role?: unknown }).role === "user").length;
			if (prompts < conversation.turns.length) {
				throw new Error(`Codex read ${prompts} of the ${conversation.turns.length} converted prompts`);
			}
			return session;
		} catch (error) {
			if (session) {
				await session.dispose("closed").catch(() => {});
				await server.request("thread/archive", { threadId }).catch(() => {});
			}
			rmSync(path, { force: true });
			throw error;
		}
	}

	async fork(
		source: ManagedSession,
		entryId: string,
		position: "before" | "at",
		options: ManagedSessionOptions,
	): Promise<ForkResult> {
		if (!(source instanceof CodexSession)) throw new PierProtocolError("BAD_REQUEST", "Not a Codex session");
		if (source.busy) throw new PierProtocolError("CONFLICT", "Wait for the agent to finish before forking");
		const points = source.forkPoints();
		const index = points.findIndex((p) => p.entryId === entryId);
		const point = points[index];
		if (!point) throw new PierProtocolError("BAD_REQUEST", "Invalid entry ID for forking");
		const lastTurnId = position === "at" ? point.entryId : points[index - 1]?.entryId;
		if (!lastTurnId) {
			const session = await this.create(options);
			return position === "before" ? { session, selectedText: point.text } : { session };
		}
		const workspace = options.workspace();
		const policy = codexPolicy(workspace.policy);
		const server = this.sessionServers.get(source) ?? (await this.serverFor(workspace.path));
		const usage = this.captureTokenUsage(server);
		let session: CodexSession;
		try {
			const generation = this.modelsGeneration;
			const response = await server.request<Json>("thread/fork", {
				threadId: source.id,
				lastTurnId,
				cwd: workspace.path,
				approvalPolicy: policy.approvalPolicy,
				sandbox: policy.sandbox,
				excludeTurns: true,
				...codexContextConfig(options.contextLimit, options.contextWindow),
			});
			const thread = (response.thread ?? {}) as Json;
			const turns = await this.readTurns(server, String(thread.id));
			const tokenUsage = usage.of(String(thread.id));
			session = CodexSession.start(options, this.sessionHost(workspace.path, server), {
				generation,
				thread,
				...(typeof response.model === "string" ? { model: response.model } : {}),
				effort: (response.reasoningEffort as string | null | undefined) ?? null,
				serviceTier: response.serviceTier as string | null | undefined,
				messages: convertTurns(turns),
				subagents: storedSubagents(turns),
				...(tokenUsage ? { tokenUsage } : {}),
			});
		} finally {
			usage.stop();
		}
		return position === "before" ? { session, selectedText: point.text } : { session };
	}

	async setArchived(workspace: WorkspaceInfo, threadId: string, archived: boolean): Promise<string | undefined> {
		const session = this.sessions.get(threadId);
		const server = (session && this.sessionServers.get(session)) ?? (await this.historyServer(workspace));
		const change = async () => {
			const response = await server
				.request<{ thread?: Json }>(archived ? "thread/archive" : "thread/unarchive", { threadId })
				.catch((error) => {
					if (hasActiveWriter(error)) {
						throw new PierProtocolError("CONFLICT", "其他 Codex 客户端正在使用此会话，请先关闭该会话再重试");
					}
					throw error;
				});
			// Archive returns no metadata. A failed path lookup must not undo a successful move.
			const thread =
				response.thread ??
				(
					await server
						.request<{ thread: Json }>("thread/read", { threadId, includeTurns: false })
						.catch(() => undefined)
				)?.thread;
			return typeof thread?.path === "string" ? thread.path : undefined;
		};
		return session ? session.changeArchive(archived, change) : change();
	}

	/** Deletion remains recoverable in Codex, including in Pier's archived list. */
	async deleteStored(workspace: WorkspaceInfo, stored: StoredSession): Promise<boolean> {
		if (!stored.archived) await this.setArchived(workspace, stored.id, true);
		return true;
	}

	/**
	 * The models offered in `cwd`, the default first (see `codexModelList`): Codex's catalog, or what
	 * the configured custom provider lists, and the configured model.
	 */
	async listModels(cwd?: string): Promise<ModelInfo[]> {
		if (!this.executable()) return [];
		const key = cwd ?? "";
		const cached = this.models.get(key);
		if (cached && Date.now() < cached.expires) return cached.list;
		let pending = this.modelsPending.get(key);
		if (!pending) {
			const generation = this.modelsGeneration;
			pending = this.loadModels(cwd, generation)
				.then((entry) => {
					if (generation === this.modelsGeneration) this.rememberModels(key, entry);
					return entry;
				})
				.finally(() => {
					if (this.modelsPending.get(key) === pending) this.modelsPending.delete(key);
				});
			this.modelsPending.set(key, pending);
		}
		return (await pending).list;
	}

	private rememberModels(key: string, entry: ModelsEntry): void {
		this.models.set(key, entry);
		for (const session of this.sessions.values()) {
			if (session.workspacePath === key) session.modelsChanged();
		}
	}

	private async loadModels(cwd: string | undefined, generation: number): Promise<ModelsEntry> {
		const server = await this.serverFor(cwd);
		const config = await this.modelConfig(server, cwd);
		const catalog = await this.catalogModels(server, config.providerId).catch(async (error) => {
			if (!config.providerId) throw error;
			// Older servers or project-only providers can lack a provider-specific catalog.
			// Keep the default descriptions, without advertising another provider’s Ultrafast tier.
			return (await this.catalogModels(server)).map(({ supportsUltrafast: _, ...model }) => model);
		});
		let providerModels: string[] | undefined;
		let ttl = MODELS_TTL_MS;
		if (config.provider) {
			// Expose local descriptions for the resumed model immediately. With zero TTL
			// listModels (including model.set) still waits for the provider's actual list.
			const key = cwd ?? "";
			if (generation === this.modelsGeneration && !this.models.has(key)) {
				this.rememberModels(key, { list: codexModelList(catalog, config), expires: 0, fromProvider: false });
			}
			try {
				providerModels = await fetchProviderModels(config.provider, AbortSignal.timeout(PROVIDER_MODELS_TIMEOUT_MS));
			} catch (error) {
				ttl = MODELS_RETRY_MS;
				this.log(`Codex provider ${config.provider.id} did not list its models: ${errorText(error)}`);
			}
		}
		return {
			list: codexModelList(catalog, config, providerModels),
			expires: Date.now() + ttl,
			fromProvider: !!providerModels?.length,
		};
	}

	/** Codex's own catalog (`model/list`), its default first. */
	private async catalogModels(server: CodexAppServer, modelProvider?: string): Promise<ModelInfo[]> {
		const list: ModelInfo[] = [];
		let cursor: string | null | undefined;
		let defaultId: string | undefined;
		do {
			const page = await server.request<{ data?: Json[]; nextCursor?: string | null }>("model/list", {
				...(modelProvider ? { modelProvider } : {}),
				...(cursor ? { cursor } : {}),
			});
			for (const model of page.data ?? []) {
				if (model.hidden === true) continue;
				const info = toModelInfo(model);
				if (model.isDefault === true) defaultId = info.id;
				list.push(info);
			}
			cursor = page.nextCursor;
		} while (cursor);
		// The default model first: new threads use it unless one is picked.
		list.sort((a, b) => Number(b.id === defaultId) - Number(a.id === defaultId));
		return list;
	}

	/** The model settings Codex applies in `cwd` (none when this Codex cannot report them). */
	private async modelConfig(
		server: CodexAppServer,
		cwd: string | undefined,
	): Promise<CodexModelConfig & { providerId?: string }> {
		try {
			const response = await server.request<{ config?: Json }>("config/read", { ...(cwd ? { cwd } : {}) });
			return {
				...codexModelConfig(response.config, this.options.env ?? process.env),
				providerId: typeof response.config?.model_provider === "string" ? response.config.model_provider : undefined,
			};
		} catch (error) {
			this.log(`Codex config/read failed: ${errorText(error)}`);
			return {};
		}
	}

	/**
	 * The model a new thread in `cwd` runs: the one Codex started it with, unless the configured
	 * custom provider does not list it (no `model` is configured, so Codex picked its catalog
	 * default); then the provider's first model, which Pier shows as the default.
	 */
	private threadModel(cwd: string, reported: unknown): string | undefined {
		const model = typeof reported === "string" ? reported : undefined;
		const entry = this.models.get(cwd);
		if (!entry?.fromProvider || (model && entry.list.some((m) => m.id === model))) return model;
		return entry.list[0]?.id ?? model;
	}

	private forgetModels(): void {
		this.modelsGeneration++;
		this.models.clear();
		this.modelsPending.clear();
	}

	async newSessionDefaults(cwd: string): Promise<{ model?: ModelInfo; thinkingLevel: ThinkingLevel }> {
		const models = await this.listModels(cwd);
		const model = models[0];
		const levels = model?.thinkingLevels ?? ["off"];
		const thinkingLevel: ThinkingLevel = levels.includes("medium") ? "medium" : (levels.at(-1) ?? "off");
		return model ? { model, thinkingLevel } : { thinkingLevel };
	}

	/** Where Codex reads `config.toml`. */
	configDir(): string {
		return codexHome(this.options.env ?? process.env);
	}

	/**
	 * `config.toml` changed: forget the model list, and restart the shared app server once no
	 * Codex session uses it so providers and profiles are read again.
	 */
	configChanged(): void {
		this.forgetModels();
		for (const [proxy, entry] of this.servers) {
			if (this.inUse(entry.server)) continue;
			clearTimeout(entry.timer);
			this.servers.delete(proxy);
			void entry.server.close();
		}
	}

	async dispose(): Promise<void> {
		const closing = [...this.servers.values()].map(({ timer, server }) => {
			clearTimeout(timer);
			return server.close();
		});
		this.servers.clear();
		this.sessionServers.clear();
		await Promise.all(closing);
	}
}
