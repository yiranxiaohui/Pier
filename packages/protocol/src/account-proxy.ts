import { z } from "zod";

/** Used in a copied shell command. Accept only an origin, never credentials or URL parameters. */
export const AccountProxySchema = z
	.string()
	.trim()
	.max(512)
	.transform((input, ctx) => {
		if (/^https?:\/\/(?:[a-z\d.-]+|\[[a-f\d:.]+\])(?::\d+)?\/?$/i.test(input)) {
			try {
				const url = new URL(input);
				if (url.hostname && url.port !== "0") return url.origin;
			} catch {
				// Invalid address or port.
			}
		}
		ctx.addIssue({ code: "custom", message: "请填写 HTTP 或 HTTPS 代理地址，不含账号、密码、路径或参数" });
		return z.NEVER;
	});

/** Override both spellings for this process only. OAuth callbacks and local tools stay local. */
export function accountProxyEnv(proxy: string): Record<string, string> {
	const url = AccountProxySchema.parse(proxy);
	const local = "localhost,127.0.0.1,::1,[::1],.local";
	const env: Record<string, string> = { NO_PROXY: local, no_proxy: local };
	for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "WS_PROXY", "WSS_PROXY"]) {
		env[key] = url;
		env[key.toLowerCase()] = url;
	}
	return env;
}

/** Claude applies settings.json after reading the environment. Global options must precede "auth". */
export function claudeProxyArgs(proxy: string, windowsShell?: boolean): ["--settings", string];
export function claudeProxyArgs(proxy?: string, windowsShell?: boolean): string[];
export function claudeProxyArgs(proxy?: string, windowsShell = false): string[] {
	if (!proxy) return [];
	const settings = JSON.stringify({ env: accountProxyEnv(proxy) });
	return ["--settings", windowsShell ? settings.replaceAll('"', '\\"') : settings];
}

/** Strip inherited providers only inside an explicitly selected official account. */
export function accountEnvKeys(runtime: "codex" | "claude-code"): string[] {
	return runtime === "codex"
		? [
				"OPENAI_API_KEY",
				"OPENAI_BASE_URL",
				"CODEX_API_KEY",
				"CODEX_ACCESS_TOKEN",
				"CODEX_AUTH_JSON",
				"CODEX_SQLITE_HOME",
			]
		: [
				"ANTHROPIC_API_KEY",
				"ANTHROPIC_AUTH_TOKEN",
				"ANTHROPIC_BASE_URL",
				"CLAUDE_CODE_OAUTH_TOKEN",
				"CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
				"CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
				"CLAUDE_CODE_USE_BEDROCK",
				"CLAUDE_CODE_USE_VERTEX",
				"CLAUDE_CODE_USE_FOUNDRY",
				"CLAUDE_CODE_USE_GATEWAY",
			];
}

/** Only a reference crosses the account APIs. Never accept it in accountProxyEnv or a shell command. */
export const AccountProxySettingSchema = z.union([AccountProxySchema, z.templateLiteral(["xray:", z.uuid()])]);

export interface ProxyNode {
	id: string;
	name: string;
	protocol: string;
}

/** A single HTTPS request through one node. Never copied into the account or subscription. */
export interface ProxyNodeTest {
	latencyMs: number;
	ip: string;
	countryCode: string;
	testedAt: string;
}

export interface ProxySources {
	installed: boolean;
	installable: boolean;
	/** Set when the Host uses its own offline core (1.99). */
	bundledVersion?: string;
	sources: {
		id: string;
		name: string;
		refreshable: boolean;
		updatedAt: string;
		skipped: number;
		nodes: ProxyNode[];
	}[];
}

export const ProxySourceChangeSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("install") }),
	z.object({
		action: z.literal("import"),
		kind: z.enum(["subscription", "nodes"]),
		name: z.string().trim().min(1).max(48),
		input: z
			.string()
			.trim()
			.min(1)
			.max(1024 * 1024),
	}),
	z.object({ action: z.literal("refresh"), id: z.uuid() }),
	z.object({ action: z.literal("remove"), id: z.uuid() }),
]);
