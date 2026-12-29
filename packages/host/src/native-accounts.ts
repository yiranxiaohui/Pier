import { execFile } from "node:child_process";
import { homedir } from "node:os";
import {
	type AgentRuntimeId,
	accountEnvKeys,
	accountProxyEnv,
	claudeProxyArgs,
	type NativeAccount,
	type NativeAgentRuntime,
	type NativeLoginStatus,
	type ParsedMethodParams,
	PierProtocolError,
} from "@pier/protocol";
import type { ConfigStore } from "./config.ts";
import type { AgentRuntime } from "./runtimes/types.ts";
import type { XraySources } from "./xray/sources.ts";

export function nativeRuntime(id: AgentRuntimeId): id is NativeAgentRuntime {
	return id === "codex" || id === "claude-code";
}

export function profileEnv(runtime: NativeAgentRuntime, directory: string, base = process.env): NodeJS.ProcessEnv {
	const env = { ...base };
	const home = runtime === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
	const keys = new Set([...accountEnvKeys(runtime), home]);
	for (const key of Object.keys(env))
		if (keys.has(process.platform === "win32" ? key.toUpperCase() : key)) delete env[key];
	env[home] = directory;
	return env;
}

export function loginOptions(runtime: NativeAgentRuntime, account: NativeAccount) {
	const env = account.directory ? profileEnv(runtime, account.directory) : { ...process.env };
	if (account.proxy) Object.assign(env, accountProxyEnv(account.proxy));
	return { env, cwd: account.directory ?? homedir(), windowsHide: true };
}

/** Let the vendor CLI read its own credentials. Never return/log raw output, including on errors. */
export function loginStatus(
	runtime: NativeAgentRuntime,
	executable: string,
	account: NativeAccount,
): Promise<NativeLoginStatus> {
	return new Promise((resolveStatus) => {
		const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
		execFile(
			executable,
			runtime === "codex"
				? ["login", "status"]
				: [...claudeProxyArgs(account.proxy, shell), "auth", "status", "--json"],
			{
				...loginOptions(runtime, account),
				timeout: 10000,
				shell,
			},
			(error, stdout, stderr) => {
				if (runtime === "codex") {
					const output = `${stdout}\n${stderr}`;
					if (/not logged in/i.test(output)) return resolveStatus("signed-out");
					if (!error && /logged in.*chatgpt/i.test(output)) return resolveStatus("official");
					if (!error && /logged in.*api key/i.test(output)) return resolveStatus("other");
				} else {
					try {
						const info = JSON.parse(stdout);
						if (info.loggedIn === false) return resolveStatus("signed-out");
						if (!error && info.loggedIn === true && typeof info.authMethod === "string")
							return resolveStatus(["claude.ai", "oauth_token"].includes(info.authMethod) ? "official" : "other");
					} catch {
						/* unsupported CLI */
					}
				}
				resolveStatus("unknown");
			},
		);
	});
}

/** Runtime instances and CLI processes are never shared across account directories, even with identical proxies. */
export class NativeAccounts {
	private readonly instances = new Map<string, AgentRuntime>();
	private readonly opening = new Map<string, number>();
	constructor(
		private readonly config: ConfigStore,
		private readonly proxies: XraySources,
		private readonly make: (id: NativeAgentRuntime, directory: string, proxy: () => string | undefined) => AgentRuntime,
	) {}

	list(id: NativeAgentRuntime): NativeAccount[] {
		return this.config.nativeAccounts(id).map((a) => ({ ...a, ...this.proxies.describe(a.proxy) }));
	}

	get(id: NativeAgentRuntime, accountId?: string) {
		const account = this.config
			.nativeAccounts(id)
			.find((a) => (accountId === undefined ? a.isDefault : a.id === accountId));
		if (!account) throw new PierProtocolError("NOT_FOUND", "该账号已移除，请重新选择");
		return account;
	}

	forLogin(id: NativeAgentRuntime, accountId: string) {
		const account = this.get(id, accountId);
		return { ...account, proxy: this.proxies.resolve(account.proxy) };
	}

	runtime(base: AgentRuntime, accountId?: string): AgentRuntime {
		if (!nativeRuntime(base.id)) {
			if (accountId) throw new PierProtocolError("BAD_REQUEST", "此 Agent 不支持账号选择");
			return base;
		}
		const runtime = base.id;
		const account = this.get(runtime, accountId);
		if (!account.directory) return base;
		let instance = this.instances.get(account.id);
		if (!instance) {
			instance = Object.assign(
				this.make(runtime, account.directory, () => this.proxies.resolve(this.get(runtime, account.id).proxy)),
				{ accountId: account.id },
			);
			this.instances.set(account.id, instance);
		}
		return instance;
	}

	all(base: AgentRuntime) {
		if (!nativeRuntime(base.id)) return [base];
		return this.list(base.id).map((a) => this.runtime(base, a.id));
	}

	/** Keep a directory registered until an asynchronous create/open finishes. */
	async whileOpening<T>(runtime: AgentRuntime, run: () => Promise<T>): Promise<T> {
		const key = runtime.accountId;
		if (!key) return run();
		if (this.instances.get(key) !== runtime) throw new PierProtocolError("NOT_FOUND", "账号已移除");
		this.opening.set(key, (this.opening.get(key) ?? 0) + 1);
		try {
			return await run();
		} finally {
			const remaining = (this.opening.get(key) ?? 1) - 1;
			if (remaining) this.opening.set(key, remaining);
			else this.opening.delete(key);
		}
	}

	update({ runtime, change }: ParsedMethodParams<"runtime.updateAccount">, inUse: (id: string) => boolean) {
		if (change.action === "remove" && (this.opening.has(change.id) || inUse(change.id)))
			throw new PierProtocolError("CONFLICT", "请先关闭使用该账号的会话，再移除账号。");
		this.config.updateAccount(runtime, change);
		if (change.action === "remove") {
			const old = this.instances.get(change.id);
			this.instances.delete(change.id);
			void old?.dispose().catch(() => {});
		} else if (change.action === "edit") this.instances.get(change.id)?.configChanged?.();
		return this.list(runtime);
	}

	changed(runtime: AgentRuntimeId, installed = false) {
		for (const instance of this.instances.values())
			if (instance.id === runtime) {
				if (installed) instance.installationChanged?.();
				else instance.configChanged?.();
			}
	}

	async dispose() {
		await Promise.allSettled([...this.instances.values()].map((r) => r.dispose()));
		this.instances.clear();
	}
}
