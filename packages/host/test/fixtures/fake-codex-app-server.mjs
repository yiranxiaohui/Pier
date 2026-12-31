// A small stand-in for `codex app-server` (newline-delimited JSON-RPC over stdio) used by the
// Codex runtime tests. State lives in memory; rollout files are created in FAKE_CODEX_DIR.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.env.FAKE_CODEX_DIR ?? process.cwd();
const threads = new Map();
const originalPaths = new Map();
const usageByTurn = new Map();
const pendingServer = new Map();
let nextServerId = 1;
let seq = 0;
let experimentalApi = false;
const id = (prefix) => `${prefix}-${++seq}`;
const now = () => Math.floor(Date.now() / 1000);

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}
const notify = (method, params) => send({ method, params });
function ask(method, params) {
	const requestId = nextServerId++;
	send({ id: requestId, method, params });
	return new Promise((resolve) => pendingServer.set(requestId, resolve));
}

function threadView(thread, withTurns = false) {
	const { turns, archived, tokenUsage, loadedConfig, ...rest } = thread;
	return { ...rest, turns: withTurns ? turns : [] };
}

/** Threads loaded in memory. Like Codex, a thread reads `config` overrides only when it is loaded. */
const loaded = new Set();
function load(thread, config) {
	if (loaded.has(thread.id)) return;
	loaded.add(thread.id);
	thread.loadedConfig = config ?? null;
}

function effectiveWindow(thread) {
	const window = thread.loadedConfig?.model_context_window;
	return window ? Math.floor(Math.min(872_000, window) * 0.95) : 100_000;
}

/** Notifications to send right after the response to the current request. */
let afterResponse = [];

/** Like Codex, replay a thread's latest token usage right after answering resume or fork. */
function replayTokenUsage(thread) {
	const turnId = thread.turns.at(-1)?.id;
	if (!thread.tokenUsage || !turnId) return;
	afterResponse.push(() =>
		notify("thread/tokenUsage/updated", { threadId: thread.id, turnId, tokenUsage: thread.tokenUsage }),
	);
}

/** Codex reports both the last request and the running total, including tool calls. */
function reportUsage(thread, turnId, inputTokens, cachedInputTokens, outputTokens, cacheWriteInputTokens = 0) {
	const last = {
		totalTokens: inputTokens + outputTokens,
		inputTokens,
		cachedInputTokens,
		cacheWriteInputTokens,
		outputTokens,
		reasoningOutputTokens: 0,
	};
	const total = { ...last };
	for (const key of Object.keys(total)) total[key] += thread.tokenUsage?.total[key] ?? 0;
	thread.tokenUsage = { total, last, modelContextWindow: effectiveWindow(thread) };
	usageByTurn.set(turnId, thread.tokenUsage);
	notify("thread/tokenUsage/updated", { threadId: thread.id, turnId, tokenUsage: thread.tokenUsage });
}

function newThread(cwd, extra = {}) {
	const threadId = id(config().useProcessIds ? `thread-${process.pid}` : "thread");
	const path = join(dir, `rollout-${threadId}.jsonl`);
	writeFileSync(path, "");
	const thread = {
		id: threadId,
		sessionId: threadId,
		forkedFromId: null,
		preview: "",
		ephemeral: false,
		modelProvider: "openai",
		model: "gpt-test",
		reasoningEffort: null,
		serviceTier: null,
		createdAt: now(),
		updatedAt: now(),
		status: { type: "idle" },
		path,
		cwd,
		name: null,
		turns: [],
		archived: false,
		...extra,
	};
	threads.set(threadId, thread);
	return thread;
}

/** Rollout files under `CODEX_HOME/sessions`, like Codex finds a thread it does not know yet. */
function findRollout(threadId, root = join(process.env.CODEX_HOME ?? dir, "sessions")) {
	if (!existsSync(root)) return undefined;
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) {
			const found = findRollout(threadId, path);
			if (found) return found;
		} else if (entry.name.endsWith(`-${threadId}.jsonl`)) return path;
	}
	return undefined;
}

const shellJoin = (argv) =>
	argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");

/**
 * A thread from a rollout written for it (a native handoff): its turns from the `item_completed`
 * events, as Codex shows them, and the model-visible `response_item`s as its history.
 */
let rejectRollouts = false;
function adoptRollout(threadId) {
	const path = findRollout(threadId);
	if (!path) return undefined;
	if (rejectRollouts) throw new Error(`no rollout found for thread id ${threadId}`);
	const lines = readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	const meta = lines.find((line) => line.type === "session_meta")?.payload;
	if (meta?.history_mode !== "paginated") throw new Error("unsupported rollout");
	const turns = [];
	const history = [];
	let turn;
	for (const { type, payload } of lines) {
		if (type === "response_item") history.push(payload);
		if (type !== "event_msg") continue;
		if (payload.type === "task_started") {
			turn = { id: payload.turn_id, items: [], status: "completed", error: null, startedAt: payload.started_at };
			turns.push(turn);
		} else if (payload.type === "item_completed" && turn) {
			const item = payload.item;
			if (item.type === "UserMessage")
				turn.items.push({
					type: "userMessage",
					id: item.id,
					content: item.content.map((c) => (c.type === "image" ? { type: "image", url: c.image_url } : c)),
				});
			else if (item.type === "AgentMessage")
				turn.items.push({ type: "agentMessage", id: item.id, text: item.content.map((c) => c.text).join("") });
			else if (item.type === "CommandExecution")
				turn.items.push({
					type: "commandExecution",
					id: item.id,
					command: shellJoin(item.command),
					cwd: item.cwd.replace(/^file:\/\//, ""),
					status: item.status,
					aggregatedOutput: item.aggregated_output,
					exitCode: item.exit_code ?? null,
				});
			else if (item.type === "FileChange")
				turn.items.push({
					type: "fileChange",
					id: item.id,
					status: item.status,
					changes: Object.entries(item.changes).map(([file, change]) => ({
						path: file,
						kind: { type: change.type },
						diff: change.type === "add" ? change.content : change.unified_diff,
					})),
				});
		}
	}
	const preview = turns[0]?.items.find((i) => i.type === "userMessage")?.content?.[0]?.text ?? "";
	const thread = newThread(meta.cwd, { path, turns, history, preview, modelProvider: meta.model_provider ?? null });
	threads.delete(thread.id);
	thread.id = threadId;
	thread.sessionId = threadId;
	threads.set(threadId, thread);
	return thread;
}

const MODELS = [
	{
		id: "gpt-test",
		model: "gpt-test",
		displayName: "GPT Test",
		serviceTiers: [{ id: "priority" }, { id: "ultrafast" }],
		hidden: false,
		supportedReasoningEfforts: [
			{ reasoningEffort: "low" },
			{ reasoningEffort: "medium" },
			{ reasoningEffort: "high" },
			{ reasoningEffort: "max" },
			{ reasoningEffort: "ultra" },
		],
		defaultReasoningEffort: "medium",
		inputModalities: ["text", "image"],
		isDefault: true,
	},
	{
		id: "gpt-mini",
		model: "gpt-mini",
		displayName: "GPT Mini",
		description: "Small and fast.",
		hidden: false,
		supportedReasoningEfforts: [{ reasoningEffort: "low" }],
		defaultReasoningEffort: "low",
		inputModalities: ["text"],
		isDefault: false,
	},
];

const active = new Map();
/** Commands left running in background terminals: `{ threadId, turnId, item }`. */
const background = [];
/** Ids of the prediction forks (`experimentalPredictionMode`), oldest first. */
const predictions = [];

/**
 * The effective configuration (`config/read`): `config.json` in FAKE_CODEX_DIR when a test wrote
 * one (`model`, `model_provider`, `model_providers`, ...), like Codex reads `config.toml` anew.
 */
function config() {
	const file = join(dir, "config.json");
	return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run a sub-agent's turn: one command, then its report. `mode` "wait" runs until interrupted;
 * `pause` milliseconds pass between steps.
 */
async function runChild(child, rootTurnId, mode, pause = 0) {
	const threadId = child.id;
	const turn = { id: id("turn"), rootTurnId, items: [], status: "inProgress", error: null, startedAt: now() };
	child.turns.push(turn);
	active.set(threadId, { turnId: turn.id, steered: [] });
	const turnId = turn.id;
	const complete = (item) => {
		turn.items.push(item);
		notify("item/completed", { threadId, turnId, item, completedAtMs: Date.now() });
	};
	notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
	notify("turn/started", { threadId, turn: { ...turn, items: [] } });
	const command = {
		type: "commandExecution",
		id: id("cmd"),
		command: "cat a.txt",
		cwd: child.cwd,
		status: "inProgress",
		commandActions: [],
		aggregatedOutput: null,
		exitCode: null,
		durationMs: null,
	};
	await sleep(pause);
	notify("item/started", { threadId, turnId, item: command, startedAtMs: Date.now() });
	await sleep(pause);
	if (mode === "approve") {
		const answer = await ask("item/commandExecution/requestApproval", {
			threadId,
			turnId,
			itemId: command.id,
			command: command.command,
			cwd: child.cwd,
			reason: "needs approval",
		});
		child.approval = answer?.decision ?? null;
	}
	complete({ ...command, status: "completed", exitCode: 0, aggregatedOutput: "hello\n" });
	for (let step = 0; pause && step < 3; step++) {
		await sleep(pause);
		const extra = { ...command, id: id("cmd"), command: `grep -n step${step} *.txt` };
		notify("item/started", { threadId, turnId, item: extra, startedAtMs: Date.now() });
		await sleep(pause);
		complete({ ...extra, status: "completed", exitCode: 0, aggregatedOutput: `step${step}\n` });
	}
	if (mode === "wait") {
		await new Promise((resolve) => {
			const timer = setInterval(() => {
				if (active.get(threadId)?.interrupted) {
					clearInterval(timer);
					resolve();
				}
			}, 10);
		});
	}
	if (active.get(threadId)?.interrupted) {
		turn.status = "interrupted";
	} else {
		await sleep(pause);
		complete({ type: "agentMessage", id: id("msg"), text: "a.txt says hello", phase: "final_answer" });
		notify("thread/tokenUsage/updated", {
			threadId,
			turnId,
			tokenUsage: { total: { totalTokens: 42 }, last: { totalTokens: 42 } },
		});
		turn.status = "completed";
	}
	active.delete(threadId);
	notify("thread/status/changed", { threadId, status: { type: "idle" } });
	notify("turn/completed", { threadId, turn });
	return turn.status;
}

/**
 * The parent's side of sub-agents (prompts with "delegate"): `spawn_agent`, then `wait` until
 * the children end. "delegate-hold" keeps them running until interrupted, "delegate-approve"
 * makes them ask for approval, "team" spawns two and "slow" paces their steps (for UI work).
 */
async function spawnChild(thread, turn, text, complete) {
	const count = text.includes("team") ? 2 : 1;
	const pause = text.includes("slow") ? 1500 : 0;
	const children = [];
	for (let i = 0; i < count; i++) children.push(spawnOne(thread, turn, text, complete, i, pause));
	const wait = {
		type: "collabAgentToolCall",
		id: id("call"),
		tool: "wait",
		status: "inProgress",
		senderThreadId: thread.id,
		receiverThreadIds: [],
		prompt: null,
		model: null,
		reasoningEffort: null,
		agentsStates: {},
	};
	notify("item/started", { threadId: thread.id, turnId: turn.id, item: wait, startedAtMs: Date.now() });
	await Promise.all(children.map((start) => start()));
	complete({ ...wait, status: "completed" });
}

/** Spawn one sub-agent; returns a function that runs it and reports its end to the parent. */
function spawnOne(thread, turn, text, complete, index, pause) {
	const threadId = thread.id;
	const turnId = turn.id;
	const path = index ? `/root/reviewer_${index}` : "/root/reader";
	const child = newThread(thread.cwd, {
		forkedFromId: thread.id,
		parentThreadId: thread.id,
		agentNickname: index ? "Noether" : "Volta",
		agentRole: null,
		source: { subAgent: { thread_spawn: { parent_thread_id: thread.id, depth: 1, agent_path: path } } },
	});
	const spawn = {
		type: "subAgentActivity",
		model: "gpt-test",
		reasoningEffort: "low",
		id: id("call"),
		kind: "started",
		agentThreadId: child.id,
		agentPath: path,
	};
	notify("item/started", { threadId, turnId, item: spawn, startedAtMs: Date.now() });
	complete(spawn);
	const mode = text.includes("delegate-hold") ? "wait" : text.includes("delegate-approve") ? "approve" : "run";
	return async () => {
		const status = await runChild(child, turnId, mode, pause * (index + 1));
		complete({
			type: "subAgentActivity",
			model: null,
			reasoningEffort: null,
			id: `subagent-${status}-${child.id}`,
			kind: status === "completed" ? "completed" : "interrupted",
			agentThreadId: child.id,
			agentPath: path,
		});
	};
}

async function runTurn(thread, turn, text) {
	const threadId = thread.id;
	// With "switch" Codex runs the turn under another id than `turn/start` answered, without
	// `turn/started`: Pier does not see the turn it runs start.
	const turnId = active.get(threadId)?.turnId ?? turn.id;
	const cancelled = () => active.get(threadId)?.interrupted === true;
	const complete = (item) => {
		turn.items.push(item);
		notify("item/completed", { threadId, turnId, item, completedAtMs: Date.now() });
	};
	if (!text.includes("switch")) notify("turn/started", { threadId, turn: { ...turn, items: [] } });
	if (text === "模拟额度耗尽") {
		active.delete(threadId);
		turn.status = "failed";
		turn.error = { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" };
		notify("turn/completed", { threadId, turn: { ...turn, id: turnId } });
		return;
	}
	if (text.includes("background")) {
		// A command left running in a background terminal: it ends after the turn (`fake/finishBackground`).
		const item = {
			type: "commandExecution",
			id: id("cmd"),
			command: "sleep 600; echo bg done",
			cwd: thread.cwd,
			status: "inProgress",
			commandActions: [],
			aggregatedOutput: null,
			exitCode: null,
			durationMs: null,
		};
		notify("item/started", { threadId, turnId, item, startedAtMs: Date.now() });
		background.push({ threadId, turnId, item });
	}
	if (text.includes("delegate")) await spawnChild(thread, turn, text, complete);
	if (text.includes("verbose commands")) {
		const item = { type: "commandExecution", id: id("cmd"), command: "build", status: "inProgress" };
		notify("item/started", { threadId, turnId, item });
		const delta = (delta) => notify("item/commandExecution/outputDelta", { threadId, turnId, itemId: item.id, delta });
		delta("first\n");
		for (let i = 0; i < 64; i++) delta("x".repeat(40_000));
		delta("\nlast");
		while (!cancelled() && !active.get(threadId)?.release) await sleep(10);
		// Exercise the fallback to the streamed output when Codex omits its aggregate.
		complete({ ...item, status: "completed", exitCode: 0, aggregatedOutput: null });
	}
	if (text.includes("run")) {
		const item = {
			type: "commandExecution",
			id: id("cmd"),
			command: "npm install",
			cwd: thread.cwd,
			status: "inProgress",
			commandActions: [],
			aggregatedOutput: null,
			exitCode: null,
			durationMs: null,
		};
		notify("item/started", { threadId, turnId, item, startedAtMs: Date.now() });
		const answer = await ask("item/commandExecution/requestApproval", {
			threadId,
			turnId,
			itemId: item.id,
			command: item.command,
			cwd: thread.cwd,
			reason: "needs network",
		});
		if (answer?.decision === "accept" || answer?.decision === "acceptForSession") {
			notify("item/commandExecution/outputDelta", { threadId, turnId, itemId: item.id, delta: "hi\n" });
			complete({ ...item, status: "completed", exitCode: 0, aggregatedOutput: "hi\n" });
		} else {
			complete({ ...item, status: "declined" });
		}
	}
	if (text.includes("usage")) {
		// A model request in the middle of the turn: a tool call, then the request's token usage.
		const item = {
			type: "commandExecution",
			id: id("cmd"),
			command: "ls",
			cwd: thread.cwd,
			status: "inProgress",
			commandActions: [],
			aggregatedOutput: null,
			exitCode: null,
			durationMs: null,
		};
		const finish = (call) => complete({ ...call, status: "completed", exitCode: 0, aggregatedOutput: "a.txt\n" });
		notify("item/started", { threadId, turnId, item, startedAtMs: Date.now() });
		reportUsage(thread, turnId, 1200, 1000, 34, 150);
		await sleep(50);
		finish(item);
		if (text.includes("repeat usage")) {
			// Another identical request, this time reported after the tool result. Replay it too.
			const second = { ...item, id: id("cmd") };
			notify("item/started", { threadId, turnId, item: second, startedAtMs: Date.now() });
			finish(second);
			reportUsage(thread, turnId, 1200, 1000, 34, 150);
			notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: thread.tokenUsage });
		}
	}
	if (text.includes("progress")) {
		const item = { type: "agentMessage", id: id("msg"), text: "", phase: "commentary" };
		notify("item/started", { threadId, turnId, item, startedAtMs: Date.now() });
		notify("item/agentMessage/delta", { threadId, turnId, itemId: item.id, delta: "Progress reported." });
		complete({ ...item, text: "Progress reported." });
	}
	if (text.includes("reconnect")) {
		// The response breaks off mid-item and Codex requests it again: the unfinished items are dropped.
		const reasoning = { type: "reasoning", id: id("rs"), summary: [], content: [] };
		notify("item/started", { threadId, turnId, item: reasoning, startedAtMs: Date.now() });
		notify("item/reasoning/summaryTextDelta", {
			threadId,
			turnId,
			itemId: reasoning.id,
			delta: "Half a thought",
			summaryIndex: 0,
		});
		const item = { type: "agentMessage", id: id("msg"), text: "", phase: null };
		notify("item/started", { threadId, turnId, item, startedAtMs: Date.now() });
		notify("item/agentMessage/delta", { threadId, turnId, itemId: item.id, delta: "Cut off mid" });
		notify("error", {
			threadId,
			turnId,
			willRetry: true,
			error: { message: "Reconnecting... 1/5", codexErrorInfo: null, additionalDetails: null },
		});
	}
	if (text.includes("wait")) {
		await new Promise((resolve) => {
			const timer = setInterval(() => {
				if (cancelled() || active.get(threadId)?.release) {
					clearInterval(timer);
					resolve();
				}
			}, 10);
		});
	}
	if (cancelled()) {
		turn.status = "interrupted";
	} else {
		const steered = active.get(threadId)?.steered ?? [];
		for (const message of steered) {
			const userItem = { type: "userMessage", id: id("user"), clientId: message.clientId, content: message.input };
			notify("item/started", { threadId, turnId, item: userItem, startedAtMs: Date.now() });
			complete(userItem);
		}
		const reasoning = { type: "reasoning", id: id("rs"), summary: [], content: [] };
		notify("item/started", { threadId, turnId, item: reasoning, startedAtMs: Date.now() });
		notify("item/reasoning/summaryTextDelta", {
			threadId,
			turnId,
			itemId: reasoning.id,
			delta: "Thinking",
			summaryIndex: 0,
		});
		complete({ ...reasoning, summary: ["Thinking"] });
		const message = { type: "agentMessage", id: id("msg"), text: "", phase: null };
		notify("item/started", { threadId, turnId, item: message, startedAtMs: Date.now() });
		// A prediction fork answers with the next prompt the last real turn suggests, a thread told to
		// write progress updates with one.
		const reply = thread.prediction
			? `Next after ${thread.prediction}`
			: thread.startParams?.developerInstructions?.includes("progress updates")
				? "Fake progress title\n\nDid the fake work."
				: `Reply to ${text}${steered.length ? ` + ${steered.length} steer` : ""}`;
		for (const chunk of reply.match(/.{1,5}/g) ?? []) {
			notify("item/agentMessage/delta", { threadId, turnId, itemId: message.id, delta: chunk });
		}
		complete({ ...message, text: reply });
		reportUsage(thread, turnId, 20, 5, 10);
		turn.status = "completed";
	}
	active.delete(threadId);
	thread.updatedAt = now();
	if (text.includes("vanish")) {
		// The turn ends without `turn/completed`; with "report" Codex still reports the thread idle.
		if (text.includes("report")) notify("thread/status/changed", { threadId, status: { type: "idle" } });
		return;
	}
	if (text.includes("stale-tail")) {
		turn.status = "failed";
		turn.error = { message: "exceeded retry limit, last status: 429 Too Many Requests" };
	}
	notify("turn/completed", { threadId, turn: { ...turn, id: turnId } });
	if (text.includes("stale-tail")) {
		// A tool call of the failed turn completes after `turn/completed`, without a start event.
		const item = {
			type: "commandExecution",
			id: id("cmd"),
			command: "ping -c 20 1.1.1.1",
			cwd: thread.cwd,
			status: "completed",
			commandActions: [],
			aggregatedOutput: "pong\n",
			exitCode: 0,
			durationMs: 5,
		};
		notify("item/completed", { threadId, turnId, item, completedAtMs: Date.now() });
		notify("error", { threadId, turnId, willRetry: false, error: { message: "late error" } });
	}
}

const handlers = {
	initialize: (params) => {
		experimentalApi = params.capabilities?.experimentalApi === true;
		return { userAgent: "fake", codexHome: dir, platformFamily: "unix", platformOs: "linux" };
	},
	"model/list": () => ({ data: MODELS, nextCursor: null }),
	"account/read": () => ({ account: { type: config().accountType ?? "chatgpt" } }),
	"account/rateLimits/read": () => {
		const entry = config().quotas?.[process.env.CODEX_HOME];
		if (!entry || entry.proxy !== process.env.HTTPS_PROXY) throw new Error("private quota error");
		return { rateLimits: entry.limits, privateField: "must not cross RPC" };
	},
	"fake/limits": ({ limits }) => {
		if (limits) notify("account/rateLimits/updated", { rateLimits: limits, privateField: "must not cross RPC" });
		else notify("account/updated", { authMode: null });
		return {};
	},
	"fake/accountHome": () => process.env.CODEX_HOME,
	"fake/notify": ({ method, params }) => {
		notify(method, params);
		return {};
	},
	"fake/network": () => ({ proxy: process.env.HTTPS_PROXY, bypass: process.env.NO_PROXY }),
	"config/read": () => ({ config: { model: null, model_provider: null, model_providers: {}, ...config() } }),
	"thread/start": (params) => {
		const { model, model_provider } = config();
		const thread = newThread(params.cwd, {
			...(model ? { model } : {}),
			...(params.model ? { model: params.model } : {}),
			...(model_provider ? { modelProvider: model_provider } : {}),
			...(params.ephemeral === true ? { ephemeral: true } : {}),
			startParams: params,
		});
		load(thread, params.config);
		notify("thread/started", { thread: threadView(thread) });
		return {
			thread: threadView(thread),
			model: thread.model,
			modelProvider: thread.modelProvider,
			reasoningEffort: null,
			serviceTier: thread.serviceTier,
		};
	},
	"thread/list": (params) => {
		const providers = params.modelProviders ?? [config().model_provider ?? "openai"];
		const data = [...threads.values()]
			.filter(
				(t) => t.archived === !!params.archived && !t.parentThreadId && t.cwd === params.cwd && t.turns.length > 0,
			)
			.filter((t) => !providers.length || providers.includes(t.modelProvider))
			.map((t) => threadView(t));
		const start = Number(params.cursor ?? 0);
		const end = start + (config().pageSize ?? params.limit ?? data.length);
		return { data: data.slice(start, end), nextCursor: end < data.length ? String(end) : null };
	},
	"thread/resume": (params) => {
		const thread = threads.get(params.threadId) ?? adoptRollout(params.threadId);
		if (!thread) throw new Error("no such thread");
		if (thread.archived) throw new Error("session is archived");
		if (config().activeWriter === thread.id) throw new Error(`thread ${thread.id} already has an active writer`);
		const provider = thread.modelProvider;
		if (params.modelProvider && params.modelProvider !== provider) throw new Error("Cannot change provider on resume");
		if (
			provider?.startsWith("yunlian-") &&
			!config().model_providers?.[provider] &&
			!params.config?.model_providers?.[provider]
		)
			throw new Error("This chat uses a model provider which is no longer configured");
		load(thread, params.config);
		replayTokenUsage(thread);
		return {
			thread: threadView(thread),
			model: thread.model,
			reasoningEffort: thread.reasoningEffort,
			serviceTier: thread.serviceTier,
		};
	},
	"thread/turns/list": (params) => {
		const turns = threads.get(params.threadId)?.turns ?? [];
		const data = params.sortDirection === "desc" ? turns.toReversed() : turns;
		const start = Number(params.cursor ?? 0);
		const end = start + (params.limit ?? data.length);
		return { data: data.slice(start, end), nextCursor: end < data.length ? String(end) : null };
	},
	"thread/read": (params) => {
		const thread = threads.get(params.threadId);
		if (!thread) throw new Error("no such thread");
		return { thread: { ...threadView(thread), status: { type: active.has(thread.id) ? "active" : "idle" } } };
	},
	"thread/fork": (params) => {
		const source = threads.get(params.threadId);
		if (params.experimentalPredictionMode) {
			// Like Codex: an ephemeral fork of a loaded thread with all its turns and no overrides.
			if (!experimentalApi) throw new Error("experimentalPredictionMode requires experimentalApi capability");
			if (params.ephemeral !== true) throw new Error("`experimentalPredictionMode` requires `ephemeral: true`");
			if (params.excludeTurns !== true)
				throw new Error("ephemeral paginated thread/fork requires `excludeTurns: true`");
			if (params.config)
				throw new Error("`experimentalPredictionMode` cannot be combined with configuration overrides");
			if (!loaded.has(source.id)) throw new Error("`experimentalPredictionMode` requires a loaded parent");
			const last = source.turns.at(-1)?.items.find((i) => i.type === "userMessage")?.content?.[0]?.text ?? "";
			const thread = newThread(source.cwd, {
				forkedFromId: source.id,
				ephemeral: true,
				path: null,
				turns: structuredClone(source.turns),
				prediction: last,
			});
			loaded.add(thread.id);
			predictions.push(thread.id);
			return { thread: threadView(thread), model: thread.model, reasoningEffort: null, serviceTier: null };
		}
		const end = source.turns.findIndex((t) => t.id === params.lastTurnId);
		const thread = newThread(source.cwd, {
			forkedFromId: source.id,
			preview: source.preview,
			serviceTier: source.serviceTier,
			turns: structuredClone(source.turns.slice(0, end + 1)),
			tokenUsage: usageByTurn.get(params.lastTurnId),
		});
		load(thread, params.config);
		replayTokenUsage(thread);
		return { thread: threadView(thread), model: thread.model, reasoningEffort: null, serviceTier: thread.serviceTier };
	},
	"thread/revert": (params) => {
		const thread = threads.get(params.threadId);
		if (!thread) throw new Error(`no rollout found for thread id ${params.threadId}`);
		if (active.has(thread.id)) throw new Error("thread has an active turn");
		const end = thread.turns.findIndex((t) => t.id === params.beforeTurnId);
		if (end === -1) throw new Error(`unknown turn ${params.beforeTurnId}`);
		thread.turns = thread.turns.slice(0, end);
		thread.tokenUsage = usageByTurn.get(thread.turns.at(-1)?.id);
		replayTokenUsage(thread);
		afterResponse.push(() => notify("thread/reverted", { threadId: thread.id }));
		return { thread: threadView(thread), turnsBackwardsCursor: null, itemsBackwardsCursor: null };
	},
	"thread/settings/update": (params) => {
		if (!experimentalApi) throw new Error("thread/settings/update requires experimentalApi capability");
		const thread = threads.get(params.threadId);
		if (thread.rejectSettings) {
			thread.rejectSettings = false;
			throw new Error("Fast mode unavailable");
		}
		thread.serviceTier = params.serviceTier ?? "default";
		notify("thread/settings/updated", { threadId: thread.id, threadSettings: { serviceTier: thread.serviceTier } });
		return {};
	},
	"thread/name/set": (params) => {
		const thread = threads.get(params.threadId);
		thread.name = params.name;
		notify("thread/name/updated", { threadId: thread.id, threadName: params.name });
		return {};
	},
	"thread/archive": (params) => {
		const thread = threads.get(params.threadId);
		if (!thread || thread.archived) throw new Error("no rollout found");
		if (config().rejectArchive === thread.id) throw new Error("archive rejected");
		const archive = join(dir, "archived_sessions");
		mkdirSync(archive, { recursive: true });
		const path = join(archive, basename(thread.path));
		renameSync(thread.path, path);
		originalPaths.set(thread.id, thread.path);
		thread.path = path;
		thread.archived = true;
		loaded.delete(thread.id);
		return {};
	},
	"thread/unarchive": (params) => {
		const thread = threads.get(params.threadId);
		if (!thread?.archived) throw new Error("no archived rollout found");
		const path = originalPaths.get(thread.id);
		renameSync(thread.path, path);
		thread.path = path;
		thread.archived = false;
		return { thread: threadView(thread) };
	},
	"thread/loaded/list": () => ({ data: [...loaded], nextCursor: null }),
	"thread/unsubscribe": (params) => {
		if (!loaded.delete(params.threadId)) return { status: "notLoaded" };
		afterResponse.push(() =>
			notify("thread/status/changed", { threadId: params.threadId, status: { type: "notLoaded" } }),
		);
		return { status: "unsubscribed" };
	},
	"thread/compact/start": (params) => {
		setTimeout(() => notify("thread/compacted", { threadId: params.threadId, turnId: "compact" }), 10);
		return {};
	},
	"turn/start": (params) => {
		const thread = threads.get(params.threadId);
		if (!loaded.has(params.threadId)) throw new Error(`thread not loaded: ${params.threadId}`);
		const text = params.input.find((i) => i.type === "text")?.text ?? "";
		if (!thread.preview) thread.preview = text;
		const userItem = {
			type: "userMessage",
			id: id("user"),
			clientId: params.clientUserMessageId,
			content: params.input,
		};
		const turn = { id: id("turn"), items: [userItem], status: "inProgress", error: null, startedAt: now() };
		thread.turns.push(turn);
		thread.lastTurnParams = params;
		if (params.serviceTier !== undefined) thread.serviceTier = params.serviceTier ?? "default";
		// With "deaf" the thread behaves like an older Codex that never answers an interrupt of a turn
		// that already ended.
		if (text.includes("deaf")) thread.deaf = true;
		active.set(thread.id, { turnId: text.includes("switch") ? id("turn") : turn.id, steered: [] });
		setTimeout(() => {
			notify("item/started", { threadId: thread.id, turnId: turn.id, item: userItem, startedAtMs: Date.now() });
			void runTurn(thread, turn, text);
		}, 5);
		return { turn: { ...turn, items: [] } };
	},
	"turn/steer": (params) => {
		const run = active.get(params.threadId);
		if (!run || run.turnId !== params.expectedTurnId) throw new Error("no active turn");
		run.steered.push({ clientId: params.clientUserMessageId, input: params.input });
		run.release = true;
		return { turnId: run.turnId };
	},
	"turn/interrupt": (params) => {
		// Like Codex: fails for a turn it does not run.
		const run = active.get(params.threadId);
		if (!run && threads.get(params.threadId)?.deaf) return new Promise(() => {});
		if (!run) throw new Error("no active turn to interrupt");
		if (run.turnId !== params.turnId) {
			throw new Error(`expected active turn id ${params.turnId} but found ${run.turnId}`);
		}
		run.interrupted = true;
		return {};
	},
	// Test helper: the commands left running in background terminals end, after their turns.
	"fake/finishBackground": () => {
		for (const { threadId, turnId, item } of background.splice(0)) {
			notify("item/completed", {
				threadId,
				turnId,
				item: { ...item, status: "failed", exitCode: 2, aggregatedOutput: "late output\n" },
				completedAtMs: Date.now(),
			});
		}
		return {};
	},
	// Test helper: a tool call of a turn this connection never saw completes (one from before Pier
	// opened the thread).
	"fake/ghostItem": (params) => {
		const item = {
			type: "commandExecution",
			id: id("cmd"),
			command: "ghost",
			cwd: threads.get(params.threadId)?.cwd ?? dir,
			status: "completed",
			commandActions: [],
			aggregatedOutput: "boo\n",
			exitCode: 0,
			durationMs: 1,
		};
		notify("item/completed", { threadId: params.threadId, turnId: "turn-ghost", item, completedAtMs: Date.now() });
		return {};
	},
	// Test helper: the approval decision a sub-agent got.
	"fake/childApproval": () => [...threads.values()].find((t) => t.approval !== undefined)?.approval ?? null,
	// Test helper: the `config` overrides the thread was loaded with (null without any).
	"fake/loadedConfig": (params) => {
		const thread = threads.get(params.threadId);
		return { loaded: loaded.has(params.threadId), config: thread?.loadedConfig ?? null };
	},
	// Test helper: the prediction forks, whether each is still loaded and what its turn asked for.
	"fake/predictions": () =>
		predictions.map((threadId) => ({
			threadId,
			loaded: loaded.has(threadId),
			turn: threads.get(threadId)?.lastTurnParams ?? null,
		})),
	// Test helper: the threads started with `thread/start`, what each asked for, and whether it is loaded.
	"fake/threadStarts": () =>
		[...threads.values()]
			.filter((t) => t.startParams)
			.map((t) => ({
				threadId: t.id,
				ephemeral: t.ephemeral,
				start: t.startParams,
				loaded: loaded.has(t.id),
				turn: t.lastTurnParams ?? null,
			})),
	// Test helper: what the last turn/start asked for.
	"fake/lastTurn": (params) => threads.get(params.threadId)?.lastTurnParams ?? null,
	"fake/history": (params) => threads.get(params.threadId)?.history ?? null,
	// Another app-server wrote the rollout. This one receives no turn notifications.
	"fake/externalTurn": ({ threadId, text }) => {
		const thread = threads.get(threadId);
		thread.turns.push({
			id: id("turn"),
			startedAt: now(),
			status: "completed",
			items: [
				{ type: "userMessage", id: id("user"), content: [{ type: "text", text }] },
				{ type: "agentMessage", id: id("msg"), text: `External reply to ${text}` },
			],
		});
		writeFileSync(thread.path, `${text}\n`, { flag: "a" });
		return {};
	},
	"fake/rejectRollouts": () => {
		rejectRollouts = true;
		return {};
	},
	"fake/rejectSettings": (params) => {
		threads.get(params.threadId).rejectSettings = true;
		return {};
	},
};

createInterface({ input: process.stdin }).on("line", async (line) => {
	if (!line.trim()) return;
	const message = JSON.parse(line);
	if (message.method && message.id !== undefined) {
		const handler = handlers[message.method];
		try {
			if (!handler) throw new Error(`unknown method ${message.method}`);
			send({ id: message.id, result: await handler(message.params ?? {}) });
			const after = afterResponse;
			afterResponse = [];
			for (const notifyAfter of after) notifyAfter();
		} catch (error) {
			send({ id: message.id, error: { code: -32000, message: error.message } });
		}
	} else if (message.id !== undefined) {
		pendingServer.get(message.id)?.(message.result);
		pendingServer.delete(message.id);
	}
});
