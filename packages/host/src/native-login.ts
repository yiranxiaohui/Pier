import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	claudeLoginQuery,
	claudeProxyArgs,
	type LoopbackCallbackPage,
	type MethodResult,
	type NativeAccount,
	type NativeAgentRuntime,
	nativeLoginUrl,
	PierProtocolError,
} from "@pier/protocol";
import { CodexAppServer } from "./codex/app-server.ts";
import { loginOptions, loginStatus } from "./native-accounts.ts";

const failed = "登录未完成，请检查网络、账号代理和 Agent 版本，或在「管理」中复制登录命令。";
const expired = "登录已取消或超时，请重新登录。";
type Start = MethodResult<"runtime.loginStart">;
type Outcome = { status: "official" } | { error: string };

interface Flow {
	id: string;
	owner: string;
	runtime: NativeAgentRuntime;
	account: NativeAccount;
	remote: boolean;
	controller: AbortController;
	result: Promise<Outcome>;
	timer: ReturnType<typeof setTimeout>;
	url?: URL;
	submitted?: boolean;
}

/** Compiled Hosts can act as the browser command without a shell or an extra executable. */
export function writeClaudeLoginLink(directory: string, url: string) {
	if (!nativeLoginUrl("claude-code", url)) return;
	const temporary = join(directory, "link.tmp");
	writeFileSync(temporary, url, { mode: 0o600, flag: "wx" });
	renameSync(temporary, join(directory, "link"));
}

/** The CLI normally opens the system browser. Have it hand the official URL to the
 * initiating desktop instead, including when the CLI is running on a headless host. */
async function startClaude(flow: Flow, executable: string, done: (success: boolean) => void): Promise<Start> {
	const dir = mkdtempSync(join(tmpdir(), "pier-claude-login-"));
	const link = join(dir, "link");
	const options = loginOptions("claude-code", flow.account);
	const signal = flow.controller.signal;
	try {
		// The one-shot browser command is private to this invocation. Never parse terminal
		// output (some versions print a different, manual-code link there).
		options.env.PIER_CLAUDE_BROWSER_DIR = dir;
		if (import.meta.url.includes("$bunfs")) {
			options.env.BROWSER = process.execPath;
		} else {
			// Unbundled Node development host.
			if (process.platform === "win32") throw new Error(failed);
			const launcher = join(dir, "browser");
			writeFileSync(
				launcher,
				`#!/bin/sh
umask 077
printf '%s' "$1" > "$PIER_CLAUDE_BROWSER_DIR/link.tmp" && mv "$PIER_CLAUDE_BROWSER_DIR/link.tmp" "$PIER_CLAUDE_BROWSER_DIR/link"
`,
				{ mode: 0o700 },
			);
			options.env.BROWSER = launcher;
		}
		const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
		const args = [...claudeProxyArgs(flow.account.proxy, shell), "auth", "login", "--claudeai"];
		const child = spawn(executable, args, {
			...options,
			stdio: ["pipe", "ignore", "ignore"],
			shell,
		});
		child.stdin.on("error", () => {});
		child.once("error", () => done(false));
		child.once("exit", (code) => done(code === 0));
		signal.addEventListener(
			"abort",
			() => {
				if (child.exitCode !== null || child.signalCode !== null) return;
				child.stdin.end();
				child.kill();
				const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
				timer.unref?.();
				child.once("exit", () => clearTimeout(timer));
			},
			{ once: true },
		);
		while (!existsSync(link)) await delay(60, undefined, { signal });
		return { flowId: flow.id, authorizeUrl: readFileSync(link, "utf8") };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function startCodex(flow: Flow, executable: string, done: (ok: boolean) => void): Promise<Start> {
	// A dedicated, short-lived server keeps login events and errors out of session logs.
	const server = new CodexAppServer({
		executable,
		...loginOptions("codex", flow.account),
		clientName: "pier",
		clientVersion: "1.0.0",
		requestTimeoutMs: 25_000,
	});
	let loginId: string | undefined;
	server.onNotification((method, params) => {
		if (method === "account/login/completed" && loginId && params.loginId === loginId) done(params.success === true);
	});
	server.onExit(() => done(false));
	flow.controller.signal.addEventListener(
		"abort",
		() => {
			void server.close().catch(() => {});
		},
		{ once: true },
	);
	const type = flow.remote ? "chatgptDeviceCode" : "chatgpt";
	const result = await server.request<{
		type: string;
		loginId: string;
		authUrl: string;
		verificationUrl: string;
		userCode: string;
	}>("account/login/start", { type });
	if (result.type !== type || !result.loginId) throw new Error(failed);
	loginId = result.loginId;
	if (!flow.remote) return { flowId: flow.id, authorizeUrl: result.authUrl };
	if (typeof result.userCode !== "string" || !/^[A-Z0-9-]{4,32}$/i.test(result.userCode)) throw new Error(failed);
	return { flowId: flow.id, authorizeUrl: result.verificationUrl, userCode: result.userCode };
}

/** Only the CLI-provided loopback port can receive a state-matched callback. Never
 * forward browser headers, follow redirects, or send response bodies to the client. */
function deliverCallback(url: URL, query: URLSearchParams, signal: AbortSignal): Promise<boolean> {
	const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
	return new Promise((resolve) => {
		const req = get(
			{
				hostname: "127.0.0.1",
				port: Number(redirect.port),
				path: `/callback?${query}`,
				headers: { host: redirect.host },
				agent: false,
				signal,
			},
			(res) => {
				res.resume();
				resolve((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 400);
			},
		);
		req.on("error", () => resolve(false));
		req.setTimeout(45_000, () => req.destroy());
	});
}

/** Only the initiating connection can wait for, complete or cancel its own flow. */
export class NativeLogins {
	private readonly flows = new Map<string, Flow>();

	ensureIdle(runtime: NativeAgentRuntime, id: string, localLogin = false) {
		for (const f of this.flows.values())
			if (f.runtime === runtime && (f.account.id === id || (runtime === "codex" && !f.remote && localLogin)))
				throw new PierProtocolError("CONFLICT", "已有登录正在进行，请先完成或取消登录。");
	}

	async start(
		owner: string,
		remote: boolean,
		runtime: NativeAgentRuntime,
		account: NativeAccount,
		executable: string,
	): Promise<Start> {
		this.ensureIdle(runtime, account.id, !remote);
		const controller = new AbortController();
		const id = randomUUID();
		let finish!: (outcome: Outcome) => void;
		const result = new Promise<Outcome>((resolve) => {
			finish = resolve;
		});
		const flow: Flow = {
			id,
			owner,
			runtime,
			account,
			remote,
			controller,
			result,
			timer: setTimeout(() => this.cancel(owner, id), 10 * 60_000),
		};
		flow.timer.unref?.();
		this.flows.set(id, flow);
		controller.signal.addEventListener("abort", () => finish({ error: expired }), { once: true });
		let ended = false;
		const done = (ok: boolean) => {
			if (ended || controller.signal.aborted) return;
			ended = true;
			if (!ok) {
				finish({ error: failed });
				return;
			}
			void loginStatus(runtime, executable, account).then(
				(status) =>
					finish(status === "official" ? { status } : { error: "未检测到官方账号，请刷新登录状态或重新登录。" }),
				() => finish({ error: failed }),
			);
		};
		const timeout = setTimeout(() => this.cancel(owner, id), 30_000);
		try {
			const started = await Promise.race([
				runtime === "codex" ? startCodex(flow, executable, done) : startClaude(flow, executable, done),
				result.then(() => {
					throw new Error(failed);
				}),
			]);
			const url = nativeLoginUrl(runtime, started.authorizeUrl, !!started.userCode);
			if (!url || controller.signal.aborted) throw new Error(failed);
			flow.url = url;
			return started;
		} catch {
			this.cancel(owner, id);
			throw new PierProtocolError(
				"CONFLICT",
				runtime === "codex" && remote ? "无法启动设备登录，请检查代理并确认 Codex 支持设备码登录。" : failed,
			);
		} finally {
			clearTimeout(timeout);
		}
	}

	private require(owner: string, id: string): Flow {
		const flow = this.flows.get(id);
		if (!flow || flow.owner !== owner) throw new PierProtocolError("NOT_FOUND", expired);
		return flow;
	}

	async wait(owner: string, id: string) {
		const flow = this.require(owner, id);
		const outcome = await flow.result;
		this.cancel(owner, id);
		if ("error" in outcome) throw new PierProtocolError("CONFLICT", outcome.error);
		return { ...outcome, runtime: flow.runtime, accountId: flow.account.id };
	}

	async callback(owner: string, id: string, query: string): Promise<LoopbackCallbackPage> {
		const flow = this.require(owner, id);
		const error = { status: 400, title: "授权未完成", detail: "请返回 Pier 检查登录状态。" };
		if (!flow.remote || flow.runtime !== "claude-code" || !flow.url || flow.submitted) return error;
		const params = claudeLoginQuery(flow.url, query);
		if (!params) return error;
		if (params.has("error")) {
			this.cancel(owner, id);
			return error;
		}
		flow.submitted = true;
		const ok = await deliverCallback(flow.url, params, flow.controller.signal);
		if (!ok) {
			if ("error" in (await Promise.race([flow.result, delay(500, { error: failed })]))) {
				this.cancel(owner, id);
				return error;
			}
		}
		return { status: 200, title: "已收到授权", detail: "请返回 Pier 查看登录结果。" };
	}

	cancel(owner: string, id: string) {
		const flow = this.flows.get(id);
		if (!flow || flow.owner !== owner) return false;
		this.flows.delete(id);
		clearTimeout(flow.timer);
		flow.controller.abort();
		return true;
	}

	close(owner?: string) {
		for (const f of this.flows.values()) if (!owner || owner === f.owner) this.cancel(f.owner, f.id);
	}
}
