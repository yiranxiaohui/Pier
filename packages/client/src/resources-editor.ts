import type { McpServerInfo, PluginInfo, ResourceMethod, ResourceRuntime, ResourceScope } from "@pier/protocol";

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
/**
 * How long a client waits for a resource request: `mcp.test` connects to the server and
 * `plugins.uninstall` runs the `claude` CLI, which the Host allows 60 seconds.
 */
export function resourceRequestTimeoutMs(method: ResourceMethod): number {
	return method === "plugins.uninstall" ? 90_000 : method === "mcp.test" ? 60_000 : 45_000;
}
export const NEW_SKILL_TEXT = "---\nname: my-skill\ndescription: 描述这个技能的用途\n---\n\n在这里编写技能指令。\n";

/** What a Claude Code plugin brings, e.g. "3 个技能 · 1 个 MCP 服务器 · Hooks". */
export function pluginContentsLabel(plugin: Pick<PluginInfo, "contents">): string {
	const { skills, commands, agents, mcpServers, hooks } = plugin.contents;
	const parts = [
		skills ? `${skills} 个技能` : "",
		commands ? `${commands} 个命令` : "",
		agents ? `${agents} 个 Agent` : "",
		mcpServers ? `${mcpServers} 个 MCP 服务器` : "",
		hooks ? "Hooks" : "",
	].filter(Boolean);
	return parts.length ? parts.join(" · ") : "没有技能、命令、Agent、MCP 或 Hooks";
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
