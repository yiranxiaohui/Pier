import { readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { PluginInfo } from "@pier/protocol";
import type { ClaudePlugins } from "./claude-plugins.ts";
import type { CodexPlugins } from "./codex-plugins.ts";
import { type JsonObject, object, readJson } from "./resource-files.ts";

export type PluginManagers = { "claude-code": ClaudePlugins; codex: CodexPlugins };

/** A visible installation, with what Pier lists from it besides the summary. */
export interface InstalledPlugin extends PluginInfo {
	/** Skill directories, each holding a `SKILL.md` (any case). */
	skills: Array<{ dir: string; file: string }>;
	mcpServers: Array<{ name: string; config: JsonObject; path: string; enabled?: boolean }>;
	/** Installed by managed (organization) settings: listed as `user`, but not the user's to uninstall. */
	managed: boolean;
}

function failure(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** The `SKILL.md` of a skill directory; Claude Code accepts any case. */
function skillFile(dir: string): string | undefined {
	try {
		const name = readdirSync(dir).find((entry) => /^skill\.md$/i.test(entry));
		return name ? join(dir, name) : undefined;
	} catch {
		return undefined;
	}
}

/** Markdown files below `path` (or `path` itself), as Claude Code loads commands and agents. */
function markdownFiles(path: string, depth = 0): number {
	if (depth > 8) return 0;
	try {
		if (!statSync(path).isDirectory()) return path.toLowerCase().endsWith(".md") ? 1 : 0;
		return readdirSync(path).reduce((sum, entry) => sum + markdownFiles(join(path, entry), depth + 1), 0);
	} catch {
		return 0;
	}
}

/** Both native plugin formats package skills and MCP definitions relative to the installation. */
export function describePlugin(
	{
		runtime,
		id,
		path: root,
		scope,
		enabled,
		managed,
		version: installedVersion,
	}: Pick<InstalledPlugin, "runtime" | "id" | "path" | "scope" | "enabled" | "managed"> & { version?: unknown },
	errors: string[],
): InstalledPlugin {
	const codex = runtime === "codex";
	// Marketplace files may refer to other files inside this package, never to host files outside it.
	function inside(path: string): boolean {
		if (!root) return false;
		try {
			const rel = relative(realpathSync(root), realpathSync(path));
			return !rel.startsWith("..") && !isAbsolute(rel);
		} catch {
			return false;
		}
	}
	const manifests = codex
		? ["plugin.json", ".codex-plugin/plugin.json", ".claude-plugin/plugin.json"]
		: [".claude-plugin/plugin.json"];
	const manifestPath = manifests.map((path) => join(root, path)).find(inside);
	let manifest: JsonObject = {};
	if (manifestPath) {
		try {
			manifest = readJson(manifestPath);
			if (codex) manifest = { ...manifest, ...object(object(manifest.extensions)["com.openai"]) };
		} catch (error) {
			errors.push(failure(error));
		}
	}
	const at = id.lastIndexOf("@");
	const name =
		!codex && typeof manifest.name === "string" && manifest.name ? manifest.name : at > 0 ? id.slice(0, at) : id;
	// Manifest paths are relative to the plugin and supplement its default folders.
	const paths = (value: unknown): string[] =>
		(typeof value === "string" ? [value] : Array.isArray(value) ? value : [])
			.filter((p): p is string => typeof p === "string" && Boolean(p))
			.map((p) => resolve(root, p))
			.filter((p) => !relative(root, p).startsWith("..") && !isAbsolute(relative(root, p)) && inside(p));

	const skills: InstalledPlugin["skills"] = [];
	const seen = new Set<string>();
	const addSkill = (dir: string) => {
		const file = skillFile(dir);
		if (file && inside(file) && !seen.has(dir)) {
			seen.add(dir);
			skills.push({ dir, file });
		}
	};
	for (const folder of new Set([join(root, "skills"), ...paths(manifest.skills)])) {
		if (!inside(folder) || !isDir(folder)) continue;
		if (skillFile(folder)) {
			addSkill(folder);
			continue;
		}
		try {
			for (const child of readdirSync(folder).sort()) if (isDir(join(folder, child))) addSkill(join(folder, child));
		} catch (error) {
			errors.push(`无法读取插件 ${id} 的技能目录：${folder}（${failure(error)}）`);
		}
	}

	const servers = new Map<string, { config: JsonObject; path: string }>();
	const addServers = (value: JsonObject, path: string) => {
		// `.mcp.json` either wraps its servers in `mcpServers` or is the map itself.
		const map = value.mcpServers && typeof value.mcpServers === "object" ? object(value.mcpServers) : value;
		for (const [server, config] of Object.entries(map))
			if (config && typeof config === "object" && !Array.isArray(config))
				servers.set(server, { config: config as JsonObject, path });
	};
	const readServers = (path: string) => {
		try {
			if (inside(path)) addServers(readJson(path), path);
		} catch (error) {
			errors.push(failure(error));
		}
	};
	if (codex && inside(join(root, "mcp.json"))) readServers(join(root, "mcp.json"));
	else readServers(join(root, ".mcp.json"));
	for (const source of Array.isArray(manifest.mcpServers) ? manifest.mcpServers : [manifest.mcpServers]) {
		if (typeof source === "string") {
			const [path] = paths(source);
			if (path?.toLowerCase().endsWith(".json")) readServers(path);
		} else if (manifestPath && source && typeof source === "object") addServers({ mcpServers: source }, manifestPath);
	}

	const count = (folder: string, extra: unknown) =>
		[join(root, folder), ...paths(extra)].reduce((sum, path) => sum + markdownFiles(path), 0);
	const author =
		typeof manifest.author === "string"
			? manifest.author
			: typeof object(manifest.author).name === "string"
				? (object(manifest.author).name as string)
				: undefined;
	const version = [manifest.version, installedVersion].find(
		(v): v is string => typeof v === "string" && Boolean(v) && v !== "unknown",
	);
	return {
		runtime,
		id,
		name,
		marketplace: at > 0 ? id.slice(at + 1) : "",
		description: typeof manifest.description === "string" ? manifest.description : "",
		...(version ? { version } : {}),
		...(author ? { author } : {}),
		scope,
		path: root,
		enabled,
		contents: {
			skills: skills.length,
			commands: codex ? 0 : count("commands", manifest.commands),
			agents: codex ? 0 : count("agents", manifest.agents),
			mcpServers: servers.size,
			hooks: inside(join(root, "hooks", "hooks.json")) || manifest.hooks !== undefined,
		},
		skills,
		mcpServers: [...servers].map(([server, value]) => ({ name: server, ...value })),
		managed,
	};
}
