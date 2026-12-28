import type { PierClient } from "@pier/client";
import { claudeLoginQuery, type MethodParams, type MethodResult, nativeLoginUrl } from "@pier/protocol";
import { type ForwardingCallbacks, forwardCallbacks } from "./browser-login.ts";
import { hostSpeaksMinor } from "./settings-target.ts";

export type LoginPrompt = Pick<MethodResult<"runtime.loginStart">, "authorizeUrl" | "userCode">;
const waitMs = 11 * 60_000;

/** Keep both connections pinned even if the settings target changes during login. */
export async function runNativeLogin(
	target: PierClient,
	local: PierClient,
	remote: boolean,
	params: MethodParams<"runtime.loginStart">,
	signal: AbortSignal,
	ready: (prompt: LoginPrompt) => void,
) {
	const claudeRelay = remote && params.runtime === "claude-code";
	if (claudeRelay && !hostSpeaksMinor(local.host, 96)) throw new Error("请先更新本机的 Pier，以接收远程 Claude 授权。");
	const { flowId, authorizeUrl, userCode } = await target.request("runtime.loginStart", params, { timeoutMs: 40_000 });
	let relayId: string | undefined;
	let forwarding: ForwardingCallbacks | undefined;
	let active = true;
	const cancel = () => {
		if (!active) return;
		active = false;
		void target.request("runtime.loginCancel", { flowId }).catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		if (signal.aborted) return;
		const device = remote && params.runtime === "codex";
		const url = nativeLoginUrl(params.runtime, authorizeUrl, device);
		if (!url || (device ? !userCode || !/^[A-Z0-9-]{4,32}$/i.test(userCode) : userCode !== undefined))
			throw new Error("无法验证官方授权地址，请更新 Agent 后重试。");
		if (claudeRelay) {
			const port = Number(new URL(url.searchParams.get("redirect_uri") ?? "").port);
			const opened = await local.request("loopback.open", { claudePort: port }).catch(() => {
				throw new Error("本机无法接收授权回调，请关闭其他登录窗口后重试。");
			});
			relayId = opened.relayId;
			if (signal.aborted) return;
			if (opened.redirectUri !== `http://127.0.0.1:${port}/callback`)
				throw new Error("回调端口不匹配，请更新本机 Pier 后重试。");
			forwarding = forwardCallbacks(
				{
					next: () => local.request("loopback.next", { relayId: opened.relayId }, { timeoutMs: waitMs }),
					forward: async (query) => {
						const params = claudeLoginQuery(url, query);
						if (!params) return { status: 400, title: "授权不匹配", detail: "请使用 Pier 刚刚打开的授权页。" };
						return target.request(
							"runtime.loginCallback",
							{ flowId, query: `?${params.toString()}` },
							{ timeoutMs: 60_000 },
						);
					},
					respond: (requestId, page) =>
						local.request("loopback.respond", { relayId: opened.relayId, requestId, ...page }),
				},
				() => active,
			);
		}
		ready({ authorizeUrl: url.href, userCode });
		const result = await target.request("runtime.loginWait", { flowId }, { timeoutMs: waitMs });
		active = false;
		if (result.status !== "official") throw new Error("未检测到官方账号登录，请刷新状态后重试。");
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		await forwarding?.settle();
		if (relayId) void local.request("loopback.close", { relayId }).catch(() => {});
	}
}
