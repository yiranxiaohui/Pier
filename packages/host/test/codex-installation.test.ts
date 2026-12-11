import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CodexInstallPaths,
	codexInstallPaths,
	legacyCodexPaths,
	selectCodexRelease,
	withCodexInstallLock,
} from "../src/runtimes/codex-installation.ts";
import { AgentInstaller, installationTarget } from "../src/runtimes/installation.ts";
import { configureInstallationPath } from "../src/runtimes/installation-path.ts";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const unix = process.platform !== "win32";
const hasFlock = unix && spawnSync("flock", ["--version"]).status === 0;

/** Writes a package like the official `codex-package-<target>.tar.gz` whose `codex` reports `version`. */
function writePackage(directory: string, version: string) {
	mkdirSync(join(directory, "bin"), { recursive: true });
	mkdirSync(join(directory, "codex-path"));
	mkdirSync(join(directory, "codex-resources"));
	writeFileSync(join(directory, "codex-package.json"), JSON.stringify({ layoutVersion: 1, version }));
	writeFileSync(join(directory, "bin", "codex"), `#!/bin/sh\necho "codex-cli ${version}"\n`, { mode: 0o644 });
	writeFileSync(join(directory, "bin", "codex-code-mode-host"), "host", { mode: 0o644 });
	writeFileSync(join(directory, "codex-path", "rg"), "rg", { mode: 0o644 });
	writeFileSync(join(directory, "codex-resources", "bwrap"), "bwrap", { mode: 0o644 });
}

describe("Codex in the official standalone layout", () => {
	let root: string;
	let paths: CodexInstallPaths;
	const installers: AgentInstaller[] = [];
	const children: ChildProcess[] = [];
	const target = installationTarget().codex;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pier-codex-"));
		paths = codexInstallPaths({ home: root });
		vi.stubEnv("PATH", process.env.PATH ?? "");
	});
	afterEach(async () => {
		await Promise.all(installers.splice(0).map((i) => i.shutdown()));
		for (const child of children.splice(0)) child.kill();
		vi.useRealTimers();
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});
	const create = (options: ConstructorParameters<typeof AgentInstaller>[1] = {}) => {
		const installer = new AgentInstaller(join(root, "pier-agents"), {
			homeDirectory: root,
			configurePath: (bin, options) => configureInstallationPath(bin, { ...options, platform: "linux", env: {} }),
			...options,
		});
		installers.push(installer);
		return installer;
	};
	/** GitHub's latest Codex release, serving a package of `version`. */
	const releases = (version: string) => {
		const fixture = join(root, `fixture-${version}`);
		writePackage(fixture, version);
		const archive = join(root, `fixture-${version}.tar.gz`);
		execFileSync("tar", ["-czf", archive, "-C", fixture, "."]);
		rmSync(fixture, { recursive: true });
		const bytes = readFileSync(archive);
		const url = `https://github.com/openai/codex/releases/download/rust-v${version}/codex-package-${target}.tar.gz`;
		return vi.fn<typeof fetch>(async (request) =>
			String(request).endsWith("/latest")
				? Response.json({
						tag_name: `rust-v${version}`,
						assets: [
							{ name: `codex-package-${target}.tar.gz`, browser_download_url: url, digest: `sha256:${sha256(bytes)}` },
						],
					})
				: new Response(new Uint8Array(bytes)),
		);
	};
	const finished = async (installer: AgentInstaller) => {
		await vi.waitFor(() => expect(["ready", "error"]).toContain(installer.status("codex").state), { timeout: 5_000 });
		return installer.status("codex");
	};
	/** What install.sh leaves: a release, `current` and the public command. */
	const officialInstall = (version: string) => {
		const release = join(paths.releases, `${version}-${target}`);
		writePackage(release, version);
		execFileSync("chmod", ["+x", join(release, "bin", "codex")]);
		symlinkSync("bin/codex", join(release, "codex"));
		symlinkSync(release, paths.current);
		mkdirSync(paths.bin, { recursive: true });
		symlinkSync(join(paths.current, "bin", "codex"), paths.executable);
		return release;
	};
	/** What Pier 0.3.29 left on macOS and Linux: a release in `~/.local/share/codex/versions`. */
	const legacyInstall = (version: string) => {
		const release = join(legacyCodexPaths(root).versions, `${version}-0c8f`);
		writePackage(release, version);
		execFileSync("chmod", ["+x", join(release, "bin", "codex")]);
		mkdirSync(join(root, ".local", "bin"), { recursive: true });
		// It replaced whatever `~/.local/bin/codex` was, including the official installer's command.
		rmSync(join(root, ".local", "bin", "codex"), { force: true });
		symlinkSync(join(release, "bin", "codex"), join(root, ".local", "bin", "codex"));
		return release;
	};

	it("reads CODEX_HOME and LOCALAPPDATA like Codex's installers, unless a test home replaces the profile", () => {
		const env = { CODEX_HOME: "/data/codex", LOCALAPPDATA: String.raw`C:\Users\u\AppData\Local` };
		expect(codexInstallPaths({ platform: "linux", env })).toMatchObject({
			root: join("/data/codex", "packages", "standalone"),
			current: join("/data/codex", "packages", "standalone", "current"),
		});
		expect(codexInstallPaths({ platform: "win32", env }).bin).toBe(
			join(String.raw`C:\Users\u\AppData\Local`, "Programs", "OpenAI", "Codex", "bin"),
		);
		expect(codexInstallPaths({ home: root, platform: "linux", env })).toMatchObject({
			codexHome: join(root, ".codex"),
			bin: join(root, ".local", "bin"),
			executable: join(root, ".local", "bin", "codex"),
		});
	});

	it.skipIf(!unix)("installs Codex where the official installer does and switches releases in place", async () => {
		const onInstalled = vi.fn();
		const first = create({ fetch: releases("0.170.0"), onInstalled });
		first.start("codex");
		expect(await finished(first)).toMatchObject({ state: "ready", version: "0.170.0" });
		const release = join(paths.releases, `0.170.0-${target}`);
		expect(realpathSync(paths.current)).toBe(realpathSync(release));
		// The public command leads through `current`, so switching `current` updates it.
		expect(readlinkSync(paths.executable)).toBe(join(paths.current, "bin", "codex"));
		expect(execFileSync(paths.executable, ["--version"], { encoding: "utf8" }).trim()).toBe("codex-cli 0.170.0");
		// install.sh's alias, without which it never prunes the release, and its executable bits.
		expect(readlinkSync(join(release, "codex"))).toBe(join("bin", "codex"));
		expect(lstatSync(join(release, "codex-path", "rg")).mode & 0o111).not.toBe(0);
		expect(readFileSync(join(paths.root, "auto-update-version"), "utf8")).toBe(`0.170.0-${target}`);
		expect(AgentInstaller.executable(join(root, "pier-agents"), "codex", root)).toBe(
			realpathSync(join(release, "bin", "codex")),
		);
		expect(onInstalled).toHaveBeenCalledWith("codex");

		const next = create({ fetch: releases("0.171.0") });
		next.start("codex");
		expect(await finished(next)).toMatchObject({ state: "ready", version: "0.171.0" });
		expect(realpathSync(paths.current)).toBe(realpathSync(join(paths.releases, `0.171.0-${target}`)));
		expect(execFileSync(paths.executable, ["--version"], { encoding: "utf8" }).trim()).toBe("codex-cli 0.171.0");
		// The previous release stays for programs running from it; no staging directories are left.
		expect(readdirSync(paths.releases).sort()).toEqual([`0.170.0-${target}`, `0.171.0-${target}`]);
	});

	it.skipIf(!unix)("does not download a release the official installer already selected", async () => {
		officialInstall("0.170.0");
		const fetch = releases("0.170.0");
		const installer = create({ fetch });
		installer.start("codex");
		expect(await finished(installer)).toMatchObject({ state: "ready", version: "0.170.0" });
		expect(fetch).toHaveBeenCalledTimes(1); // Only the version.
		expect(readlinkSync(paths.executable)).toBe(join(paths.current, "bin", "codex"));
	});

	it.skipIf(!unix)("moves a Codex from Pier's earlier location without downloading it", async () => {
		const legacy = legacyInstall("0.170.0");
		const fetch = vi.fn<typeof globalThis.fetch>();
		const onInstalled = vi.fn();
		const configurePath = vi.fn<typeof configureInstallationPath>(async () => {});
		const installer = create({ fetch, onInstalled, configurePath });
		expect(AgentInstaller.executable(join(root, "pier-agents"), "codex", root)).toBe(
			realpathSync(join(legacy, "bin", "codex")),
		);
		await installer.repairInstallations();
		const release = join(paths.releases, `0.170.0-${target}`);
		expect(realpathSync(paths.current)).toBe(realpathSync(release));
		expect(readlinkSync(paths.executable)).toBe(join(paths.current, "bin", "codex"));
		expect(readFileSync(join(release, "codex-resources", "bwrap"), "utf8")).toBe("bwrap");
		expect(readlinkSync(join(release, "codex"))).toBe(join("bin", "codex"));
		expect(AgentInstaller.executable(join(root, "pier-agents"), "codex", root)).toBe(
			realpathSync(join(release, "bin", "codex")),
		);
		// Programs still running from the old location keep their files.
		expect(readFileSync(join(legacy, "bin", "codex"), "utf8")).toContain("0.170.0");
		expect(configurePath).toHaveBeenCalledWith(paths.bin, { home: root, obsolete: [legacyCodexPaths(root).bin] });
		expect(onInstalled).toHaveBeenCalledWith("codex");
		expect(fetch).not.toHaveBeenCalled();
		// Nothing is left to move.
		await installer.repairInstallations();
		expect(onInstalled).toHaveBeenCalledTimes(1);
	});

	it.skipIf(!unix)("keeps a newer standalone Codex and only points the command back at it", async () => {
		const official = officialInstall("0.171.0");
		legacyInstall("0.170.0");
		const installer = create({ fetch: vi.fn<typeof globalThis.fetch>() });
		await installer.repairInstallations();
		expect(realpathSync(paths.current)).toBe(realpathSync(official));
		expect(readdirSync(paths.releases)).toEqual([`0.171.0-${target}`]);
		expect(execFileSync(paths.executable, ["--version"], { encoding: "utf8" }).trim()).toBe("codex-cli 0.171.0");
	});

	it("only updates Codex installations that Pier or the official installer made in the background", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const external = join(root, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
		mkdirSync(join(external, ".."), { recursive: true });
		writeFileSync(external, "npm codex");
		const fetch = releases("0.171.0");
		const log = vi.fn();
		const installer = create({
			fetch,
			log,
			probe: async () => "0.170.0",
			autoUpdateTarget: (runtime) => (runtime === "codex" ? { source: "official", executable: external } : undefined),
		});
		installer.startAutoUpdates();
		await vi.advanceTimersByTimeAsync(60_000);
		await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("后台不更新它")));
		expect(installer.status("codex").state).toBe("idle");
		expect(fetch).not.toHaveBeenCalled();
		expect(existsSync(paths.root)).toBe(false);
	});

	it.skipIf(!unix)("updates a Codex that the official installer installed in the background", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		officialInstall("0.170.0");
		const directory = join(root, "pier-agents");
		const installer = create({
			fetch: releases("0.171.0"),
			autoUpdateTarget: (runtime) =>
				runtime === "codex"
					? { source: "official", executable: AgentInstaller.executable(directory, runtime, root) ?? "" }
					: undefined,
		});
		installer.startAutoUpdates();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await finished(installer)).toMatchObject({ state: "ready", version: "0.171.0" });
		expect(realpathSync(paths.current)).toBe(realpathSync(join(paths.releases, `0.171.0-${target}`)));
	});

	it.skipIf(!hasFlock)("shares install.sh's flock, waiting while the official installer holds it", async () => {
		mkdirSync(paths.root, { recursive: true });
		const lock = join(paths.root, "install.lock");
		const official = spawn("flock", [lock, "/bin/sh", "-c", "echo held; read line"], {
			stdio: ["pipe", "pipe", "ignore"],
		});
		children.push(official);
		await new Promise((resolve) => official.stdout?.once("data", resolve));
		const ran = vi.fn(async () => spawnSync("flock", ["-n", lock, "true"]).status);
		const pending = withCodexInstallLock(paths, ran);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(ran).not.toHaveBeenCalled();
		official.stdin?.end();
		// While Pier holds it, the official installer cannot take it.
		expect(await pending).toBe(1);
		expect(spawnSync("flock", ["-n", lock, "true"]).status).toBe(0);
	});

	it("publishes a Windows command directory as a junction to current\\bin, refusing other programs' files", async () => {
		const windows = codexInstallPaths({ home: root, platform: "win32" });
		const name = `0.170.0-${installationTarget("win32").codex}`;
		const staging = join(root, "staging");
		mkdirSync(join(staging, "bin"), { recursive: true });
		writeFileSync(join(staging, "codex-package.json"), "{}");
		writeFileSync(join(staging, "bin", "codex.exe"), "codex 0.170.0");
		await selectCodexRelease(windows, name, staging, undefined);
		expect(realpathSync(windows.current)).toBe(realpathSync(join(windows.releases, name)));
		expect(realpathSync(windows.bin)).toBe(realpathSync(join(windows.releases, name, "bin")));
		expect(lstatSync(windows.bin).isSymbolicLink()).toBe(true);
		expect(readFileSync(windows.executable, "utf8")).toBe("codex 0.170.0");
		// install.ps1 refuses to replace a directory that holds programs, unless the user agrees.
		unlinkSync(windows.bin); // Removes the junction, not its target.
		mkdirSync(windows.bin);
		writeFileSync(join(windows.bin, "codex.exe"), "older standalone");
		await expect(selectCodexRelease(windows, name, undefined, undefined)).rejects.toThrow("已有其他 Codex 程序");
		expect(readFileSync(join(windows.bin, "codex.exe"), "utf8")).toBe("older standalone");
	});

	it("drops the command directory of Pier's earlier location from the Windows user PATH", async () => {
		const bin = String.raw`C:\Users\u\AppData\Local\Programs\OpenAI\Codex\bin`;
		const old = String.raw`C:\Users\u\.local\share\codex\current\bin`;
		const env = { Path: String.raw`C:\USERS\U\.local\share\codex\current\bin\;C:\Windows` };
		const runPowerShell = vi.fn<(script: string, env: NodeJS.ProcessEnv) => Promise<void>>(async () => {});
		await configureInstallationPath(bin, { home: root, platform: "win32", env, obsolete: [old], runPowerShell });
		expect(runPowerShell.mock.calls[0]?.[1]).toMatchObject({
			PIER_AGENT_COMMAND_DIRECTORY: bin,
			PIER_AGENT_OBSOLETE_DIRECTORIES: old,
		});
		expect(runPowerShell.mock.calls[0]?.[0]).toContain("PIER_AGENT_OBSOLETE_DIRECTORIES");
		expect(env.Path).toBe(`${bin};C:\\Windows`);
	});
});
