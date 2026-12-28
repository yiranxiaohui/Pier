import type { PierClient } from "@pier/client";
import { expect, it, vi } from "vitest";
import { runNativeLogin } from "../src/lib/native-login.ts";

const params = { runtime: "claude-code", id: "host" } as const;
const authorizeUrl =
	"https://claude.com/cai/oauth/authorize?state=s&client_id=c&code_challenge=t&redirect_uri=http%3A%2F%2Flocalhost%3A44081%2Fcallback";
function mockClient(request: (method: string, data: unknown) => Promise<unknown>) {
	return { request, host: { protocolVersion: "1.96" } } as unknown as PierClient;
}

it("sets up the matching local relay before opening a remote Claude flow, then closes it", async () => {
	const steps: string[] = [];
	let complete!: () => void;
	const done = new Promise<void>((resolve) => {
		complete = resolve;
	});
	const target = mockClient(async (method, data) => {
		steps.push(method);
		if (method === "runtime.loginStart") return { flowId: "f", authorizeUrl };
		if (method === "runtime.loginCallback") {
			expect(data).toEqual({ flowId: "f", query: "?code=c&state=s" });
			complete();
			return { status: 200, title: "ok", detail: "" };
		}
		await done;
		return { status: "official" };
	});
	let sent = 0;
	const local = mockClient(async (method, data) => {
		steps.push(method);
		if (method === "loopback.open") {
			expect(data).toEqual({ claudePort: 44081 });
			return { redirectUri: "http://127.0.0.1:44081/callback", relayId: "relay" };
		}
		if (method === "loopback.next") {
			sent++;
			if (sent > 2) throw new Error("closed");
			if (sent === 1) return { requestId: "unrelated", query: "?code=other&state=wrong" };
			return { requestId: "req", query: "?code=c&state=s&extra=unused" };
		}
		return {};
	});
	await runNativeLogin(target, local, true, params, new AbortController().signal, () => steps.push("open"));
	expect(steps.indexOf("open")).toBeGreaterThan(steps.indexOf("loopback.open"));
	expect(steps.filter((s) => s === "loopback.respond")).toHaveLength(2);
	expect(steps.filter((s) => s === "runtime.loginCallback")).toHaveLength(1);
	expect(steps.at(-1)).toBe("loopback.close");
});

it("never opens a rejected sign-in URL or a flow abandoned during startup", async () => {
	const ready = vi.fn();
	const request = vi.fn(async (method: string) =>
		method === "runtime.loginStart" ? { flowId: "abc", authorizeUrl: "https://example.com/" } : { cancelled: true },
	);
	const target = mockClient(request);
	await expect(runNativeLogin(target, target, false, params, new AbortController().signal, ready)).rejects.toThrow(
		"授权地址",
	);
	const controller = new AbortController();
	const login = runNativeLogin(target, target, false, params, controller.signal, ready);
	controller.abort();
	await login;
	expect(ready).not.toHaveBeenCalled();
	expect(request.mock.calls.filter(([m]) => m === "runtime.loginCancel")).toHaveLength(2);
});

it("opens remote Codex device verification on this computer without a relay", async () => {
	const ready = vi.fn();
	const device = { authorizeUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234" };
	const client = mockClient(async (method) =>
		method === "runtime.loginStart" ? { ...device, flowId: "x" } : { status: "official" },
	);
	const local = vi.fn();
	await runNativeLogin(
		client,
		mockClient(local),
		true,
		{ runtime: "codex", id: "host" },
		new AbortController().signal,
		ready,
	);
	expect(ready).toHaveBeenCalledWith(device);
	expect(local).not.toHaveBeenCalled();
});
