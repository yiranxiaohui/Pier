import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSdk } from "./claude-session.ts";

/** Longest a one-off request may take. */
const ONE_SHOT_TIMEOUT_MS = 2 * 60_000;

/** What a one-off request takes from `~/.claude/settings.json`: how Claude Code reaches its models. */
export interface ClaudeUserSettings {
	/** `env`: endpoints, tokens and model mappings of third-party services. */
	env?: Record<string, string>;
	apiKeyHelper?: string;
}

/** The `env` and `apiKeyHelper` of Claude Code's user settings, when it has any. */
export function readClaudeUserSettings(configDir: string, file = "settings.json"): ClaudeUserSettings {
	try {
		const settings = JSON.parse(readFileSync(join(configDir, file), "utf8")) as {
			env?: unknown;
			apiKeyHelper?: unknown;
		};
		const env =
			settings.env && typeof settings.env === "object"
				? Object.fromEntries(
						Object.entries(settings.env as Record<string, unknown>).filter(
							(entry): entry is [string, string] => typeof entry[1] === "string",
						),
					)
				: {};
		return {
			...(Object.keys(env).length ? { env } : {}),
			...(typeof settings.apiKeyHelper === "string" && settings.apiKeyHelper
				? { apiKeyHelper: settings.apiKeyHelper }
				: {}),
		};
	} catch {
		return {};
	}
}

export interface OneShotRequest {
	system: string;
	prompt: string;
	/** Model or alias (`haiku`); Claude Code's default without it. */
	model?: string;
}

/**
 * Ask Claude Code once, apart from any session: a process that answers one prompt without tools,
 * keeps no transcript (`persistSession: false`) and reads none of the user's settings files, so no
 * hooks, CLAUDE.md, plugins or MCP servers come along. The user's sign-in still applies, as do the
 * `env` and `apiKeyHelper` of `~/.claude/settings.json` (`settings`). Resolves to the answer;
 * rejects with Claude Code's error.
 */
export async function askClaudeOnce(
	sdk: ClaudeSdk,
	executable: string,
	request: OneShotRequest,
	settings: ClaudeUserSettings,
	signal: AbortSignal,
	log?: (line: string) => void,
	baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<string> {
	const abortController = new AbortController();
	const abort = () => abortController.abort();
	let timedOut = false;
	signal.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		abort();
	}, ONE_SHOT_TIMEOUT_MS);
	timer.unref?.();
	const options: Options = {
		cwd: homedir(),
		pathToClaudeCodeExecutable: executable,
		persistSession: false,
		settingSources: [],
		strictMcpConfig: true,
		tools: [],
		maxTurns: 1,
		systemPrompt: request.system,
		...(request.model ? { model: request.model } : {}),
		thinking: { type: "disabled" },
		settings: { disableAllHooks: true, ...(settings.apiKeyHelper ? { apiKeyHelper: settings.apiKeyHelper } : {}) },
		env: { ...baseEnv, ...settings.env, CLAUDE_AGENT_SDK_CLIENT_APP: "pier" },
		abortController,
		...(log
			? {
					stderr: (data: string) => {
						const line = data.trim();
						if (line) log(line.slice(0, 500));
					},
				}
			: {}),
	};
	try {
		for await (const message of sdk.query({ prompt: request.prompt, options })) {
			if (message.type !== "result") continue;
			if (message.subtype === "success" && !message.is_error) return message.result;
			const reason = message.subtype === "success" ? message.result : message.errors.join("; ");
			throw new Error(reason || `Claude Code stopped (${message.subtype})`);
		}
		throw new Error("Claude Code ended without an answer");
	} catch (error) {
		if (timedOut) throw new Error("Claude Code did not answer within 2 minutes");
		throw error;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
	}
}
