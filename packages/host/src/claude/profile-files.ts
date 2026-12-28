import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ClaudeSdk } from "./claude-session.ts";

const operations = [
	"listSessions",
	"getSessionMessages",
	"forkSession",
	"renameSession",
	"listSubagents",
	"getSubagentMessages",
] as const;
type Operation = (typeof operations)[number];

/** The SDK's file helpers use process.env, unlike query(). Isolate them in a short-lived
 * subprocess; changing the host's CLAUDE_CONFIG_DIR would race with other accounts. */
export async function runProfileFileOperation() {
	const { method, args } = JSON.parse(readFileSync(0, "utf8")) as { method: Operation; args: unknown[] };
	if (!operations.includes(method) || !Array.isArray(args) || !process.env.CLAUDE_CONFIG_DIR)
		throw new Error("Invalid Claude file operation");
	const sdk = await import("@anthropic-ai/claude-agent-sdk");
	const result = await Reflect.apply(sdk[method], sdk, args);
	process.stdout.write(JSON.stringify(result ?? null));
}

function call(env: NodeJS.ProcessEnv, method: Operation, args: unknown[]): Promise<unknown> {
	const source = fileURLToPath(import.meta.url);
	const command = source.includes("$bunfs")
		? ["--claude-account-files"]
		: [...(process.versions.bun ? [] : ["--experimental-strip-types"]), source, "--claude-account-files"];
	return new Promise((resolve, reject) => {
		const child = execFile(
			process.execPath,
			command,
			{ env, timeout: 30000, maxBuffer: 128 * 1024 * 1024, windowsHide: true },
			(error, stdout) => {
				if (!error) {
					try {
						resolve(JSON.parse(stdout));
						return;
					} catch {
						/* Never put transcripts into errors. */
					}
				}
				reject(new Error(`Claude Code 账号会话操作失败（${method}）`));
			},
		);
		child.stdin?.on("error", () => {}).end(JSON.stringify({ method, args }));
	});
}

export function scopedClaudeSdk(sdk: ClaudeSdk, env: NodeJS.ProcessEnv): ClaudeSdk {
	return {
		query: sdk.query,
		...Object.fromEntries(operations.map((method) => [method, (...args: unknown[]) => call(env, method, args)])),
	} as ClaudeSdk;
}

if (
	process.argv[2] === "--claude-account-files" &&
	!import.meta.url.includes("$bunfs") &&
	process.argv[1] === fileURLToPath(import.meta.url)
) {
	void runProfileFileOperation().catch(() => {
		process.exitCode = 1;
	});
}
