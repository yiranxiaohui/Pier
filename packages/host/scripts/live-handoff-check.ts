// Live check: hand a conversation to real agents in their own session format (`session.handoff`
// with `mode: "native"`, 1.87). Not part of the test suite. Usage:
//
//   npx tsx packages/host/scripts/live-handoff-check.ts [--chain] [--ask] [--ask-source] [--keep] <runtime>...
//
// The conversation (a Claude Code session with a read, an edit, a failing command, a tool other
// agents do not have and a search) is first converted into a pi session, which is then handed to
// every runtime named (`--chain`: each runtime to the next). `--ask` sends each converted session
// one question about the conversation, `--ask-source` the pi session too (this calls the models).
//
// Codex, OpenCode and Hermes keep their sessions in temporary homes: Codex reads a copy of
// `~/.codex/config.toml`; OpenCode runs `PIER_LIVE_OPENCODE`, configured by the file
// `PIER_LIVE_OPENCODE_CONFIG` or with the model `PIER_LIVE_OPENCODE_MODEL`; Hermes runs
// `PIER_LIVE_HERMES` (it takes a record: its ACP opens only sessions it created). Claude Code uses
// `PIER_LIVE_CLAUDE_DIR` (its own configuration directory, so a login it refreshes stays valid; the
// check's project directory is removed afterwards), else a temporary one. pi uses the user's pi
// with a temporary session directory, and the agent directory `PIER_LIVE_PI_AGENT_DIR` if set.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildTranscript, initialChatState, reduceChat } from "@pier/chat-state";
import { PierClient } from "@pier/client";
import { startLocalGateway } from "../src/gateway/local-gateway.ts";
import { PierHost } from "../src/host.ts";
import { claudeProjectDirName } from "../src/native-handoff/claude.ts";
import { buildConversation, closeTurns } from "../src/native-handoff/conversation.ts";

const args = process.argv.slice(2);
const ask = args.includes("--ask");
const askSource = args.includes("--ask-source");
const chain = args.includes("--chain");
const keep = args.includes("--keep");
const targets = args.filter((a) => !a.startsWith("--"));
const root = mkdtempSync(join(tmpdir(), "pier-handoff-live-"));
const work = join(root, "work");
mkdirSync(work);
writeFileSync(join(work, "greeting.txt"), "hi world\n");
writeFileSync(join(work, "README.md"), "# Demo\n\nhello there\n");
writeFileSync(join(work, "package.json"), '{ "name": "demo" }\n');
execFileSync("git", ["init", "-q"], { cwd: work });

const claudeDir = process.env.PIER_LIVE_CLAUDE_DIR || join(root, "claude");
mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
const codexDir = join(root, "codex");
mkdirSync(codexDir, { mode: 0o700 });
const codexConfig = join(homedir(), ".codex", "config.toml");
if (existsSync(codexConfig)) copyFileSync(codexConfig, join(codexDir, "config.toml"));
const xdg = join(root, "xdg");
const opencodeEnv = {
	XDG_CONFIG_HOME: join(xdg, "config"),
	XDG_DATA_HOME: join(xdg, "data"),
	XDG_STATE_HOME: join(xdg, "state"),
	XDG_CACHE_HOME: join(xdg, "cache"),
};
mkdirSync(join(opencodeEnv.XDG_CONFIG_HOME, "opencode"), { recursive: true, mode: 0o700 });
if (process.env.PIER_LIVE_OPENCODE_CONFIG) {
	copyFileSync(process.env.PIER_LIVE_OPENCODE_CONFIG, join(opencodeEnv.XDG_CONFIG_HOME, "opencode", "opencode.json"));
} else if (process.env.PIER_LIVE_OPENCODE_MODEL) {
	writeFileSync(
		join(opencodeEnv.XDG_CONFIG_HOME, "opencode", "opencode.json"),
		JSON.stringify({ model: process.env.PIER_LIVE_OPENCODE_MODEL }),
	);
}
const hermesHome = join(root, "hermes");
mkdirSync(hermesHome, { mode: 0o700 });
process.env.CLAUDE_CONFIG_DIR = claudeDir;

const token = "live-token-0123456789abcdef";
const host = await PierHost.create({
	pierDir: join(root, "pier"),
	localToken: token,
	env: {
		sessionDir: join(root, "pi-sessions"),
		...(process.env.PIER_LIVE_PI_AGENT_DIR ? { agentDir: process.env.PIER_LIVE_PI_AGENT_DIR } : {}),
	},
	agents: {
		claudeCode: { configDir: claudeDir },
		codex: { env: { ...process.env, CODEX_HOME: codexDir } },
		...(process.env.PIER_LIVE_OPENCODE
			? { opencode: { executable: process.env.PIER_LIVE_OPENCODE, env: opencodeEnv } }
			: { opencode: false }),
		...(process.env.PIER_LIVE_HERMES
			? { hermes: { executable: process.env.PIER_LIVE_HERMES, env: { ...process.env, HERMES_HOME: hermesHome } } }
			: { hermes: false }),
	},
	log: (m) => console.error(`[host] ${m}`),
});
const gateway = await startLocalGateway(host);
const client = new PierClient({ url: gateway.url, token, client: { name: "live", version: "0" } });
await client.connect();
const { workspace } = await client.request("workspace.add", { path: work });

const call = (id: string, name: string, args: Record<string, unknown>) => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const result = (id: string, name: string, text: string, extra: Record<string, unknown> = {}) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: name,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: Date.now(),
	...extra,
});
const reply = (content: unknown[]) => ({
	role: "assistant",
	content,
	provider: "claude-code",
	model: "claude-opus-5-5",
	timestamp: Date.now(),
});
const messages = [
	{ role: "user", content: "把 greeting.txt 里的 hello 改成 hi，然后跑一下测试", timestamp: Date.now() },
	reply([{ type: "text", text: "先看看文件。" }, call("toolu_01|read", "read", { path: "greeting.txt" })]),
	result("toolu_01|read", "read", "hello world\n"),
	reply([call("toolu_02", "edit", { path: "greeting.txt", edits: [{ oldText: "hello", newText: "hi" }] })]),
	result("toolu_02", "edit", "The file greeting.txt has been updated.", {
		details: { diff: "-1 hello world\n+1 hi world" },
	}),
	reply([call("toolu_03", "bash", { command: "npm test" })]),
	result("toolu_03", "bash", 'npm error Missing script: "test"\nCommand exited with code 1', { isError: true }),
	reply([call("toolu_04", "TodoWrite", { todos: [{ content: "给 package.json 加 test 脚本", status: "pending" }] })]),
	result("toolu_04", "TodoWrite", "Todos have been modified successfully."),
	reply([{ type: "text", text: "已把 hello 改成 hi。测试没有跑起来：package.json 里没有 test 脚本。" }]),
	{ role: "user", content: "grep 一下哪些文件还有 hello", timestamp: Date.now() },
	reply([call("toolu_05", "grep", { pattern: "hello", path: "." })]),
	result("toolu_05", "grep", "README.md:3:hello there"),
	reply([{ type: "text", text: "README.md 第 3 行还有 hello。" }]),
];
const conversation = closeTurns(
	buildConversation({
		messages,
		source: { runtime: "claude-code", agent: "Claude Code", sessionId: "live-source", title: "改问候语" },
		cwd: work,
	}),
);
// biome-ignore lint/suspicious/noExplicitAny: a live check reaches into the host's session pool.
const pool = (host as any).pool;
const source = await pool.importConversation(workspace, "pi", conversation, "改问候语（pi）");
console.log(`pi source ${source.id}: ${source.snapshot().messages.length} messages`);

const question =
	"不要调用任何工具，只根据我们之前的对话用一行回答：1) 把哪个文件里的什么词改成了什么？2) 哪条命令失败了，为什么？3) grep 在哪个文件第几行找到了 hello？";

async function show(sessionId: string, label: string, question?: string) {
	let state = initialChatState(sessionId);
	let settled: () => void = () => {};
	await client.subscribe(
		sessionId,
		(frame) => {
			state = reduceChat(state, frame);
			if (frame.event.type === "agent_settled") settled();
		},
		{ workspaceId: workspace.id },
	);
	const print = () => {
		for (const item of buildTranscript(state)) {
			if (item.kind === "user")
				console.log(`  USER: ${item.text.slice(0, 120)}${item.handoff ? ` [handoff ${item.handoff.runtime}]` : ""}`);
			else if (item.kind === "assistant") {
				for (const b of item.blocks) {
					if (b.kind === "text") console.log(`    TEXT: ${b.text.replace(/\n/g, " ").slice(0, 160)}`);
					else if (b.kind === "tool")
						console.log(
							`    TOOL: ${b.call.name} ${JSON.stringify(b.call.arguments).slice(0, 100)} -> ${b.status} ${JSON.stringify(b.result?.content ?? "").slice(0, 80)}`,
						);
				}
			}
		}
	};
	console.log(`== ${label}`);
	print();
	if (!question) return;
	const done = new Promise<void>((resolve) => {
		settled = resolve;
	});
	const before = state.messages.length;
	await client.request("session.prompt", { sessionId, text: question });
	await done;
	console.log(`  -- answer (${label})`);
	for (const message of state.messages.slice(before)) {
		const m = message as { role: string; content?: unknown; errorMessage?: string };
		if (m.role === "assistant") {
			const text = (Array.isArray(m.content) ? m.content : [])
				.map((p: { type?: string; text?: string }) => (p.type === "text" ? p.text : ""))
				.join("");
			console.log(`    ${text.replace(/\n/g, " ")}${m.errorMessage ? ` [error: ${m.errorMessage}]` : ""}`);
		}
	}
	if (state.errorMessage) console.log(`    error: ${state.errorMessage}`);
}

await show(source.id, "pi (converted from Claude Code)", askSource ? question : undefined);
let from = { id: source.id as string, runtime: "pi" };
for (const target of targets) {
	try {
		const { session, handoff } = await client.request("session.handoff", {
			workspaceId: workspace.id,
			sessionId: from.id,
			runtime: target,
		});
		console.log(
			`handoff ${from.runtime} -> ${target}: mode ${handoff.mode}${handoff.fallbackReason ? ` (${handoff.fallbackReason})` : ""}, ${handoff.nativeTurns ?? 0}/${handoff.turns} turns, ${handoff.characters} chars`,
		);
		await show(session.id, `${target} (from ${from.runtime})`, ask ? question : undefined);
		if (chain) from = { id: session.id, runtime: target };
		if (handoff.mode === "native") {
			await client.request("session.close", { sessionId: session.id, force: true });
			const reopened = await client.request("session.open", { workspaceId: workspace.id, sessionId: session.id });
			console.log(
				`  reopened ${target}: ${reopened.session.messageCount} messages listed, pending ${JSON.stringify(reopened.session.pendingHandoff ?? null)}`,
			);
		}
	} catch (error) {
		console.log(`handoff ${from.runtime} -> ${target} failed: ${error instanceof Error ? error.message : error}`);
	}
}
client.close();
await host.shutdown();
await gateway.close();
if (process.env.PIER_LIVE_CLAUDE_DIR && !keep) {
	rmSync(join(claudeDir, "projects", claudeProjectDirName(work)), { recursive: true, force: true });
}
if (keep) console.log("root", root);
else rmSync(root, { recursive: true, force: true });
