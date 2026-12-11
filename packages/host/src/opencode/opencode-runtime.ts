import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { OpencodeClient, Session } from "@opencode-ai/sdk/v2/client";
import { type AgentRuntimeInfo, type ModelInfo, PierProtocolError, type WorkspaceInfo } from "@pier/protocol";
import type { ManagedSessionOptions } from "../managed-session.ts";
import type { ImportConversation } from "../native-handoff/conversation.ts";
import { opencodeExport } from "../native-handoff/opencode.ts";
import { findExecutable, probeVersion } from "../runtimes/executable.ts";
import type { AgentRuntime, StoredSession, UsageRecord } from "../runtimes/types.ts";
import { opencodePaths } from "./installer.ts";
import { OPENCODE_CAPABILITIES, OpenCodeSession } from "./opencode-session.ts";
import { OpenCodeServer } from "./server.ts";
import { opencodeSessionUsage } from "./usage.ts";

export interface OpenCodeRuntimeOptions {
	executable?: string;
	env?: NodeJS.ProcessEnv;
	/** Home of the OpenCode that Pier installs (`~/.opencode/bin`); tests use a temporary one. */
	installationHome?: string;
}

/**
 * Where OpenCode reads its global `opencode.json(c)`: `$XDG_CONFIG_HOME/opencode`, else
 * `~/.config/opencode` (on every platform, as OpenCode resolves it).
 */
export function opencodeConfigDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
	return join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
}

export class OpenCodeRuntime implements AgentRuntime {
	readonly id = "opencode";
	readonly name = "OpenCode";
	readonly capabilities = OPENCODE_CAPABILITIES;
	readonly server: OpenCodeServer;
	private probe?: { executable: string; version: Promise<string | undefined> };
	/** Turns running on the shared server; a configuration change waits for them to end. */
	private turns = 0;
	private reloadPending = false;
	/** Usage of stored sessions (1.68), kept while a session's update time stays the same. */
	private readonly usageCache = new Map<string, { modified: number; records: UsageRecord[] }>();

	constructor(private readonly options: OpenCodeRuntimeOptions = {}) {
		this.server = new OpenCodeServer(() => this.executable(), options.env);
	}

	/** `PIER_OPENCODE_PATH`, else `~/.opencode/bin` (where Pier and OpenCode's installer put it), else `PATH`. */
	executable(): string | undefined {
		return findExecutable(
			"opencode",
			this.options.executable ?? process.env.PIER_OPENCODE_PATH,
			opencodePaths(this.options.installationHome).executable,
		);
	}

	async info(refresh = false): Promise<AgentRuntimeInfo> {
		const executable = this.executable();
		const base = { id: this.id, name: this.name, capabilities: this.capabilities };
		if (!executable)
			return {
				...base,
				available: false,
				reason:
					"在「设置 → Agent 配置 → OpenCode」中安装，或在目标电脑的终端安装 OpenCode；也可以设置 PIER_OPENCODE_PATH。",
			};
		if (refresh || this.probe?.executable !== executable)
			this.probe = { executable, version: probeVersion(executable) };
		const version = await this.probe.version;
		return { ...base, available: true, executable, ...(version ? { version } : {}) };
	}

	async listSessions(workspace: WorkspaceInfo): Promise<StoredSession[]> {
		if (!this.executable()) return [];
		const client = await this.server.client();
		const { data } = await client.session.list(
			{ directory: workspace.path, scope: "project", roots: true, limit: 1000 },
			{ throwOnError: true },
		);
		return data
			.filter((s) => !s.parentID && !s.time.archived && resolve(s.directory) === resolve(workspace.path))
			.map((s) => ({
				id: s.id,
				cwd: s.directory,
				name: s.title,
				created: new Date(s.time.created),
				modified: new Date(s.time.updated),
				messageCount: 0,
				firstMessage: "",
			}));
	}

	/** The session's replies and its subagents' (1.68), from OpenCode's server. */
	async usage(workspace: WorkspaceInfo, stored: StoredSession): Promise<UsageRecord[]> {
		if (!this.executable()) return [];
		const modified = stored.modified.getTime();
		const cached = this.usageCache.get(stored.id);
		if (cached?.modified === modified) return cached.records;
		const records = await opencodeSessionUsage(await this.server.client(), workspace.path, stored.id);
		this.usageCache.set(stored.id, { modified, records });
		return records;
	}

	async listModels(directory = homedir()): Promise<ModelInfo[]> {
		if (!this.executable()) return [];
		const client = await this.server.client();
		const { data } = await client.config.providers({ directory }, { throwOnError: true });
		return data.providers.flatMap((provider) =>
			Object.entries(provider.models).map(([id, m]) => ({
				provider: provider.id,
				...(provider.name && provider.name !== provider.id ? { providerName: provider.name } : {}),
				id,
				name: m.name,
				reasoning: m.capabilities.reasoning,
				input: m.capabilities.input.image ? ["text", "image"] : ["text"],
				contextWindow: m.limit.context,
				thinkingLevels: ["off" as const],
			})),
		);
	}

	/**
	 * OpenCode caches model limits per server/workspace. A turn with a session override gets
	 * a private server over the same native session database. Other turns keep their server.
	 */
	async withWindowClient<T>(
		directory: string,
		model: { providerID: string; modelID: string } | undefined,
		window: number | undefined,
		signal: AbortSignal,
		run: (client: OpencodeClient) => Promise<T>,
	): Promise<T> {
		const shared = await this.server.client();
		if (window === undefined) return run(shared);
		const { data } = await shared.config.providers({ directory }, { throwOnError: true, signal });
		// With an implicit model, OpenCode itself chooses from the configured providers.
		const targets = data.providers.flatMap((p) =>
			Object.entries(p.models)
				.filter(([id]) => !model || (p.id === model.providerID && id === model.modelID))
				.map(([id, m]) => ({ provider: p.id, id, limit: m.limit })),
		);
		if (!targets.length) throw new PierProtocolError("NOT_FOUND", "OpenCode 找不到当前会话的模型");
		const server = this.server.withModelWindows(targets, window);
		try {
			signal.throwIfAborted();
			const client = await server.client();
			const { data: loaded } = await client.config.providers({ directory }, { throwOnError: true, signal });
			if (
				targets.some((t) => loaded.providers.find((p) => p.id === t.provider)?.models[t.id]?.limit.context !== window)
			) {
				throw new PierProtocolError("CONFLICT", "OpenCode 没有采用请求的模型窗口，请检查工作区和托管配置");
			}
			return await run(client);
		} finally {
			await server.close();
		}
	}

	async newSessionDefaults(directory: string, models?: ModelInfo[]) {
		if (!this.executable()) return { thinkingLevel: "off" as const };
		const client = await this.server.client();
		const [catalog, { data: config }] = await Promise.all([
			models ?? this.listModels(directory),
			client.config.get({ directory }, { throwOnError: true }),
		]);
		const model = catalog.find((m) => `${m.provider}/${m.id}` === config.model);
		return { ...(model ? { model } : {}), thinkingLevel: "off" as const };
	}

	async create(options: ManagedSessionOptions): Promise<OpenCodeSession> {
		const client = await this.server.client();
		const directory = options.workspace().path;
		const { data } = await client.session.create({ directory }, { throwOnError: true });
		return new OpenCodeSession(options, this, data, []);
	}

	async open(options: ManagedSessionOptions, stored: StoredSession): Promise<OpenCodeSession> {
		const client = await this.server.client();
		const params = { directory: options.workspace().path, sessionID: stored.id };
		const { data } = await client.session.get(params, { throwOnError: true });
		this.checkDirectory(data, params.directory);
		const { data: messages } = await client.session.messages(params, { throwOnError: true });
		return new OpenCodeSession(options, this, data, messages);
	}

	/**
	 * A new OpenCode session holding the conversation (1.87): OpenCode creates the session, and its
	 * own `opencode import` stores the converted messages, as it does for a file from `opencode export`.
	 */
	async importConversation(options: ManagedSessionOptions, conversation: ImportConversation): Promise<OpenCodeSession> {
		const executable = this.executable();
		if (!executable) throw new PierProtocolError("CONFLICT", "OpenCode is not installed on this computer");
		const directory = options.workspace().path;
		const client = await this.server.client();
		const [defaults, { data: config }, { data: paths }] = await Promise.all([
			this.newSessionDefaults(directory),
			client.config.get({ directory }, { throwOnError: true }),
			client.path.get({ directory }, { throwOnError: true }),
		]);
		if (!defaults.model) throw new Error("OpenCode has no default model for the converted messages");
		const model = { providerID: defaults.model.provider, modelID: defaults.model.id };
		const { data: session } = await client.session.create({ directory }, { throwOnError: true });
		const params = { directory, sessionID: session.id };
		const temporary = mkdtempSync(join(tmpdir(), "pier-opencode-"));
		try {
			const file = join(temporary, "session.json");
			const data = opencodeExport(conversation, {
				session: session as unknown as Record<string, unknown>,
				model,
				agent: config.default_agent ?? "build",
				root: paths.worktree || directory,
			});
			writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
			await new Promise<void>((done, fail) => {
				execFile(
					executable,
					["import", file],
					{
						cwd: directory,
						timeout: 120_000,
						windowsHide: true,
						env: { ...process.env, ...this.options.env },
						shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(executable),
					},
					(error, stdout, stderr) => {
						if (!error) return done();
						const output = `${stdout}\n${stderr}`.trim().split("\n").filter(Boolean).at(-1);
						fail(new Error(`opencode import failed: ${output ?? error.message}`));
					},
				);
			});
			const [{ data: stored }, { data: messages }] = await Promise.all([
				client.session.get(params, { throwOnError: true }),
				client.session.messages(params, { throwOnError: true }),
			]);
			const prompts = messages.filter((m) => m.info.role === "user").length;
			if (prompts < conversation.turns.length) {
				throw new Error(`OpenCode read ${prompts} of the ${conversation.turns.length} converted prompts`);
			}
			return new OpenCodeSession(options, this, stored, messages);
		} catch (error) {
			await client.session.delete(params).catch(() => {});
			throw error;
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	}

	private checkDirectory(session: Session, directory: string): void {
		if (session.parentID || session.time.archived || resolve(session.directory) !== resolve(directory))
			throw new PierProtocolError("NOT_FOUND", "OpenCode session not in workspace");
	}

	async deleteStored(workspace: WorkspaceInfo, stored: StoredSession): Promise<boolean> {
		const client = await this.server.client();
		const params = { directory: workspace.path, sessionID: stored.id };
		this.checkDirectory((await client.session.get(params, { throwOnError: true })).data, workspace.path);
		await client.session.update({ ...params, time: { archived: Date.now() } }, { throwOnError: true });
		return true;
	}

	async fork(): Promise<never> {
		throw new PierProtocolError("UNSUPPORTED", "OpenCode sessions do not support forking in Pier");
	}

	/** Where OpenCode reads its global configuration. */
	configDir(): string {
		return opencodeConfigDir({ ...process.env, ...this.options.env });
	}

	/**
	 * `opencode.json` changed: the shared server keeps the configuration it read, so restart it
	 * (the next request starts a fresh one) once no turn is running on it.
	 */
	configChanged(): void {
		if (this.turns > 0) {
			this.reloadPending = true;
			return;
		}
		this.reloadPending = false;
		void this.server.restart();
	}

	/** Pier installed or updated OpenCode (1.65): probe the version again and restart the server once idle. */
	installationChanged(): void {
		this.probe = undefined;
		this.configChanged();
	}

	/** A session starts a turn on the shared server; call the returned function when it ends. */
	beginTurn(): () => void {
		this.turns++;
		let ended = false;
		return () => {
			if (ended) return;
			ended = true;
			this.turns--;
			if (this.turns === 0 && this.reloadPending) this.configChanged();
		};
	}

	dispose(): Promise<void> {
		return this.server.close();
	}
}
