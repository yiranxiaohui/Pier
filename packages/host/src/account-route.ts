import { createHash } from "node:crypto";
import { type AgentRuntimeInfo, type NativeAgentRuntime, PierProtocolError } from "@pier/protocol";
import { codexModelConfig } from "./codex/provider-models.ts";
import { nativeRuntime } from "./native-accounts.ts";
import type { AgentConfigFiles } from "./runtimes/agent-config.ts";

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Only advertise a concrete user-configured endpoint. Host may also mean a terminal subscription. */
export function accountApi(
	files: AgentConfigFiles,
	runtime: NativeAgentRuntime,
	cwd?: string,
): AgentRuntimeInfo["accountApi"] {
	try {
		const file = files.read(runtime, "user");
		const config = file.settings;
		if (!config || file.error) return;
		if (cwd) {
			for (const scope of files.scopes(runtime)) {
				if (scope === "user") continue;
				const project = files.read(runtime, scope, cwd);
				if (project.error) return;
				const settings = project.settings ?? {};
				const env = object(settings.env);
				if (
					runtime === "codex"
						? [
								"model_provider",
								"model_providers",
								"openai_base_url",
								"profile",
								"profiles",
								"forced_login_method",
							].some((key) => key in settings)
						: settings.apiKeyHelper ||
							Object.keys(env).some((key) => /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN)/i.test(key))
				)
					return;
			}
		}
		let endpoint: string;
		let provider: string;
		if (runtime === "codex") {
			if (config.profile || config.openai_base_url || process.env.OPENAI_BASE_URL) return;
			const custom = codexModelConfig(config, process.env).provider;
			if (!custom || !Object.keys(custom.headers).length) return;
			provider = custom.id;
			endpoint = custom.baseUrl;
		} else {
			const env = object(config.env);
			if (!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) || config.apiKeyHelper) return;
			const effective = { ...process.env, ...env };
			if (
				effective.CLAUDE_CODE_OAUTH_TOKEN ||
				["BEDROCK", "VERTEX", "FOUNDRY"].some((k) => /^(true|yes|1)$/i.test(String(effective[`CLAUDE_CODE_USE_${k}`])))
			)
				return;
			provider = "Claude";
			endpoint = String(effective.ANTHROPIC_BASE_URL || "https://api.anthropic.com");
		}
		const url = new URL(endpoint);
		if (url.username || url.password || !["https:", "http:"].includes(url.protocol)) return;
		// Invalidate consent even when the user replaced a group/token at the same address.
		// Never expose the key, URL path, query or configuration contents to the UI.
		const id = createHash("sha256")
			.update(JSON.stringify([runtime, provider, endpoint, file.modifiedAt]))
			.digest("hex");
		return { id, name: `${provider} · ${url.origin}` };
	} catch {
		return undefined;
	}
}

export function requireAccountApi(
	files: AgentConfigFiles,
	runtime: AgentRuntimeInfo["id"],
	cwd: string,
	accountId: string | undefined,
	expected: string,
) {
	if (
		!nativeRuntime(runtime) ||
		(accountId && accountId !== "host") ||
		accountApi(files, runtime, cwd)?.id !== expected
	)
		throw new PierProtocolError("CONFLICT", "API 配置已变更或工作区有独立配置，请在账号管理中重新确认备用 API。");
}
