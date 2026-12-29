import { once } from "node:events";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexRuntime } from "../src/codex/codex-runtime.ts";
import { XraySources } from "../src/xray/sources.ts";
import { startTestHost } from "./helpers.ts";

async function listen(server: Server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	return address.port;
}

async function tunnel(proxy: string) {
	const client = connect(Number(new URL(proxy).port), "127.0.0.1");
	client.setTimeout(5000, () => client.destroy(new Error("proxy timeout")));
	try {
		client.write("CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n");
		const [response] = await once(client, "data");
		expect(response.toString()).toMatch(/^HTTP\/1\.1 200/);
		client.write("ping");
		const [data] = await once(client, "data");
		return data.toString();
	} finally {
		client.destroy();
	}
}

describe("account proxy sources on the selected Host", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("does not expose source secrets or switch to direct access when Xray is unavailable", async () => {
		const t = await startTestHost({ agents: { codex: { executable: process.execPath } } });
		vi.stubEnv("PIER_XRAY_PATH", join(t.root, "missing"));
		try {
			const c = await t.connect();
			const api = "runtime.updateProxySources";
			await expect(
				c.request(api, { action: "import", kind: "subscription", name: "bad", input: "file:///private-token" }),
			).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.not.stringContaining("private-token") });
			const result = await c.request(api, {
				action: "import",
				name: "work",
				kind: "nodes",
				input: "socks5://alice:secret@127.0.0.1:1080#Office\ninvalid",
			});
			const source = result.sources[0];
			expect(source).toMatchObject({ skipped: 1, refreshable: false, nodes: [{ name: "Office", protocol: "SOCKS5" }] });
			expect(JSON.stringify(result)).not.toMatch(/alice|secret|socks5:\/\//);
			const file = join(t.root, "pier", "proxy-sources.json");
			if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
			expect(new XraySources(t.host.pierDir, t.host.config).list()).toEqual(result);
			const proxy = `xray:${source?.nodes[0]?.id}`;
			await expect(c.request("runtime.testProxyNode", { id: source?.nodes[0]?.id ?? "" })).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await c.request("runtime.setAccountProxy", { runtime: "codex", proxy: "https://original.test" });
			await expect(c.request("runtime.setAccountProxy", { runtime: "codex", proxy })).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(t.host.config.accountProxy("codex")).toBe("https://original.test");
			if (!source) throw new Error("missing source");
			await c.request(api, { action: "remove", id: source.id });
			await expect(
				c.request("runtime.updateAccount", { runtime: "codex", change: { action: "create", name: "account", proxy } }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(t.host.config.nativeAccounts("codex")).toHaveLength(1);
		} finally {
			await t.close();
		}
	});

	it.skipIf(process.platform === "win32" && !process.env.PIER_TEST_XRAY)(
		"preserves active bindings through refresh, restarts, CLI launches and edits",
		async () => {
			const server = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
			const env = { ...process.env, OPENAI_BASE_URL: "", FAKE_CODEX_DIR: "" };
			const t = await startTestHost({
				agents: {
					codex: { executable: process.execPath, args: [server], env },
					claudeCode: { executable: process.execPath },
				},
			});
			env.FAKE_CODEX_DIR = t.root;
			const core = join(t.root, "xray");
			writeFileSync(core, '#!/bin/sh\ncat >/dev/null\n[ "$2" = "-test" ]\n', { mode: 0o700 });
			vi.stubEnv("PIER_XRAY_PATH", process.env.PIER_TEST_XRAY ?? core);
			const one = "socks5://alice:password@127.0.0.1:1080#Office";
			const two = "http://127.0.0.1:8999#Other";
			let content = `${one}\n${two}`;
			const feed = httpServer((req, res) => {
				if (req.url?.startsWith("/feed")) {
					res.writeHead(302, { Location: "/data" });
					res.end();
				} else res.end(Buffer.from(content).toString("base64"));
			});
			const url = `http://127.0.0.1:${await listen(feed)}/feed?token=private-token`;
			try {
				const c = await t.connect();
				const api = "runtime.updateProxySources";
				const imported = await c.request(api, { action: "import", kind: "subscription", name: "work", input: url });
				const source = imported.sources[0];
				if (!source) throw new Error("missing source");
				const node = source.nodes[0];
				const proxy = `xray:${node?.id}`;
				const host = await c.request("runtime.setAccountProxy", { runtime: "claude-code", proxy });
				const { accounts } = await c.request("runtime.updateAccount", {
					runtime: "codex",
					change: { action: "create", name: "A", proxy },
				});
				const account = accounts[1];
				expect(account?.proxyNode).toEqual(node);
				expect(host.proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
				expect(account?.proxy).toEqual(host.proxy);
				expect(JSON.stringify([accounts, host, imported, await c.request("runtime.proxySources")])).not.toMatch(
					/alice|password|private-token/,
				);
				const config = readFileSync(join(t.host.pierDir, "config.json"), "utf8");
				expect(config).toContain(proxy);
				expect(config).not.toMatch(/127\.0\.0\.1|private-token|password/);
				const reopened = new XraySources(t.host.pierDir, t.host.config);
				try {
					await reopened.restore();
					expect(reopened.resolve(proxy)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
					expect(reopened.resolve(proxy)).not.toBe(host.proxy);
				} finally {
					reopened.shutdown();
				}
				const { workspace } = await c.request("workspace.add", { path: t.workspaceDir });
				const { session } = await c.request("session.create", {
					workspaceId: workspace.id,
					runtime: "codex",
					accountId: account?.id,
				});
				const agent = t.host.pool.accountRuntime("codex", account?.id) as CodexRuntime;
				expect(await agent.server(account?.proxy).request("fake/network", {})).toMatchObject({ proxy: host.proxy });
				content = `${two}\n${one.replace("password", "rotated")}`;
				const refresh = () => c.request(api, { action: "refresh", id: source.id });
				const result = await refresh();
				expect(result.sources[0]?.nodes[1]).toEqual(node);
				expect(readFileSync(join(t.host.pierDir, "proxy-sources.json"), "utf8")).toContain("rotated");
				content = "invalid";
				await expect(refresh()).rejects.toMatchObject({ code: "BAD_REQUEST" });
				content = two;
				await expect(refresh()).rejects.toMatchObject({ code: "CONFLICT" });
				expect(await c.request("runtime.proxySources")).toEqual(result);
				const remove = () => c.request(api, { action: "remove", id: source.id });
				await expect(remove()).rejects.toMatchObject({ code: "CONFLICT" });
				await c.request("runtime.setAccountProxy", { runtime: "claude-code", proxy: null });
				if (!account) throw new Error("missing account");
				await c.request("runtime.updateAccount", {
					runtime: "codex",
					change: { action: "edit", id: account.id, name: "A", proxy: null },
				});
				await expect(remove()).rejects.toMatchObject({ code: "CONFLICT" });
				await c.request("session.close", { sessionId: session.id });
				expect((await remove()).sources).toEqual([]);
			} finally {
				feed.close();
				await t.close();
			}
		},
	);

	it.runIf(process.env.PIER_TEST_XRAY)(
		"relays concurrent CLI tunnels through a local authenticated SOCKS5 fixture",
		async () => {
			const t = await startTestHost({ agents: { codex: { executable: process.execPath } } });
			vi.stubEnv("PIER_XRAY_PATH", process.env.PIER_TEST_XRAY);
			const seen: Buffer[] = [];
			const socks = createServer((socket) => {
				let step = 0;
				socket.on("error", () => socket.destroy());
				socket.on("data", (data) => {
					if (step === 0) socket.write(Buffer.from([5, 2]));
					if (step === 1) {
						seen.push(Buffer.from(data));
						socket.write(Buffer.from([1, 0]));
					}
					if (step === 2) socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 12, 34]));
					if (step === 3) socket.write("pong");
					step++;
				});
			});
			try {
				const port = await listen(socks);
				const c = await t.connect();
				const result = await c.request("runtime.updateProxySources", {
					action: "import",
					kind: "nodes",
					name: "test",
					input: `socks5://foo:bar@127.0.0.1:${port}#test`,
				});
				const { proxy } = await c.request("runtime.setAccountProxy", {
					runtime: "codex",
					proxy: `xray:${result.sources[0]?.nodes[0]?.id}`,
				});
				if (!proxy) throw new Error("Missing proxy");
				expect(await Promise.all([tunnel(proxy), tunnel(proxy)])).toEqual(["pong", "pong"]);
				expect(seen.map((s) => s.toString())).toEqual(["\x01\x03foo\x03bar", "\x01\x03foo\x03bar"]);
				await c.request("runtime.setAccountProxy", { runtime: "codex", proxy: null });
				await expect(tunnel(proxy)).rejects.toMatchObject({ code: "ECONNREFUSED" });
			} finally {
				await t.close();
				socks.close();
			}
		},
	);
});
