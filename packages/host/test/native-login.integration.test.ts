import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeLoginUrl } from "@pier/protocol";
import { describe, expect, it } from "vitest";
import { NativeLogins } from "../src/native-login.ts";
import { startTestHost } from "./helpers.ts";

const proxy = "http://127.0.0.1:7821";
const codexUrl =
	"https://auth.openai.com/oauth/authorize?client_id=sample&code_challenge=test&state=example&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback";
const device = "https://auth.openai.com/codex/device";

it("only opens known provider endpoints and local callback destinations", () => {
	expect(nativeLoginUrl("codex", codexUrl)?.origin).toBe("https://auth.openai.com");
	for (const url of [
		codexUrl.replace("https:", "http:"),
		codexUrl.replace("openai.com", "openai.com.example"),
		codexUrl.replace("127.0.0.1", "example.com"),
		codexUrl.replace("1455", "25"),
		device,
	]) {
		expect(nativeLoginUrl("codex", url)).toBeUndefined();
	}
	expect(nativeLoginUrl("claude-code", codexUrl)).toBeUndefined();
	expect(nativeLoginUrl("codex", device, true)?.href).toBe(device);
});

function fixture(dir: string) {
	const exe = join(dir, "official-cli");
	writeFileSync(
		exe,
		`#!/usr/bin/env node
const fs=require("node:fs");
const flags=process.argv.slice(2);
if(flags[0]==="--settings"){
	const {env}=JSON.parse(flags[1]);
	if(env.HTTPS_PROXY!==process.env.HTTPS_PROXY || env.NO_PROXY==="*") process.exit(1);
	flags.splice(0,2);
}else if(flags[0]==="auth" && process.env.HTTPS_PROXY) process.exit(1);
const args=flags.join(" ");
if(args==="--version"){console.log("1.0.0");process.exit(0);}
if(args==="login status"){console.log("Logged in using ChatGPT");process.exit(0);}
if(args==="auth status --json"){console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai"}));process.exit(0);}
fs.writeFileSync("observed",JSON.stringify({home:process.env.CLAUDE_CONFIG_DIR??process.env.CODEX_HOME,proxy:process.env.HTTPS_PROXY}));
if(args==="app-server"){
	const send=frame=>console.log(JSON.stringify(frame));
	require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
		const {id,method,params}=JSON.parse(line);
		if(method==="initialize")send({id,result:{}});
		if(method==="account/login/start"){
			const loginId="example";
			if(params.type==="chatgptDeviceCode"){
				send({id,result:{type:params.type,loginId,verificationUrl:"${device}",userCode:"ABCD-1234"}});
				setTimeout(()=>send({method:"account/login/completed",params:{loginId,success:true}}),100);
			}else{
				send({id,result:{type:"chatgpt",loginId,authUrl:"${codexUrl}"}});
			}
		}
	});
}else if(args==="auth login --claudeai"){
	const server=require("node:http").createServer((req,res)=>{
		const url=new URL(req.url,"http://localhost");
		const ok=url.pathname==="/callback" && url.searchParams.get("state")==="match" && url.searchParams.get("code")==="sample" && !url.searchParams.has("extra");
		res.writeHead(ok?200:400).end("hidden",()=>process.exit(ok?0:1));
	});
	server.listen(0,"127.0.0.1",()=>{
		const url=new URL("https://claude.com/cai/oauth/authorize?state=match&code_challenge=public&client_id=test");
		url.searchParams.set("redirect_uri","http://localhost:"+server.address().port+"/callback");
		require("node:child_process").execFileSync(process.env.BROWSER,[url.href]);
	});
}else process.exit(1);
`,
		{ mode: 0o700 },
	);
	return exe;
}

describe.skipIf(process.platform === "win32")("guided official login", () => {
	it("pins a login to its initiating client and selected profile, blocks edits and releases on cancel", async () => {
		const root = mkdtempSync(join(tmpdir(), "pier-login-"));
		const t = await startTestHost({ agents: { codex: { executable: fixture(root) } } });
		try {
			const a = await t.connect();
			const b = await t.connect();
			const runtime = "codex";
			const { accounts } = await a.request("runtime.updateAccount", {
				runtime,
				change: { action: "create", name: "work", proxy },
			});
			const profile = accounts.find((x) => x.name === "work");
			if (!profile?.directory) throw new Error("no profile");
			const id = profile.id;
			const started = await a.request("runtime.loginStart", { runtime, id });
			expect(started.authorizeUrl).toBe(codexUrl);
			expect(JSON.parse(readFileSync(join(profile.directory, "observed"), "utf8"))).toMatchObject({
				proxy,
				home: profile.directory,
			});
			const flowId = started.flowId;
			await expect(b.request("runtime.loginWait", { flowId })).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(await b.request("runtime.loginCancel", { flowId })).toEqual({ cancelled: false });
			await expect(b.request("runtime.loginStart", { runtime, id })).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				a.request("runtime.updateAccount", { runtime, change: { action: "remove", id } }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			const waiting = expect(a.request("runtime.loginWait", { flowId })).rejects.toMatchObject({ code: "CONFLICT" });
			expect(await a.request("runtime.loginCancel", { flowId })).toEqual({ cancelled: true });
			await waiting;
			const again = await a.request("runtime.loginStart", { runtime, id });
			expect(again.flowId).not.toBe(flowId);
			a.close();
			await expect
				.poll(async () =>
					b.request("runtime.updateAccount", { runtime, change: { action: "remove", id } }).then(
						() => true,
						() => false,
					),
				)
				.toBe(true);
		} finally {
			await t.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("uses Codex device authorization remotely and confirms the CLI status", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pier-login-"));
		const flows = new NativeLogins();
		try {
			const start = await flows.start(
				"peer",
				true,
				"codex",
				{ directory, id: "sample", name: "test", proxy, isDefault: false },
				fixture(directory),
			);
			expect(start).toMatchObject({ userCode: "ABCD-1234", authorizeUrl: device });
			expect(await flows.wait("peer", start.flowId)).toMatchObject({ status: "official" });
		} finally {
			flows.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("returns remote Claude callbacks only to the matching CLI over its original loopback port", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pier-login-"));
		const flows = new NativeLogins();
		try {
			const { flowId, authorizeUrl } = await flows.start(
				"peer",
				true,
				"claude-code",
				{ directory, id: "test", name: "test", proxy, isDefault: false },
				fixture(directory),
			);
			expect(new URL(authorizeUrl).hostname).toBe("claude.com");
			expect(JSON.parse(readFileSync(join(directory, "observed"), "utf8")).proxy).toBe(proxy);
			await expect(flows.callback("other", flowId, "?state=match&code=sample")).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			expect((await flows.callback("peer", flowId, "?state=wrong&code=sample")).status).toBe(400);
			expect((await flows.callback("peer", flowId, "?state=match&state=wrong&code=sample")).status).toBe(400);
			expect((await flows.callback("peer", flowId, "?state=match&code=sample&extra=removed")).status).toBe(200);
			expect((await flows.callback("peer", flowId, "?state=match&code=sample")).status).toBe(400);
			expect(await flows.wait("peer", flowId)).toMatchObject({ status: "official" });
		} finally {
			flows.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
