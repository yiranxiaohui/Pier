import { homedir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	AgentSession,
	AgentSessionRuntime,
	CreateAgentSessionRuntimeFactory,
	InlineExtension,
	LoadedMcpConfig,
	ModelRuntime,
	SessionInfo,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type ModelInfo, PierProtocolError, type ThinkingLevel } from "@pier/protocol";
import { bunImageScaler, createReadImagesExtension } from "./read-images.ts";
import { PiLoader, type PiSdk, type PiState, piAgentDir } from "./sdk.ts";
import { applyStreamIdleTimeout } from "./stream-idle-timeout.ts";

/** pi's default thinking level when settings name none (`DEFAULT_THINKING_LEVEL`). */
const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

/**
 * How long a deferred load (see `PiEnvironment.deferLoad`) lets other requests go first once
 * something needs pi: importing pi blocks the event loop until it is done, so requests that
 * arrived together with that one (a client's first burst) are answered before it starts.
 */
const DEFERRED_LOAD_YIELD_MS = 50;

export interface PiEnvironmentOptions {
	/** pi agent directory. Defaults to pi's own resolution (`~/.pi/agent` or `PI_CODING_AGENT_DIR`). */
	agentDir?: string;
	/** Where the pi SDK comes from. Defaults to the user's pi installation (see `sdk.ts`). */
	loader?: PiLoader;
	/** Shared model/auth runtime. Defaults to one backed by `<agentDir>/auth.json` and `models.json`. */
	modelRuntime?: ModelRuntime;
	/** models.json edited by Pier's provider settings. Defaults to `<agentDir>/models.json`. Must match the runtime's. */
	modelsPath?: string;
	/** Settings for a cwd. Defaults to pi's file-backed settings (global + project). */
	settingsManager?: (cwd: string) => SettingsManager;
	/** Session storage directory override. Defaults to pi's resolution (env, settings, per-cwd default). */
	sessionDir?: string;
	/** Disable discovery of extensions, skills, prompt templates, themes, and context files (tests). */
	isolated?: boolean;
	/** Resources loaded in addition to (or, when isolated, instead of) the discovered ones (tests). */
	extraResources?: {
		extensions?: InlineExtension[];
		skillPaths?: string[];
		promptTemplatePaths?: string[];
	};
}

export interface RuntimeRequest {
	cwd: string;
	sessionManager: SessionManager;
	/** Extensions injected by Pier (e.g. `pier-approval`). Recreated for every runtime replacement. */
	extensions: () => InlineExtension[];
}

function expandHome(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}

/**
 * Adapter over the pi SDK. All direct SDK calls for session storage, runtime creation,
 * and models live here so SDK changes are contained.
 *
 * The SDK comes from the user's pi installation and may be missing: the agent directory and
 * the files in it are always available, everything else needs `ready()` (or a loaded pi) and
 * throws a `CONFLICT` error that says how to install pi otherwise.
 */
export class PiEnvironment {
	readonly agentDir: string;
	readonly modelsPath: string;
	readonly loader: PiLoader;
	private readonly options: PiEnvironmentOptions;
	private mcpConfig: ((cwd: string) => LoadedMcpConfig) | undefined;
	private runtime: ModelRuntime | undefined;
	private readying: Promise<PiSdk> | undefined;
	/** Why pi's model runtime could not be created, after pi itself loaded. */
	private runtimeError: string | undefined;
	private readonly loadedListeners = new Set<(sdk: PiSdk) => void>();
	/** A load waiting to start (see `deferLoad`); `timer` loads pi unasked. */
	private deferral: { timer: ReturnType<typeof setTimeout> | undefined; cancelled?: boolean } | undefined;
	private readonly deferralListeners = new Set<(loaded: boolean) => void>();

	setMcpConfig(load: (cwd: string) => LoadedMcpConfig): void {
		this.mcpConfig = load;
	}

	private constructor(options: PiEnvironmentOptions, agentDir: string, loader: PiLoader) {
		this.options = options;
		this.agentDir = agentDir;
		this.modelsPath = options.modelsPath ?? join(agentDir, "models.json");
		this.loader = loader;
	}

	/** An environment; pi is loaded right away when it is installed (failures are reported later). */
	static async create(options: PiEnvironmentOptions = {}): Promise<PiEnvironment> {
		const env = PiEnvironment.unloaded(options);
		await env.ready().catch(() => undefined);
		return env;
	}

	/** An environment that has not loaded pi yet: `ready()` or `deferLoad()` loads it. */
	static unloaded(options: PiEnvironmentOptions = {}): PiEnvironment {
		return new PiEnvironment(options, options.agentDir ?? piAgentDir(), options.loader ?? new PiLoader());
	}

	/**
	 * Load pi in `delayMs`, or as soon as something needs it (`ready()`), instead of now. Importing
	 * pi reads its ~1,500 files and blocks the event loop meanwhile: seconds on Windows when the
	 * virus scanner has not seen them yet. The Host starts listening first and answers what needs no
	 * pi. No-op when pi is loaded, loading or not installed.
	 */
	deferLoad(delayMs: number): void {
		if (this.loaded || this.readying || this.deferral) return;
		const state = this.loader.state();
		if (state.location.state !== "found" || state.reason) return;
		const deferral: NonNullable<PiEnvironment["deferral"]> = { timer: undefined };
		deferral.timer = setTimeout(() => {
			// Nothing is waiting for it: no need to let requests go first.
			deferral.timer = undefined;
			void this.ready().catch(() => undefined);
		}, delayMs);
		deferral.timer.unref?.();
		this.deferral = deferral;
	}

	/** Drop a load that has not started yet (see `deferLoad`), e.g. when the Host shuts down. */
	cancelDeferredLoad(): void {
		const deferral = this.deferral;
		if (!deferral) return;
		if (deferral.timer) clearTimeout(deferral.timer);
		deferral.timer = undefined;
		deferral.cancelled = true;
		if (!this.readying) this.deferral = undefined;
	}

	/** Call `listener` when a deferred load (see `deferLoad`) ends, with whether pi loaded. */
	onDeferredLoadEnded(listener: (loaded: boolean) => void): () => void {
		this.deferralListeners.add(listener);
		return () => this.deferralListeners.delete(listener);
	}

	/** pi is installed and being loaded, or waits to be (see `deferLoad`). */
	get loading(): boolean {
		return !this.loaded && (this.deferral !== undefined || this.readying !== undefined);
	}

	/** Call `listener` when pi gets loaded after start-up (e.g. installed while the Host runs). */
	onLoaded(listener: (sdk: PiSdk) => void): () => void {
		this.loadedListeners.add(listener);
		return () => this.loadedListeners.delete(listener);
	}

	/** Load pi (once) and its model runtime. Throws when pi is not installed or cannot be used. */
	ready(): Promise<PiSdk> {
		const sdk = this.loader.loaded;
		if (sdk && this.runtime) return Promise.resolve(sdk);
		this.readying ??= (async () => {
			const deferral = this.deferral;
			if (deferral?.timer) {
				clearTimeout(deferral.timer);
				deferral.timer = undefined;
				await new Promise((resolve) => setTimeout(resolve, DEFERRED_LOAD_YIELD_MS));
			}
			if (deferral?.cancelled) throw new PierProtocolError("CONFLICT", "Pier Host 正在退出");
			const loaded = await this.loader.load();
			if (!this.runtime) {
				try {
					const runtime =
						this.options.modelRuntime ??
						(await loaded.agent.ModelRuntime.create({
							authPath: join(this.agentDir, "auth.json"),
							modelsPath: this.modelsPath,
						}));
					// pi's CLI times out responses that stop sending; Pier runs pi's SDK, so it does that itself.
					applyStreamIdleTimeout(runtime);
					this.runtime = runtime;
					this.runtimeError = undefined;
				} catch (error) {
					this.runtimeError = `pi ${loaded.version} 无法读取模型与凭据：${error instanceof Error ? error.message : String(error)}`;
					throw new PierProtocolError("CONFLICT", this.runtimeError);
				}
				for (const listener of this.loadedListeners) {
					try {
						listener(loaded);
					} catch {
						// Listeners must not break loading.
					}
				}
			}
			return loaded;
		})().finally(() => {
			this.readying = undefined;
			if (!this.deferral) return;
			this.deferral = undefined;
			for (const listener of this.deferralListeners) {
				try {
					listener(this.loaded);
				} catch {
					// Listeners must not break loading.
				}
			}
		});
		return this.readying;
	}

	/** True once pi and its model runtime are loaded. */
	get loaded(): boolean {
		return this.loader.loaded !== undefined && this.runtime !== undefined;
	}

	/** The version of the loaded pi. */
	get version(): string | undefined {
		return this.loaded ? this.loader.loaded?.version : undefined;
	}

	/** The loaded pi SDK; throws when pi has not been loaded (see `ready()`). */
	sdk(): PiSdk {
		const sdk = this.loader.loaded;
		if (sdk && this.runtime) return sdk;
		throw this.unavailable();
	}

	/** Why pi cannot be used, as a protocol error. */
	unavailable(): Error {
		return new PierProtocolError("CONFLICT", this.state().reason ?? "pi 尚未加载，请稍后重试");
	}

	state(): PiState {
		const state = this.loader.state();
		return state.sdk && !this.runtime && this.runtimeError ? { ...state, reason: this.runtimeError } : state;
	}

	get modelRuntime(): ModelRuntime {
		if (!this.runtime || !this.loader.loaded) throw this.unavailable();
		return this.runtime;
	}

	settingsFor(cwd: string): SettingsManager {
		return this.options.settingsManager?.(cwd) ?? this.sdk().agent.SettingsManager.create(cwd, this.agentDir);
	}

	/** Settings used for global values such as the default model (project settings do not apply). */
	globalSettings(): SettingsManager {
		return this.settingsFor(this.agentDir);
	}

	/** Session directory for a cwd, or undefined to use pi's per-cwd default. */
	sessionDirFor(cwd: string): string | undefined {
		if (this.options.sessionDir) return this.options.sessionDir;
		const env = process.env.PI_CODING_AGENT_SESSION_DIR;
		if (env) return expandHome(env);
		const configured = this.settingsFor(cwd).getSessionDir();
		return configured ? expandHome(configured) : undefined;
	}

	listSessions(cwd: string): Promise<SessionInfo[]> {
		return this.sdk().agent.SessionManager.list(cwd, this.sessionDirFor(cwd));
	}

	findSessionPath(cwd: string, sessionId: string): string | undefined {
		return this.sdk().agent.SessionManager.findById(cwd, sessionId, this.sessionDirFor(cwd));
	}

	newSessionManager(cwd: string): SessionManager {
		return this.sdk().agent.SessionManager.create(cwd, this.sessionDirFor(cwd));
	}

	openSessionManager(path: string, cwd: string): SessionManager {
		return this.sdk().agent.SessionManager.open(path, this.sessionDirFor(cwd));
	}

	/** A session file opened read-only (e.g. a subagent's conversation). */
	readSessionFile(path: string): SessionManager {
		return this.sdk().agent.SessionManager.open(path);
	}

	/**
	 * Create a new session file forked from `session` without replacing it, mirroring
	 * `AgentSessionRuntime.fork()` semantics for `position`.
	 */
	forkSessionManager(
		session: AgentSession,
		entryId: string,
		position: "before" | "at",
	): { sessionManager: SessionManager; selectedText?: string } {
		const entry = session.sessionManager.getEntry(entryId);
		if (!entry) throw new Error("Invalid entry ID for forking");
		let targetLeafId: string | null;
		let selectedText: string | undefined;
		if (position === "at") {
			targetLeafId = entry.id;
		} else {
			if (entry.type !== "message" || entry.message.role !== "user") throw new Error("Invalid entry ID for forking");
			targetLeafId = entry.parentId;
			selectedText = userText(entry.message.content);
		}
		const file = session.sessionFile;
		if (!file || !session.sessionManager.isPersisted()) throw new Error("Only persisted sessions can be forked");
		const cwd = session.sessionManager.getCwd();
		const sessionDir = session.sessionManager.getSessionDir();
		const { SessionManager } = this.sdk().agent;
		if (!targetLeafId) {
			const sessionManager = SessionManager.create(cwd, sessionDir);
			sessionManager.newSession({ parentSession: file });
			return { sessionManager, ...(selectedText === undefined ? {} : { selectedText }) };
		}
		const sessionManager = SessionManager.open(file, sessionDir);
		if (!sessionManager.createBranchedSession(targetLeafId)) throw new Error("Failed to create forked session");
		return { sessionManager, ...(selectedText === undefined ? {} : { selectedText }) };
	}

	async createRuntime(request: RuntimeRequest): Promise<AgentSessionRuntime> {
		const { agent } = await this.ready();
		const {
			createAgentSessionFromServices,
			createAgentSessionRuntime,
			createAgentSessionServices,
			createCodemodeExtension,
			createMcpExtension,
			createToolSearchExtension,
		} = agent;
		const isolated = this.options.isolated === true;
		const extra = this.options.extraResources ?? {};
		const loadMcpConfig = this.mcpConfig;
		const imageScaler = bunImageScaler();
		const factory: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime: this.modelRuntime,
				settingsManager: this.settingsFor(cwd),
				resourceLoaderOptions: {
					extensionFactories: [
						...request.extensions(),
						...(imageScaler ? [createReadImagesExtension(agent, imageScaler)] : []),
						...(loadMcpConfig
							? [
									{
										name: "mcp",
										builtin: true,
										replaceable: true,
										factory: createMcpExtension({
											loadConfig: () => loadMcpConfig(cwd),
											logPath: join(agentDir, "mcp.log"),
										}),
									},
									{
										name: "codemode",
										builtin: true,
										replaceable: true,
										factory: createCodemodeExtension(),
									},
									{ name: "tool-search", builtin: true, replaceable: true, factory: createToolSearchExtension() },
								]
							: []),
						...(extra.extensions ?? []),
					],
					...(extra.skillPaths ? { additionalSkillPaths: extra.skillPaths } : {}),
					...(extra.promptTemplatePaths ? { additionalPromptTemplatePaths: extra.promptTemplatePaths } : {}),
					...(isolated
						? { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true }
						: {}),
				},
			});
			const result = await createAgentSessionFromServices({
				services,
				sessionManager,
				...(sessionStartEvent ? { sessionStartEvent } : {}),
			});
			return { ...result, services, diagnostics: services.diagnostics };
		};
		return createAgentSessionRuntime(factory, {
			cwd: request.cwd,
			agentDir: this.agentDir,
			sessionManager: request.sessionManager,
		});
	}

	async listModels(): Promise<ModelInfo[]> {
		await this.ready();
		const models = await this.modelRuntime.getAvailable();
		return models.map((model) => this.modelInfo(model));
	}

	/** `model` as clients see it, with its provider's display name. */
	modelInfo(model: ModelLike): ModelInfo {
		return toModelInfo(this.sdk(), model, this.modelRuntime.getProvider(model.provider)?.name);
	}

	/**
	 * The model and thinking level a new session in `cwd` starts with, following pi's own
	 * resolution: the configured default model when its provider has credentials, otherwise the
	 * first available model; then the per-model thinking level, the default level, or `medium`,
	 * clamped to what the model supports.
	 */
	newSessionDefaults(cwd: string): { model?: ModelInfo; thinkingLevel: ThinkingLevel } {
		const settings = this.settingsFor(cwd);
		const runtime = this.modelRuntime;
		const provider = settings.getDefaultProvider();
		const modelId = settings.getDefaultModel();
		let model: Model<Api> | undefined;
		if (provider && modelId) {
			const found = runtime.getModel(provider, modelId);
			if (found && runtime.hasConfiguredAuth(found.provider)) model = found;
		}
		model ??= runtime.getAvailableSnapshot()[0];
		if (!model) return { thinkingLevel: "off" };
		const level =
			settings.getModelThinkingLevel(model.provider, model.id) ??
			settings.getDefaultThinkingLevel() ??
			DEFAULT_THINKING_LEVEL;
		return {
			model: this.modelInfo(model),
			thinkingLevel: this.sdk().ai.clampThinkingLevel(model, level === "ultra" ? "max" : level) as ThinkingLevel,
		};
	}
}

function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (part && typeof part === "object" && part.type === "text" ? String(part.text ?? "") : ""))
			.join("");
	}
	return "";
}

interface ModelLike {
	provider: string;
	id: string;
	name?: string;
	reasoning?: boolean;
	input?: readonly string[];
	contextWindow?: number;
	thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
}

export function toModelInfo(sdk: Pick<PiSdk, "ai">, model: ModelLike, providerName?: string): ModelInfo {
	const reasoning = model.reasoning === true;
	return {
		provider: model.provider,
		...(providerName && providerName !== model.provider ? { providerName } : {}),
		id: model.id,
		name: model.name ?? model.id,
		reasoning,
		input: [...(model.input ?? ["text"])],
		...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
		thinkingLevels: sdk.ai.getSupportedThinkingLevels({
			reasoning,
			...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		} as Model<Api>) as ThinkingLevel[],
	};
}
