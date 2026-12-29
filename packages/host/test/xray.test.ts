import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountProxySettingSchema, accountProxyEnv } from "@pier/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installXray, readLimited } from "../src/xray/install.ts";
import { parseNodes } from "../src/xray/nodes.ts";
import { checkNodes } from "../src/xray/route.ts";

const uuid = randomUUID();
const base64 = (text: string) => Buffer.from(text).toString("base64url");
const links = [
	"socks5://user:p%40ss%3Aword@[::1]:1080#Local",
	"http://user:password@proxy.test:3128",
	"https://user:password@proxy.test",
	`vless://${uuid}@proxy.test:443?security=tls&type=ws&host=abc.test&path=%2Fws#%E6%B5%8B%E8%AF%95`,
	`vless://${uuid}@proxy.test:443?security=reality&pbk=${Buffer.alloc(32, 5).toString("base64url")}&sid=ab&sni=example.test&flow=xtls-rprx-vision`,
	`vmess://${base64(JSON.stringify({ add: "proxy.test", port: "443", id: uuid, net: "ws", ps: "VM", tls: "tls" }))}`,
	"trojan://p%40ss@proxy.test:443?sni=abc.test&type=grpc&serviceName=echo",
	`ss://${base64("aes-256-gcm:p@ss:word")}@proxy.test:8388#ss`,
	`ss://${base64("aes-128-gcm:p@ss:word@proxy.test:8388")}#legacy`,
];

describe("Xray subscriptions", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("keeps node references out of copied commands and proxy variables", () => {
		const key = `xray:${uuid}`;
		expect(AccountProxySettingSchema.parse(key)).toBe(key);
		expect(() => accountProxyEnv(key)).toThrow();
		for (const value of ["xray:../../path", `${key}\ncmd`, links[0], "http://proxy.test/sub?token=secret"])
			expect(AccountProxySettingSchema.safeParse(value).success).toBe(false);
	});

	it("converts plain, wrapped base64 and URL-safe base64 feeds to flat Xray outbounds", () => {
		const input = links.join("\r\n");
		for (const text of [input, base64(input), Buffer.from(input).toString("base64").replace(/.{48}/g, "$&\n")]) {
			const { nodes, skipped } = parseNodes(text);
			expect(skipped).toBe(0);
			expect(nodes).toHaveLength(links.length);
			expect(nodes[0]).toMatchObject({
				name: "Local",
				outbound: { protocol: "socks", settings: { address: "::1", port: 1080, user: "user", pass: "p@ss:word" } },
			});
			expect(nodes[1]?.outbound.settings).toMatchObject({ user: "user", pass: "password" });
			expect(nodes[2]?.outbound).toMatchObject({
				protocol: "http",
				settings: { port: 443 },
				streamSettings: { security: "tls" },
			});
			expect(nodes[3]).toMatchObject({
				name: "测试",
				outbound: {
					settings: { id: uuid, encryption: "none" },
					streamSettings: { network: "ws", wsSettings: { host: "abc.test", path: "/ws" } },
				},
			});
			expect(nodes[4]?.outbound.streamSettings).toMatchObject({
				security: "reality",
				realitySettings: { shortId: "ab", serverName: "example.test", fingerprint: "chrome" },
			});
			expect(nodes[5]?.outbound.settings).toMatchObject({ id: uuid, security: "auto" });
			expect(nodes[6]?.outbound.streamSettings).toMatchObject({
				security: "tls",
				grpcSettings: { serviceName: "echo" },
			});
			for (const node of nodes.slice(7))
				expect(node.outbound.settings).toMatchObject({ password: "p@ss:word", port: 8388 });
		}
	});

	it("uses only supported Clash fields and skips unsupported transports, plugins, and missing credentials", () => {
		const { nodes, skipped } = parseNodes(`
proxies:
  - {name: Office, type: socks5, server: localhost, port: 1080, username: u, password: secret, listen: 0.0.0.0}
  - {name: T, type: trojan, server: proxy.test, port: 443, password: secret, sni: a.test, skip-cert-verify: true}
  - {name: B, type: vmess, server: proxy.test, port: 443, uuid: ${uuid}, network: ws, tls: true, ws-opts: {path: /test, headers: {Host: ws.test}}}
  - {type: hysteria2, server: example.test, port: 443}
  - {type: vless, server: example.test, port: 443}
  - {type: socks5, server: localhost, port: 65536}
  - {type: trojan, server: example.test, port: 443, network: unknown, password: secret}
  - {type: ss, server: example.test, port: 443, plugin: test, password: secret, cipher: aes-256-gcm}
rules: [MATCH,DIRECT]
inbounds: [{listen: 0.0.0.0, port: 1234}]
`);
		expect(nodes.map((n) => n.name)).toEqual(["Office", "T", "B"]);
		expect(skipped).toBe(5);
		expect(JSON.stringify(nodes)).not.toMatch(/listen|0\.0\.0\.0|MATCH|allowInsecure/);
		expect(nodes[1]?.outbound.streamSettings).toMatchObject({ security: "tls", tlsSettings: { serverName: "a.test" } });
		expect(nodes[2]?.outbound.streamSettings).toMatchObject({ wsSettings: { path: "/test", host: "ws.test" } });
	});

	it("rejects invalid and oversized feeds and never echoes their text", async () => {
		for (const text of [
			"proxies: [private-token",
			"file:///private-token",
			"https://example.test/sub?token=private-token",
			'{"outbounds":[{"protocol":"freedom"}]}',
			"socks5://bad:0\n".repeat(2001),
		]) {
			expect(() => parseNodes(text)).toThrow(
				expect.objectContaining({ code: "BAD_REQUEST", message: expect.not.stringContaining("private-token") }),
			);
		}
		await expect(readLimited(new Response("12345"), 4)).rejects.toThrow();
	});

	it.skipIf(
		!["linux", "win32", "darwin"].includes(process.platform) ||
			!["arm64", "x64"].includes(process.arch) ||
			!!process.env.PIER_XRAY_PATH,
	)("rejects unverified Xray archives before extraction and cleans staging", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pier-xray-check-"));
		try {
			vi.stubGlobal("fetch", async () =>
				Object.defineProperty(new Response("not-a-release"), "url", { value: "https://example.test/xray.zip" }),
			);
			await expect(installXray(dir, new AbortController().signal)).rejects.toThrow("SHA-256");
			expect(readdirSync(dir)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.runIf(process.env.PIER_TEST_XRAY)("validates every supported outbound with the real core", async () => {
		await checkNodes(process.env.PIER_TEST_XRAY ?? "", parseNodes(links.join("\n")).nodes);
	});
});
