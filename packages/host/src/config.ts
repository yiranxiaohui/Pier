import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import {
	AccountProxySettingSchema,
	type AgentInstallRuntime,
	AgentInstallSourceSchema,
	type ApprovalPolicy,
	ApprovalPolicySchema,
	type NativeAccount,
	type NativeAgentRuntime,
	NativeAgentRuntimeSchema,
	type ParsedMethodParams,
	PierProtocolError,
	PROGRESS_STEPS_DEFAULT,
	PROGRESS_STEPS_MAX,
	PROGRESS_STEPS_MIN,
	type ProgressSettings,
	type WorkspaceInfo,
} from "@pier/protocol";
import { z } from "zod";

function isNativeRuntime(runtime: AgentInstallRuntime): runtime is NativeAgentRuntime {
	return NativeAgentRuntimeSchema.safeParse(runtime).success;
}

const WorkspaceSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	path: z.string().min(1),
	policy: ApprovalPolicySchema,
	addedAt: z.string(),
});

/** Default TCP port of the remote (LAN) listener. */
export const DEFAULT_REMOTE_PORT = 7433;

const RelayConfigSchema = z.object({
	enabled: z.boolean(),
	/** Normalized `ws://` / `wss://` URL (empty until set). */
	url: z.string(),
	/** Access token for relays in private mode. */
	token: z.string().optional(),
});
export type RelayConfig = z.infer<typeof RelayConfigSchema>;

const RemoteConfigSchema = z.object({
	enabled: z.boolean(),
	port: z.number().int().min(1).max(65535),
	/** Added in 0.3: register with a Pier Relay so devices can connect from anywhere. */
	relay: RelayConfigSchema.optional(),
	/** Added in 0.3: let relayed connections move to a peer-to-peer path (default on). */
	p2p: z.boolean().optional(),
});
export type RemoteConfig = z.infer<typeof RemoteConfigSchema>;

/** Background updates of one agent: on or off, and the route of its last manual installation. */
const AgentUpdateSchema = z.object({ enabled: z.boolean(), source: AgentInstallSourceSchema });
export type AgentUpdateSettings = z.infer<typeof AgentUpdateSchema>;

export const PierConfigSchema = z.object({
	version: z.literal(1),
	hostId: z.string().min(1),
	hostName: z.string().min(1),
	defaultPolicy: ApprovalPolicySchema,
	workspaces: z.array(WorkspaceSchema),
	/** Added in 0.2; absent in older files means remote access off. */
	remote: RemoteConfigSchema.optional(),
	nativeAccounts: z
		.array(
			z.object({
				id: z.uuid(),
				runtime: NativeAgentRuntimeSchema,
				name: z.string().trim().min(1).max(48),
				proxy: AccountProxySettingSchema.optional(),
				isDefault: z.boolean(),
			}),
		)
		.optional(),
	accountProxies: z.partialRecord(NativeAgentRuntimeSchema, AccountProxySettingSchema).optional(),
	agentUpdates: z.partialRecord(NativeAgentRuntimeSchema, AgentUpdateSchema).optional(),
	/**
	 * pi and OpenCode (0.3.13). Hosts before it reject other keys in `agentUpdates` and would not
	 * start after a downgrade, so these live apart, under keys any later agent can join.
	 */
	otherAgentUpdates: z.record(z.string(), AgentUpdateSchema).optional(),
	/** Predict the user's next prompt after each reply (0.3.16, `suggestions.set`); absent means off. */
	promptSuggestions: z.boolean().optional(),
	/** Progress updates every few agent steps (`progress.set`, 1.78); absent means off, every 10 steps. */
	progressUpdates: z
		.object({
			enabled: z.boolean().optional(),
			everySteps: z.number().int().min(PROGRESS_STEPS_MIN).max(PROGRESS_STEPS_MAX).optional(),
		})
		.optional(),
});

export type PierConfig = z.infer<typeof PierConfigSchema>;

export function createDefaultConfig(): PierConfig {
	return {
		version: 1,
		hostId: randomUUID(),
		hostName: hostname() || "pier-host",
		defaultPolicy: "smart",
		workspaces: [],
	};
}

/** Write a file atomically with owner-only permissions. */
export function writePrivateFile(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, content, { mode: 0o600 });
	renameSync(tmp, path);
	try {
		chmodSync(path, 0o600);
	} catch {
		// Best effort on platforms without POSIX permissions.
	}
}

/** Persistent Pier configuration in `~/.pier/config.json`. */
export class ConfigStore {
	private config: PierConfig;

	constructor(private readonly path: string) {
		this.config = this.load();
	}

	private load(): PierConfig {
		if (!existsSync(this.path)) {
			const config = createDefaultConfig();
			writePrivateFile(this.path, `${JSON.stringify(config, null, 2)}\n`);
			return config;
		}
		const raw = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
		const parsed = PierConfigSchema.safeParse(raw);
		if (!parsed.success) {
			throw new Error(`Invalid Pier config at ${this.path}: ${parsed.error.message}`);
		}
		return parsed.data;
	}

	private save(config = this.config): void {
		writePrivateFile(this.path, `${JSON.stringify(config, null, 2)}\n`);
		this.config = config;
	}

	get hostId(): string {
		return this.config.hostId;
	}

	get hostName(): string {
		return this.config.hostName;
	}

	get defaultPolicy(): ApprovalPolicy {
		return this.config.defaultPolicy;
	}

	private accountDirectory(runtime: NativeAgentRuntime, id: string) {
		return resolve(dirname(this.path), "accounts", runtime, id);
	}

	nativeAccounts(runtime: NativeAgentRuntime): NativeAccount[] {
		const profiles = (this.config.nativeAccounts ?? []).filter((a) => a.runtime === runtime);
		return [
			{
				id: "host",
				name: "主机配置",
				isDefault: !profiles.some((a) => a.isDefault),
				proxy: this.accountProxy(runtime),
			},
			...profiles.map(({ id, name, isDefault, proxy }) => ({
				id,
				name,
				isDefault,
				proxy,
				directory: this.accountDirectory(runtime, id),
			})),
		];
	}

	updateAccount(runtime: NativeAgentRuntime, change: ParsedMethodParams<"runtime.updateAccount">["change"]): void {
		const accounts = this.nativeAccounts(runtime);
		if ("id" in change && !accounts.some((a) => a.id === change.id))
			throw new PierProtocolError("NOT_FOUND", "该账号已移除，请重新选择");
		if (
			"name" in change &&
			accounts.some((a) => a.name === change.name && (change.action === "create" || a.id !== change.id))
		)
			throw new PierProtocolError("CONFLICT", "该名称已被使用，请换一个账号名称");
		let profiles = (this.config.nativeAccounts ?? []).map((a) => ({ ...a }));
		switch (change.action) {
			case "create": {
				const id = randomUUID();
				mkdirSync(this.accountDirectory(runtime, id), { recursive: true, mode: 0o700 });
				profiles.push({ id, runtime, name: change.name, proxy: change.proxy, isDefault: false });
				break;
			}
			case "default":
				for (const a of profiles) if (a.runtime === runtime) a.isDefault = a.id === change.id;
				break;
			case "edit":
				for (const a of profiles)
					if (a.runtime === runtime && a.id === change.id) {
						a.name = change.name;
						a.proxy = change.proxy ?? undefined;
					}
				break;
			case "remove":
				profiles = profiles.filter((a) => a.runtime !== runtime || a.id !== change.id);
		}
		this.save({ ...this.config, nativeAccounts: profiles });
	}

	accountProxy(runtime: AgentInstallRuntime): string | undefined {
		return isNativeRuntime(runtime) ? this.config.accountProxies?.[runtime] : undefined;
	}

	setAccountProxy(runtime: NativeAgentRuntime, proxy: string | null): void {
		const accountProxies = { ...this.config.accountProxies };
		if (proxy === null) delete accountProxies[runtime];
		else accountProxies[runtime] = AccountProxySettingSchema.parse(proxy);
		this.save({ ...this.config, accountProxies });
	}

	/** On by default, from the official route until a manual installation picks another. */
	agentUpdate(runtime: AgentInstallRuntime): AgentUpdateSettings {
		const stored = isNativeRuntime(runtime)
			? this.config.agentUpdates?.[runtime]
			: this.config.otherAgentUpdates?.[runtime];
		return stored ?? { enabled: true, source: "official" };
	}

	setAgentUpdate(runtime: AgentInstallRuntime, patch: Partial<AgentUpdateSettings>): void {
		const previous = this.agentUpdate(runtime);
		const next = { ...previous, ...patch };
		if (next.enabled === previous.enabled && next.source === previous.source) return;
		this.save(
			isNativeRuntime(runtime)
				? { ...this.config, agentUpdates: { ...this.config.agentUpdates, [runtime]: next } }
				: { ...this.config, otherAgentUpdates: { ...this.config.otherAgentUpdates, [runtime]: next } },
		);
	}

	/** Whether sessions predict the user's next prompt (`suggestions.set`); off by default. */
	get promptSuggestions(): boolean {
		return this.config.promptSuggestions === true;
	}

	setPromptSuggestions(enabled: boolean): void {
		if (enabled === this.promptSuggestions) return;
		this.save({ ...this.config, promptSuggestions: enabled });
	}

	/** Whether and how often sessions write progress updates (`progress.set`); off by default. */
	get progressUpdates(): ProgressSettings {
		const stored = this.config.progressUpdates;
		return { enabled: stored?.enabled === true, everySteps: stored?.everySteps ?? PROGRESS_STEPS_DEFAULT };
	}

	setProgressUpdates(patch: Partial<ProgressSettings>): ProgressSettings {
		const previous = this.progressUpdates;
		const next = { ...previous, ...patch };
		if (next.enabled !== previous.enabled || next.everySteps !== previous.everySteps) {
			this.save({ ...this.config, progressUpdates: next });
		}
		return next;
	}

	get remote(): RemoteConfig {
		return { enabled: false, port: DEFAULT_REMOTE_PORT, ...this.config.remote };
	}

	setRemote(patch: Partial<RemoteConfig>): RemoteConfig {
		this.config.remote = { ...this.remote, ...patch };
		this.save();
		return this.remote;
	}

	listWorkspaces(): WorkspaceInfo[] {
		return this.config.workspaces.map((w) => ({ ...w }));
	}

	getWorkspace(id: string): WorkspaceInfo | undefined {
		const workspace = this.config.workspaces.find((w) => w.id === id);
		return workspace ? { ...workspace } : undefined;
	}

	findWorkspaceByPath(path: string): WorkspaceInfo | undefined {
		const workspace = this.config.workspaces.find((w) => w.path === path);
		return workspace ? { ...workspace } : undefined;
	}

	addWorkspace(input: { path: string; name: string; policy?: ApprovalPolicy }): WorkspaceInfo {
		const existing = this.findWorkspaceByPath(input.path);
		if (existing) return existing;
		const workspace: WorkspaceInfo = {
			id: randomUUID(),
			name: input.name,
			path: input.path,
			policy: input.policy ?? this.config.defaultPolicy,
			addedAt: new Date().toISOString(),
		};
		this.config.workspaces.push(workspace);
		this.save();
		return { ...workspace };
	}

	removeWorkspace(id: string): boolean {
		const before = this.config.workspaces.length;
		this.config.workspaces = this.config.workspaces.filter((w) => w.id !== id);
		if (this.config.workspaces.length === before) return false;
		this.save();
		return true;
	}

	setWorkspacePolicy(id: string, policy: ApprovalPolicy): WorkspaceInfo | undefined {
		const workspace = this.config.workspaces.find((w) => w.id === id);
		if (!workspace) return undefined;
		workspace.policy = policy;
		this.save();
		return { ...workspace };
	}
}
