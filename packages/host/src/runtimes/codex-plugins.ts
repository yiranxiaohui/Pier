import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { type AgentConfigFile, accountProxyEnv, CodexPluginIdSchema, PierProtocolError } from "@pier/protocol";
import type { CodexRuntime } from "../codex/codex-runtime.ts";
import type { ExtensionTarget } from "../pi/extensions.ts";
import type { AgentConfigFiles } from "./agent-config.ts";
import { runPluginCli } from "./plugin-cli.ts";
import { describePlugin, type InstalledPlugin, isDir } from "./plugin-files.ts";
import { object } from "./resource-files.ts";

/** Only the fields used from Codex's plugin/installed. Never forward marketplace sources or CLI output. */
interface Summary {
	id: string;
	installed: boolean;
	enabled: boolean;
	localVersion?: string | null;
	version?: string | null;
	installPolicy?: string;
	installPolicySource?: string | null;
	disabledReason?: string | null;
	source?: { type: string };
	interface?: { shortDescription?: string | null; developerName?: string | null } | null;
}

interface InstalledResponse {
	marketplaces: Array<{ plugins: Summary[] }>;
	marketplaceLoadErrors?: Array<{ marketplacePath: string }>;
}

function activation(files: AgentConfigFile[], id: string): boolean | undefined {
	for (const file of files) {
		const value = object(object(file.settings?.plugins)[id]).enabled;
		if (typeof value === "boolean") return value;
	}
	return undefined;
}

/** Codex owns the installation registry. Its cache can contain several versions and obsolete files. */
export class CodexPlugins {
	private mutations: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly configs: AgentConfigFiles,
		private readonly runtime: CodexRuntime | undefined,
		private readonly proxy: () => string | undefined,
		private readonly env: NodeJS.ProcessEnv = process.env,
	) {}

	private settings(target?: ExtensionTarget): { files: AgentConfigFile[]; errors: string[] } {
		const files: AgentConfigFile[] = [];
		const errors: string[] = [];
		for (const scope of ["project", "user"] as const) {
			if (scope === "project" && !target) continue;
			try {
				const file = this.configs.read("codex", scope, target?.path);
				if (file.error) errors.push(`无法解析插件设置：${file.path}，请先修复该文件`);
				files.push(file);
			} catch {
				errors.push(`无法读取插件设置：${this.configs.pathFor("codex", scope, target?.path)}`);
			}
		}
		return { files, errors };
	}

	private async installed(target?: ExtensionTarget): Promise<InstalledResponse | undefined> {
		if (!this.runtime?.executable()) return;
		const server = this.runtime.server(this.proxy());
		// A catalogue refresh can block the CLI for minutes. Bound discovery even during initialization.
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				server.request<InstalledResponse>("plugin/installed", target ? { cwds: [target.path] } : {}),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("plugin/installed timed out")), 8_000);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	private directory(id: string, version?: string | null): string | undefined {
		const at = id.indexOf("@");
		const cache = join(this.configs.configDir("codex"), "plugins", "cache");
		const root = join(cache, id.slice(at + 1), id.slice(0, at));
		if (!isDir(root)) return;
		let folder = version;
		if (!folder) {
			const versions = readdirSync(root, { withFileTypes: true }).filter(
				(entry) => entry.isDirectory() && !entry.name.startsWith("."),
			);
			if (versions.length !== 1) return;
			folder = versions[0]?.name;
		}
		if (!folder || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(folder)) return;
		const path = join(root, folder);
		if (!isDir(path)) return;
		const rel = relative(realpathSync(cache), realpathSync(path));
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return path;
	}

	async list(
		target?: ExtensionTarget,
		{ settingsErrors = true } = {},
	): Promise<{ plugins: InstalledPlugin[]; errors: string[] }> {
		const errors: string[] = [];
		let summaries: Summary[] | undefined;
		try {
			const response = await this.installed(target);
			if (!response && settingsErrors)
				errors.push("未找到 Codex，仅显示本地配置中的插件。安装和卸载需要先安装 Codex CLI。");
			if (response) {
				summaries = response.marketplaces.flatMap((m) => m.plugins.filter((p) => p.installed));
				for (const error of response.marketplaceLoadErrors ?? [])
					errors.push(`无法读取 Codex 插件市场：${error.marketplacePath}`);
			}
		} catch {
			if (settingsErrors)
				errors.push("无法从 Codex 读取已安装的插件，仅显示本地配置中有安装副本的插件。请检查 Codex 版本和连接。");
		}
		const { files, errors: configErrors } = this.settings(target);
		if (settingsErrors) errors.push(...configErrors);
		const fallback = !summaries;
		if (!summaries) {
			// Offline / older Codex: require both a configuration entry and an unambiguous local copy.
			const ids = new Set(files.flatMap((f) => Object.keys(object(f.settings?.plugins))));
			summaries = [...ids]
				.filter((id) => CodexPluginIdSchema.safeParse(id).success)
				.map((id) => ({
					id,
					installed: true,
					enabled: activation(files, id) ?? activation(files, "_default") ?? true,
				}));
		}
		const plugins: InstalledPlugin[] = [];
		const seen = new Set<string>();
		for (const summary of summaries) {
			const { id } = summary;
			if (!CodexPluginIdSchema.safeParse(id).success || seen.has(id)) continue;
			seen.add(id);
			try {
				const path = this.directory(id, summary.localVersion);
				if (!path && fallback) continue;
				const managed = Boolean(
					summary.disabledReason ||
						summary.installPolicy === "NOT_AVAILABLE" ||
						summary.installPolicySource ||
						(summary.source?.type === "remote" && summary.installPolicy === "INSTALLED_BY_DEFAULT"),
				);
				const enabled = managed ? summary.enabled : (activation(files, id) ?? summary.enabled);
				const plugin = describePlugin(
					{
						runtime: "codex",
						id,
						path: path ?? "",
						scope: "user",
						enabled,
						managed,
						version: summary.localVersion ?? summary.version ?? (path ? basename(path) : undefined),
					},
					errors,
				);
				plugin.description ||= summary.interface?.shortDescription ?? "";
				if (!plugin.author && summary.interface?.developerName) plugin.author = summary.interface.developerName;
				if (managed)
					plugin.readOnlyReason =
						summary.installPolicySource === "IMPLICIT_CANONICAL_APP" ? "由 Codex 自动管理" : "由工作区管理";
				else if (fallback && path && existsSync(join(path, "..", ".codex-remote-plugin-install.json")))
					plugin.readOnlyReason = "无法确认远程插件的管理权限";
				for (const server of plugin.mcpServers) {
					for (const file of files) {
						const settings = object(file.settings?.plugins);
						const key = object(settings[id]).mcp_servers ?? object(settings[plugin.name]).mcp_servers;
						const value = object(object(key)[server.name]).enabled;
						if (typeof value === "boolean") {
							server.enabled = value;
							break;
						}
					}
				}
				plugins.push(plugin);
			} catch {
				errors.push(`无法读取 Codex 插件 ${id} 的安装目录`);
			}
		}
		plugins.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
		return { plugins, errors };
	}

	/** Serialize CLI and TOML edits to this CODEX_HOME. */
	private change<T>(fn: () => Promise<T>): Promise<T> {
		const job = this.mutations.then(fn);
		this.mutations = job.catch(() => undefined);
		return job;
	}

	private checkSettings(target?: ExtensionTarget): void {
		const [error] = this.settings(target).errors;
		if (error) throw new PierProtocolError("CONFLICT", error);
	}

	private async require(id: string, target?: ExtensionTarget): Promise<void> {
		if (!CodexPluginIdSchema.safeParse(id).success) throw new PierProtocolError("BAD_REQUEST", "无效的 Codex 插件 ID");
		const plugin = (await this.list(target)).plugins.find((p) => p.id === id);
		this.checkSettings(target);
		if (!plugin) throw new PierProtocolError("NOT_FOUND", "插件不存在，请刷新列表");
		if (plugin.readOnlyReason) throw new PierProtocolError("CONFLICT", plugin.readOnlyReason);
	}

	setEnabled(id: string, enabled: boolean, target?: ExtensionTarget): Promise<{ changed: boolean }> {
		return this.change(async () => {
			await this.require(id, target);
			const { changed } = this.configs.update("codex", target ? "project" : "user", target?.path, [
				{ path: ["plugins", id, "enabled"], value: enabled },
			]);
			return { changed };
		});
	}

	install(id: string): Promise<void> {
		return this.change(async () => {
			this.checkSettings();
			if ((await this.list()).plugins.some((p) => p.id === id))
				throw new PierProtocolError("CONFLICT", "插件已安装，请刷新列表");
			await this.run("add", id);
		});
	}

	uninstall(id: string, keepData: boolean, target?: ExtensionTarget): Promise<void> {
		return this.change(async () => {
			if (keepData || target) throw new PierProtocolError("BAD_REQUEST", "Codex 仅支持全局卸载，无法指定保留数据");
			await this.require(id);
			await this.run("remove", id);
		});
	}

	private async run(action: "add" | "remove", id: string): Promise<void> {
		if (!CodexPluginIdSchema.safeParse(id).success)
			throw new PierProtocolError("BAD_REQUEST", "请使用 插件名@市场名 格式");
		const executable = this.runtime?.executable();
		if (!executable)
			throw new PierProtocolError(
				"CONFLICT",
				"未找到 Codex，请在「设置 → Agent 配置 → Codex」中安装，或设置 PIER_CODEX_PATH。",
			);
		const proxy = this.proxy();
		const env = { ...this.env, ...(proxy ? accountProxyEnv(proxy) : {}), CODEX_HOME: this.configs.configDir("codex") };
		const result = await runPluginCli(executable, ["plugin", action, id, "--json"], { cwd: homedir(), env });
		const label = action === "add" ? "安装" : "卸载";
		if (result.timedOut) throw new PierProtocolError("TIMEOUT", `Codex ${label}超时，请刷新插件列表确认结果`);
		if (result.spawnError) throw new PierProtocolError("INTERNAL", "无法启动 Codex，请检查可执行文件和权限");
		if (result.code !== 0) {
			if (/unrecognized subcommand|unexpected argument|unknown option/i.test(result.stderr))
				throw new PierProtocolError("CONFLICT", `当前 Codex 版本不支持插件${label}，请先更新 Codex`);
			throw new PierProtocolError("CONFLICT", `Codex 未能${label} ${id}，请检查插件市场、登录状态和安装权限。`);
		}
		let response: unknown;
		try {
			response = JSON.parse(result.stdout);
		} catch {
			/* Check the ID below. */
		}
		if (object(response).pluginId !== id)
			throw new PierProtocolError("INTERNAL", `无法确认 Codex 的${label}结果，请刷新插件列表`);
	}
}
