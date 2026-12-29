import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type NativeAccount,
	type ParsedMethodParams,
	PierProtocolError,
	type ProxyNode,
	type ProxyNodeTest,
	type ProxySources,
} from "@pier/protocol";
import { z } from "zod";
import { type ConfigStore, writePrivateFile } from "../config.ts";
import type { ManagedSession } from "../managed-session.ts";
import { nativeRuntime } from "../native-accounts.ts";
import { embeddedXray } from "./embedded.ts";
import { canInstallXray, installXray, readLimited, xrayExecutable } from "./install.ts";
import { parseNodes, type StoredNode, StoredNodeSchema } from "./nodes.ts";
import { probeProxy } from "./probe.ts";
import { checkNodes, ProxyRoute } from "./route.ts";

const SourcesSchema = z.array(
	z.object({
		id: z.uuid(),
		name: z.string().min(1).max(48),
		updatedAt: z.iso.datetime(),
		url: z.string().max(8192).optional(),
		skipped: z.int().nonnegative(),
		nodes: z.array(StoredNodeSchema).min(1).max(2000),
	}),
);

function publicNode({ id, name, protocol }: StoredNode): ProxyNode {
	return { id, name, protocol };
}

function subscriptionURL(input: string, base?: URL) {
	if (input.length > 8192) throw new Error("URL too long");
	const url = new URL(input, base);
	if (
		url.href.length > 8192 ||
		url.username ||
		url.password ||
		!["http:", "https:"].includes(url.protocol) ||
		(base?.protocol === "https:" && url.protocol !== "https:")
	)
		throw new Error("Invalid URL");
	return url;
}

async function download(input: string, abort: AbortSignal) {
	const signal = AbortSignal.any([abort, AbortSignal.timeout(15_000)]);
	try {
		let url = subscriptionURL(input);
		for (let i = 0; i <= 3; i++) {
			const response = await fetch(url, {
				redirect: "manual",
				credentials: "omit",
				signal,
				headers: { "User-Agent": "Pier (Clash compatible)" },
			});
			const next = response.headers.get("location");
			if (next && [301, 302, 303, 307, 308].includes(response.status)) {
				await response.body?.cancel();
				url = subscriptionURL(next, url);
				continue;
			}
			return (await readLimited(response, 2 * 1024 * 1024)).toString("utf8");
		}
	} catch {
		// Fetch, URL and YAML errors may include the subscription token.
	}
	throw new PierProtocolError(
		"BAD_REQUEST",
		"无法读取订阅，请检查 HTTP(S) 地址、有效期和主机网络。订阅内容上限为 2 MiB。",
	);
}

/** Keep bindings through reordering and credential rotation. Never guess between duplicate names. */
function matchNodes(old: StoredNode[], fresh: StoredNode[]) {
	const key = (node: StoredNode) => JSON.stringify([node.protocol, node.name]);
	const groups = new Map<string, StoredNode[]>();
	const counts = new Map<string, number>();
	for (const node of old) {
		const k = key(node);
		const group = groups.get(k) ?? [];
		group.push(node);
		groups.set(k, group);
	}
	for (const node of fresh) counts.set(key(node), (counts.get(key(node)) ?? 0) + 1);
	for (const node of fresh) {
		const group = groups.get(key(node));
		if (!group?.length) continue;
		const found =
			group.length === 1 && counts.get(key(node)) === 1
				? group[0]
				: group.find((prev) => JSON.stringify(prev.outbound) === JSON.stringify(node.outbound));
		if (found) {
			node.id = found.id;
			group.splice(group.indexOf(found), 1);
		}
	}
}

export class XraySources {
	private readonly file: string;
	private readonly dir: string;
	private readonly embedded;
	private readonly routes = new Map<string, ProxyRoute>();
	private readonly tests = new Map<string, Promise<ProxyNodeTest>>();
	private readonly retained = new Map<ManagedSession, string>();
	private readonly abort = new AbortController();
	private sources: z.infer<typeof SourcesSchema> = [];
	private changing = false;
	private unreadable = false;

	constructor(
		pierDir: string,
		private readonly config: ConfigStore,
		private readonly sessions: () => ManagedSession[] = () => [],
	) {
		this.file = join(pierDir, "proxy-sources.json");
		this.dir = join(pierDir, "xray");
		this.embedded = embeddedXray(this.dir);
		if (existsSync(this.file)) {
			try {
				this.sources = SourcesSchema.parse(JSON.parse(readFileSync(this.file, "utf8")));
			} catch {
				this.unreadable = true;
			}
		}
	}

	private bound() {
		const ids = new Set(this.retained.values());
		for (const runtime of ["codex", "claude-code"] as const)
			for (const { proxy } of this.config.nativeAccounts(runtime))
				if (proxy?.startsWith("xray:")) ids.add(proxy.slice(5));
		return ids;
	}

	/** Existing CLI processes keep their old environment after editing a profile. */
	private retainSessionRoutes() {
		for (const session of this.sessions()) {
			if (this.retained.has(session) || !nativeRuntime(session.runtimeId)) continue;
			const account = this.config.nativeAccounts(session.runtimeId).find((a) => a.id === (session.accountId ?? "host"));
			if (account?.proxy?.startsWith("xray:")) this.retained.set(session, account.proxy.slice(5));
		}
	}

	sessionClosed(session: ManagedSession) {
		if (this.retained.delete(session)) this.collect();
	}

	private collect() {
		const bound = this.bound();
		for (const [id, route] of this.routes) {
			if (!bound.has(id)) {
				route.close();
				this.routes.delete(id);
			}
		}
	}

	private find(id: string) {
		for (const source of this.sources) {
			const node = source.nodes.find((n) => n.id === id);
			if (node) return node;
		}
		return undefined;
	}

	private get bundled() {
		return process.env.PIER_XRAY_PATH ? undefined : this.embedded;
	}

	private async binary() {
		return this.bundled?.prepare() ?? this.externalBinary();
	}

	private externalBinary() {
		const executable = xrayExecutable(this.dir);
		if (executable) return executable;
		throw new PierProtocolError(
			"CONFLICT",
			process.env.PIER_XRAY_PATH
				? "PIER_XRAY_PATH 指定的路径不可用，请检查可执行文件或取消该变量。"
				: "请先在「代理节点」安装 Xray，或在这台主机上设置 PIER_XRAY_PATH。",
		);
	}

	list(): ProxySources {
		if (this.unreadable)
			throw new PierProtocolError("CONFLICT", "无法读取主机的 proxy-sources.json，请检查文件后重启 Pier。");
		return {
			installed: !!this.bundled || !!xrayExecutable(this.dir),
			installable: !this.bundled && canInstallXray(),
			bundledVersion: this.bundled?.version,
			sources: this.sources.map(({ id, name, url, updatedAt, skipped, nodes }) => ({
				id,
				name,
				refreshable: !!url,
				updatedAt,
				skipped,
				nodes: nodes.map(publicNode),
			})),
		};
	}

	async change(change: ParsedMethodParams<"runtime.updateProxySources">) {
		if (this.changing) throw new PierProtocolError("CONFLICT", "正在更新代理节点，请稍后重试。");
		this.changing = true;
		try {
			if (this.unreadable) return this.list();
			if (change.action === "install") {
				if (!this.bundled && !xrayExecutable(this.dir)) await installXray(this.dir, this.abort.signal);
				return this.list();
			}
			const index = "id" in change ? this.sources.findIndex((s) => s.id === change.id) : -1;
			const old = this.sources[index];
			if ("id" in change && !old) throw new PierProtocolError("NOT_FOUND", "该来源已移除。");
			const sources = [...this.sources];
			if (change.action === "remove") {
				sources.splice(index, 1);
			} else {
				const name = change.action === "import" ? change.name : old?.name;
				if (!name || sources.some((s) => s !== old && s.name === name))
					throw new PierProtocolError("CONFLICT", "请使用其他来源名称。");
				const url = change.action === "import" ? (change.kind === "subscription" ? change.input : undefined) : old?.url;
				if (!url && change.action === "refresh")
					throw new PierProtocolError("BAD_REQUEST", "手动导入的节点没有订阅地址。");
				const data = url ? await download(url, this.abort.signal) : change.action === "import" ? change.input : "";
				const { nodes, skipped } = parseNodes(data);
				const source = { id: old?.id ?? randomUUID(), name, url, updatedAt: new Date().toISOString(), nodes, skipped };
				if (old) {
					matchNodes(old.nodes, nodes);
					const bound = this.bound();
					const active = nodes.filter((n) => bound.has(n.id));
					if (active.length) await checkNodes(await this.binary(), active);
					sources[index] = source;
				} else sources.push(source);
			}
			if (sources.reduce((n, s) => n + s.nodes.length, 0) > 5000)
				throw new PierProtocolError("CONFLICT", "这台主机最多可保存 5,000 个代理节点。");
			const remaining = new Map(sources.flatMap((s) => s.nodes.map((n) => [n.id, n] as const)));
			const bound = this.bound();
			if (old?.nodes.some((n) => bound.has(n.id) && !remaining.has(n.id)))
				throw new PierProtocolError(
					"CONFLICT",
					"该操作会移除正在使用的节点，已保留原配置。请先更换节点并关闭使用它的会话。",
				);
			this.abort.signal.throwIfAborted();
			writePrivateFile(this.file, JSON.stringify(sources));
			this.sources = sources;
			for (const [id, route] of this.routes) {
				const node = remaining.get(id);
				if (node) route.update(node);
				else {
					route.close();
					this.routes.delete(id);
				}
			}
			return this.list();
		} finally {
			this.changing = false;
		}
	}

	private async open(node: StoredNode) {
		if (this.routes.has(node.id)) return;
		const route = new ProxyRoute(node, () => this.binary());
		await route.open();
		if (this.abort.signal.aborted || this.routes.has(node.id) || this.find(node.id) !== node) route.close();
		else this.routes.set(node.id, route);
	}

	/** Share in-flight checks across clients but never cache an exit IP or bind a test node. */
	async test(id: string): Promise<ProxyNodeTest> {
		const node = this.find(id);
		if (!node) throw new PierProtocolError("NOT_FOUND", "节点已移除，请重新选择。");
		const pending = this.tests.get(id);
		if (pending) return pending;
		if (this.tests.size >= 4) throw new PierProtocolError("CONFLICT", "正在测试其他节点，请稍后重试。");
		if (!this.bundled) this.externalBinary();
		const test = this.probe(node).finally(() => this.tests.delete(id));
		this.tests.set(id, test);
		return test;
	}

	private async probe(node: StoredNode) {
		const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(12_000)]);
		const active = this.routes.get(node.id);
		if (!active && this.bound().has(node.id))
			throw new PierProtocolError("CONFLICT", "账号代理入口不可用，请重新保存该节点。");
		const route = active ?? new ProxyRoute(node, () => this.binary());
		try {
			if (!active) await route.open();
			signal.throwIfAborted();
			const result = await probeProxy(route.url, signal);
			if (this.find(node.id) !== node) throw new PierProtocolError("CONFLICT", "节点已更新，请重新测试。");
			return result;
		} catch (e) {
			if (signal.aborted) throw new PierProtocolError("TIMEOUT", "节点测试超时或已中止。");
			if (e instanceof PierProtocolError) throw e;
			throw new PierProtocolError("CONFLICT", "无法通过节点连接检测服务，请检查节点和网络。");
		} finally {
			if (!active) route.close();
		}
	}

	async restore() {
		for (const id of this.bound()) {
			const node = this.find(id);
			if (node) await this.open(node).catch(() => {});
		}
	}

	/** Commit synchronously after the asynchronous preflight so a concurrent refresh cannot orphan a binding. */
	async bind<T>(value: string | undefined | null, commit: (proxy: string | null) => T): Promise<T> {
		// A pre-1.98 desktop may send back the loopback address while renaming an account.
		for (const [id, route] of this.routes) if (route.url === value) value = `xray:${id}`;
		try {
			if (value?.startsWith("xray:")) {
				const node = this.find(value.slice(5));
				if (!node) throw new PierProtocolError("NOT_FOUND", "节点已移除，请重新选择。");
				await checkNodes(await this.binary(), [node]);
				await this.open(node);
				if (this.find(node.id) !== node || this.changing || !this.routes.has(node.id))
					throw new PierProtocolError("CONFLICT", "代理节点正在更新或已更改，请重新选择。");
			}
			this.abort.signal.throwIfAborted();
			if (this.routes.size) this.retainSessionRoutes();
			return commit(value ?? null);
		} finally {
			if (this.routes.size) this.collect();
		}
	}

	describe(value?: string): Pick<NativeAccount, "proxy" | "proxyNode"> {
		if (!value?.startsWith("xray:")) return { proxy: value };
		const id = value.slice(5);
		const node = this.find(id);
		return {
			proxy: this.routes.get(id)?.url,
			proxyNode: node ? publicNode(node) : { id, name: "节点不可用", protocol: "Xray" },
		};
	}

	resolve(value?: string) {
		if (!value?.startsWith("xray:")) return value;
		if (!this.bundled) this.externalBinary();
		const url = this.routes.get(value.slice(5))?.url;
		if (!url) throw new PierProtocolError("CONFLICT", "代理节点不可用，请在「账号管理」中重新选择。");
		return url;
	}

	shutdown() {
		this.abort.abort();
		for (const route of this.routes.values()) route.close();
		this.routes.clear();
		this.retained.clear();
	}
}
