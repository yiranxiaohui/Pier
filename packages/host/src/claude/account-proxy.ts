import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { accountProxyEnv, claudeProxyArgs, PierProtocolError } from "@pier/protocol";
import { type ClaudeUserSettings, readClaudeUserSettings } from "./one-shot.ts";

/** Explicit API configuration takes priority, even with a cached Claude subscription login. */
export function usesClaudeApi(settings: ClaudeUserSettings[], env: NodeJS.ProcessEnv): boolean {
	if (settings.some((s) => s.apiKeyHelper)) return true;
	const effective: NodeJS.ProcessEnv = { ...env };
	for (const layer of settings) {
		for (const [key, value] of Object.entries(layer.env ?? {})) effective[key] = value;
	}
	return Boolean(
		effective.ANTHROPIC_API_KEY ||
			effective.ANTHROPIC_AUTH_TOKEN ||
			effective.ANTHROPIC_BASE_URL ||
			["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some((key) =>
				/^(1|true|yes)$/i.test(effective[key] ?? ""),
			),
	);
}

/** Let the CLI distinguish a stored Console key from a subscription. Never log auth status output. */
export async function claudeAccountProxyEnv(
	executable: string,
	proxy: string | undefined,
	configDir: string,
	cwd?: string,
	accountEnv?: NodeJS.ProcessEnv,
): Promise<Record<string, string> | undefined> {
	if (!proxy && !accountEnv) return undefined;
	const settings = [readClaudeUserSettings(configDir)];
	if (cwd) {
		const project = join(cwd, ".claude");
		settings.push(readClaudeUserSettings(project), readClaudeUserSettings(project, "settings.local.json"));
	}
	const env = accountEnv ?? process.env;
	if (usesClaudeApi(settings, env) || (accountEnv && settings.some((s) => s.env?.CLAUDE_CODE_OAUTH_TOKEN))) {
		if (accountEnv)
			throw new PierProtocolError("CONFLICT", "当前项目配置了独立凭据或 API，请选择主机配置或移除项目中的接口设置。");
		return undefined;
	}
	const overrides = proxy ? accountProxyEnv(proxy) : {};
	const login = await new Promise<"subscription" | "signed-out" | "other">((resolve, reject) => {
		const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
		execFile(
			executable,
			[...claudeProxyArgs(proxy, shell), "auth", "status", "--json"],
			{
				cwd: cwd ?? homedir(),
				env: { ...env, CLAUDE_CONFIG_DIR: configDir, ...overrides },
				timeout: 10_000,
				windowsHide: true,
				shell,
			},
			(error, stdout) => {
				try {
					const status = JSON.parse(stdout);
					if (status.loggedIn === false) return resolve("signed-out");
					if (!error && status.loggedIn === true && typeof status.authMethod === "string") {
						return resolve(
							status.authMethod === "claude.ai" || status.authMethod === "oauth_token" ? "subscription" : "other",
						);
					}
				} catch {
					// No reliable route. Do not silently run a subscription session without its proxy.
				}
				reject(new PierProtocolError("CONFLICT", "无法确认 Claude Code 登录方式，请在「账号管理」中检查账号登录状态"));
			},
		);
	});
	if (accountEnv && login !== "subscription")
		throw new PierProtocolError("CONFLICT", "请先在「账号管理」中登录所选 Claude 账号。");
	// Keep the configured route if a host session signs in after this check.
	return login !== "other" && proxy ? overrides : undefined;
}
