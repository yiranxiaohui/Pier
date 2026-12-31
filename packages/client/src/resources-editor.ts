import {
	type McpServerInfo,
	type PluginInfo,
	parseProtocolVersion,
	type ResourceMethod,
	type ResourceRuntime,
	type ResourceScope,
} from "@pier/protocol";

export const RESOURCE_RUNTIME_LABEL: Record<ResourceRuntime, string> = {
	pi: "pi",
	"claude-code": "Claude Code",
	codex: "Codex",
	opencode: "OpenCode",
};

export function resourceRuntimes(openCodeSupported: boolean): ResourceRuntime[] {
	return openCodeSupported ? ["pi", "claude-code", "codex", "opencode"] : ["pi", "claude-code", "codex"];
}
export const RESOURCE_SCOPE_LABEL: Record<ResourceScope, string> = {
	user: "全局",
	project: "项目",
	local: "本地（当前项目）",
};
/** Desktop and mobile must agree on Host support and the scope of destructive actions. */
export function pluginActions(runtime: ResourceRuntime, version: string | undefined, workspaceId: string) {
	const protocol = parseProtocolVersion(version ?? "");
	const supports = (minor: number) =>
		Boolean(protocol && (protocol.major > 1 || (protocol.major === 1 && protocol.minor >= minor)));
	const codex = runtime === "codex" && supports(104);
	const claude = runtime === "claude-code" && supports(74);
	return {
		supported: codex || claude,
		install: codex && !workspaceId,
		uninstall: (codex && !workspaceId) || (claude && supports(75)),
	};
}

export function pluginHint(runtime: ResourceRuntime, workspaceId: string): string {
	if (runtime !== "codex") return "在 Claude Code 中使用 /plugin 安装或更新插件。修改后请新建或重新打开会话。";
	return workspaceId
		? "开关只修改当前项目的 .codex/config.toml，Codex 仅加载受信任项目的配置。安装或卸载请切换到「仅全局」。"
		: "全局开关适用于没有单独配置的项目。修改后请新建或重新打开 Codex 会话。";
}

export const CODEX_INSTALL_HINT =
	"输入已配置市场中的插件 ID，例如 demo@my-market。Codex 将在这台电脑上全局安装插件，请确认来源可信。";
export const CODEX_REMOVE_HINT =
	"将在这台电脑上运行 codex plugin remove，移除插件的全局配置和本地缓存。项目中的单独配置会保留。请重新打开 Codex 会话。";

/** Native plugin commands may take 60 seconds in addition to discovering the installation. */
export function resourceRequestTimeoutMs(method: ResourceMethod): number {
	return method === "plugins.install" || method === "plugins.uninstall"
		? 90_000
		: method === "mcp.test"
			? 60_000
			: 45_000;
}
export const NEW_SKILL_TEXT = "---\nname: my-skill\ndescription: 描述这个技能的用途\n---\n\n在这里编写技能指令。\n";

/** What a plugin brings, e.g. "3 个技能 · 1 个 MCP 服务器 · Hooks". */
export function pluginContentsLabel(
	plugin: Pick<PluginInfo, "contents"> & Partial<Pick<PluginInfo, "path" | "runtime">>,
): string {
	if (plugin.runtime === "codex" && !plugin.path) return "暂无本地副本";
	const { skills, commands, agents, mcpServers, hooks } = plugin.contents;
	const parts = [
		skills ? `${skills} 个技能` : "",
		commands ? `${commands} 个命令` : "",
		agents ? `${agents} 个 Agent` : "",
		mcpServers ? `${mcpServers} 个 MCP 服务器` : "",
		hooks ? "Hooks" : "",
	].filter(Boolean);
	return parts.length
		? parts.join(" · ")
		: plugin.runtime === "codex"
			? "未检测到技能、MCP 或 Hooks"
			: "没有技能、命令、Agent、MCP 或 Hooks";
}

export interface McpDraft {
	name: string;
	transport: "stdio" | "http" | "sse" | "inherit";
	command: string;
	url: string;
	args: string;
	env: string;
	headers: string;
	advanced: string;
}

export function mcpDraft(server?: McpServerInfo): McpDraft {
	const config = server?.config ?? {};
	const openCode = server?.runtime === "opencode";
	const command = openCode && Array.isArray(config.command) ? config.command[0] : config.command;
	const args = openCode && Array.isArray(config.command) ? config.command.slice(1) : config.args;
	const advanced = { ...config };
	for (const key of ["type", "command", "url", "args", "env", "headers", "http_headers", "enabled"])
		delete advanced[key];
	if (openCode) delete advanced.environment;
	return {
		name: server?.name ?? "",
		transport:
			(server?.runtime === "pi" || openCode) && !config.command && !config.url
				? "inherit"
				: config.command
					? "stdio"
					: config.type === "sse"
						? "sse"
						: "http",
		command: typeof command === "string" ? command : "",
		url: typeof config.url === "string" ? config.url : "",
		args: Array.isArray(args) ? args.join("\n") : "",
		env: JSON.stringify((openCode ? config.environment : config.env) ?? {}, null, 2),
		headers: JSON.stringify(config.headers ?? config.http_headers ?? {}, null, 2),
		advanced: JSON.stringify(advanced, null, 2),
	};
}

function jsonObject(text: string, label: string, stringsOnly = false): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(text.trim() || "{}");
	} catch {
		throw new Error(`${label}需要有效的 JSON`);
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		(stringsOnly && Object.values(value).some((v) => typeof v !== "string"))
	)
		throw new Error(`${label}需要${stringsOnly ? "字符串键值表" : "JSON 对象"}`);
	return value as Record<string, unknown>;
}

/** Build native config while retaining advanced options the simple form does not expose. */
export function mcpConfig(draft: McpDraft, runtime: ResourceRuntime): Record<string, unknown> {
	const config = jsonObject(draft.advanced, "高级配置");
	for (const key of ["type", "command", "url", "args", "env", "headers", "http_headers", "enabled"]) delete config[key];
	if (runtime === "opencode") delete config.environment;
	if (draft.transport === "inherit") {
		if (runtime !== "pi" && runtime !== "opencode") throw new Error("这个 Agent 不支持继承 MCP 配置");
		return config;
	}
	if (draft.transport === "stdio") {
		if (!draft.command.trim()) throw new Error("请输入启动命令");
		const args = draft.args ? draft.args.split("\n").map((s) => s.replace(/\r$/, "")) : [];
		const env = jsonObject(draft.env, "环境变量", true);
		if (runtime === "opencode") {
			config.type = "local";
			config.command = [draft.command.trim(), ...args];
			if (Object.keys(env).length) config.environment = env;
		} else {
			config.command = draft.command.trim();
			config.args = args;
			if (Object.keys(env).length) config.env = env;
			if (runtime !== "codex") config.type = "stdio";
		}
	} else {
		if (draft.transport === "sse" && runtime !== "claude-code")
			throw new Error("这个 Agent 仅支持 stdio 和 Streamable HTTP");
		if (!draft.url.trim()) throw new Error("请输入服务器 URL");
		config.url = draft.url.trim();
		const headers = jsonObject(draft.headers, "请求头", true);
		if (Object.keys(headers).length) config[runtime === "codex" ? "http_headers" : "headers"] = headers;
		if (runtime !== "codex") config.type = runtime === "opencode" ? "remote" : draft.transport;
	}
	return config;
}
