import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseToml } from "@decimalturn/toml-patch";
import type { PierClient } from "@pier/client";
import { ResourceMethodSchemas } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Recorder, startTestHost, type TestHost } from "./helpers.ts";

const target = { runtime: "codex" } as const;
const id = "demo@local-mkt";
const body = "---\nname: hello\ndescription: Say hello\n---\n\nHello\n";
const config = `# keep this comment
model = "test"

[plugins."demo@local-mkt"]
enabled = true

[plugins."demo@local-mkt".mcp_servers.docs]
enabled = false
`;

function put(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

describe("Codex plugins", () => {
	let root: string;
	let home: string;
	let user: string;
	let path: string;
	let t: TestHost;
	let client: PierClient;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "pier-codex-plugins-")));
		home = join(root, ".codex");
		user = join(home, "config.toml");
		path = join(home, "plugins", "cache", "local-mkt", "demo", "1.2.3");
		put(user, config);
		put(
			join(path, ".codex-plugin", "plugin.json"),
			JSON.stringify({
				name: "demo",
				version: "1.2.3",
				description: "A demo",
				author: { name: "Pier" },
				skills: ["./skills/", "../outside"],
				mcpServers: "./.mcp.json",
				hooks: {},
			}),
		);
		put(join(path, "skills", "greet", "SKILL.md"), body);
		put(
			join(path, ".mcp.json"),
			JSON.stringify({ mcpServers: { docs: { command: "demo-tool", env: { KEY: "private-value" } } } }),
		);
		// A directory without an installation entry must not be mistaken for an installed plugin.
		put(join(home, "plugins", "cache", "local-mkt", "old", "1.0.0", "plugin.json"), '{"name":"old"}');
	});

	afterEach(async () => {
		await t?.close();
		rmSync(root, { recursive: true, force: true });
	});

	async function start(executable?: string) {
		t = await startTestHost({
			resourceHome: root,
			agentConfigDirs: { codex: home },
			agents: { codex: executable ? { executable } : false },
		});
		client = await t.connect();
	}

	it("lists configured offline installations, plugin resources and their independent overrides", async () => {
		await start();
		const listed = await client.request("plugins.list", target);
		expect(listed.items).toEqual([
			{
				...target,
				id,
				name: "demo",
				marketplace: "local-mkt",
				scope: "user",
				version: "1.2.3",
				description: "A demo",
				author: "Pier",
				path,
				enabled: true,
				contents: { skills: 1, commands: 0, agents: 0, mcpServers: 1, hooks: true },
			},
		]);
		const skill = join(path, "skills", "greet", "SKILL.md");
		expect((await client.request("skills.list", target)).items.find((s) => s.plugin === id)).toMatchObject({
			name: "demo:hello",
			editable: false,
			deletable: false,
			enabled: true,
			path: skill,
		});
		expect((await client.request("skills.read", { ...target, path: skill })).text).toBe(body);
		await expect(client.request("skills.delete", { ...target, path: skill })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect((await client.request("mcp.list", target)).items).toMatchObject([
			{ name: "plugin:demo:docs", plugin: id, enabled: false },
		]);
		await client.request("skills.setEnabled", { ...target, path: skill, enabled: false });
		expect((await client.request("skills.list", target)).items.find((s) => s.plugin === id)?.enabled).toBe(false);
		await expect(client.request("plugins.uninstall", { ...target, id })).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("未找到 Codex"),
		});
		expect(existsSync(skill)).toBe(true);
	});

	it("writes an explicit project override without changing the user's switch or unrelated settings", async () => {
		await start();
		const workspaceId = (await client.request("workspace.add", { path: t.workspaceDir })).workspace.id;
		const scoped = { ...target, workspaceId };
		const project = join(t.workspaceDir, ".codex", "config.toml");
		put(project, '# project\nmodel = "other"\n');
		const events = new Recorder();
		client.onEvent(events.handler);
		const changed = events.waitForType("resources.changed");
		expect(await client.request("plugins.setEnabled", { ...scoped, id, enabled: false })).toEqual({ changed: true });
		expect((await changed).event).toEqual({ type: "resources.changed", ...scoped });
		expect(readFileSync(user, "utf8")).toBe(config);
		expect(readFileSync(project, "utf8")).toContain("# project");
		expect(parseToml(readFileSync(project, "utf8"))).toMatchObject({
			model: "other",
			plugins: { [id]: { enabled: false } },
		});
		expect((await client.request("plugins.list", scoped)).items[0]?.enabled).toBe(false);
		expect((await client.request("plugins.list", target)).items[0]?.enabled).toBe(true);
		expect((await client.request("skills.list", scoped)).items.some((s) => s.plugin === id)).toBe(false);
		expect((await client.request("mcp.list", scoped)).items).toEqual([]);
		await client.request("plugins.setEnabled", { ...target, id, enabled: false });
		expect(readFileSync(user, "utf8")).toContain("# keep this comment");
		expect(parseToml(readFileSync(user, "utf8"))).toMatchObject({
			model: "test",
			plugins: { [id]: { enabled: false, mcp_servers: { docs: { enabled: false } } } },
		});
		expect(await client.request("plugins.setEnabled", { ...target, id, enabled: false })).toEqual({ changed: false });
		await expect(
			client.request("plugins.setEnabled", { ...target, id: "old@local-mkt", enabled: true }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		put(project, "[broken");
		await expect(client.request("plugins.setEnabled", { ...scoped, id, enabled: true })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readFileSync(project, "utf8")).toBe("[broken");
	});

	// Exercise the actual app-server handshake and the CLI without running a developer's Codex or contacting any marketplace.
	it.runIf(process.platform !== "win32")(
		"uses Codex's active version, respects policy and delegates global add/remove to the configured CLI",
		async () => {
			// Multiple cached versions: only the one marked installed should contribute resources.
			put(join(path, "..", "outside", "SKILL.md"), body);
			const executable = join(root, "fake-codex.mjs");
			put(
				executable,
				`#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
const [cmd,action,id,...rest]=process.argv.slice(2);
if (cmd==='--version') console.log("codex-cli 0.180.0");
else if(cmd==="app-server"){
  for await(const line of createInterface({input:process.stdin})){
    const request=JSON.parse(line);
    if(request.id==null) continue;
    const result=request.method==="plugin/installed" ? {marketplaces:[{plugins:[
      {id:"demo@local-mkt",localVersion:"1.2.3",installed:true,enabled:true},
      {id:"old@local-mkt",installed:false,enabled:false},
      {id:"org@remote",installed:true,enabled:false,installPolicySource:"WORKSPACE_SETTING",interface:{shortDescription:"Managed"}}
    ]}]} : {};
    console.log(JSON.stringify({id:request.id,result}));
  }
} else if(cmd==="plugin"){
  appendFileSync(join(process.env.CODEX_HOME,"calls"),[cmd,action,id,...rest].join(" ")+"\\n");
  if(id==="invalid@local-mkt"){console.error("private-value");process.exit(1);}
  console.log(JSON.stringify({pluginId:id}));
}
`,
			);
			chmodSync(executable, 0o755);
			await start(executable);
			const listed = await client.request("plugins.list", target);
			expect(listed.errors).toEqual([]);
			expect(listed.items).toMatchObject([
				{ id, version: "1.2.3", path, contents: { skills: 1 } },
				{ id: "org@remote", readOnlyReason: "由工作区管理", description: "Managed", enabled: false },
			]);
			expect(JSON.stringify(listed)).not.toContain("private-value");
			const managed = { ...target, id: "org@remote" };
			await expect(client.request("plugins.setEnabled", { ...managed, enabled: true })).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(client.request("plugins.uninstall", managed)).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(client.request("plugins.uninstall", { ...target, id, keepData: true })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			await expect(client.request("plugins.uninstall", { ...target, id: "old@local-mkt" })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			await expect(client.request("plugins.uninstall", { ...target, id: "--flag@local-mkt" })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(existsSync(join(home, "calls"))).toBe(false);
			await expect(client.request("plugins.install", { ...target, id: "invalid@local-mkt" })).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.not.stringContaining("private-value"),
			});
			expect(await client.request("plugins.install", { ...target, id: "new@local-mkt" })).toEqual({ installed: true });
			expect(await client.request("plugins.uninstall", { ...target, id })).toEqual({ uninstalled: true });
			expect(readFileSync(join(home, "calls"), "utf8")).toBe(
				"plugin add invalid@local-mkt --json\nplugin add new@local-mkt --json\nplugin remove demo@local-mkt --json\n",
			);
		},
	);
});

it("accepts only global, unambiguous Codex selectors for installation", () => {
	const schema = ResourceMethodSchemas["plugins.install"];
	expect(schema.safeParse({ ...target, id }).success).toBe(true);
	expect(schema.safeParse({ ...target, id, workspaceId: "project" }).success).toBe(false);
	expect(schema.safeParse({ runtime: "claude-code", id }).success).toBe(false);
	for (const value of ["demo", "../bad@market", "demo@..", "--flag@market", "name@a@b", "a@b&&bad", "a@b c"]) {
		expect(schema.safeParse({ ...target, id: value }).success).toBe(false);
	}
});
