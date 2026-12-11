import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeAgentRuntime } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config.ts";
import { codexInstallPaths, legacyCodexPaths } from "../src/runtimes/codex-installation.ts";
import { findExecutable } from "../src/runtimes/executable.ts";
import { AgentInstaller, installationTarget } from "../src/runtimes/installation.ts";
import { configureInstallationPath } from "../src/runtimes/installation-path.ts";
import { sharedAgentPaths } from "../src/runtimes/shared-installation.ts";
import { Recorder, startTestHost } from "./helpers.ts";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function claudeDownloads(version: string, bytes = Buffer.from("native-cli"), checksum = sha256(bytes)) {
	const download = vi.fn<typeof fetch>(async (url) => {
		if (String(url).endsWith("/latest")) return new Response(version);
		if (String(url).endsWith("/manifest.json"))
			return Response.json({
				platforms: {
					[installationTarget().claude]: { checksum },
				},
			});
		return new Response(new Uint8Array(bytes), { headers: { "content-length": String(bytes.length) } });
	});
	return download;
}

async function finished(installer: AgentInstaller, runtime: NativeAgentRuntime) {
	await vi.waitFor(() => expect(["ready", "error"]).toContain(installer.status(runtime).state), { timeout: 5_000 });
	return installer.status(runtime);
}

describe("verified native Agent installation", () => {
	let root: string;
	const installers: AgentInstaller[] = [];
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pier-installer-"));
		vi.stubEnv("PATH", process.env.PATH ?? "");
	});
	afterEach(async () => {
		await Promise.all(installers.splice(0).map((i) => i.shutdown()));
		vi.useRealTimers();
		rmSync(root, { recursive: true, force: true });
		vi.unstubAllEnvs();
	});
	const create = (options: ConstructorParameters<typeof AgentInstaller>[1]) => {
		const installer = new AgentInstaller(root, {
			homeDirectory: root,
			configurePath: (bin, options) => configureInstallationPath(bin, { ...options, platform: "linux", env: {} }),
			...options,
		});
		installers.push(installer);
		return installer;
	};

	it("installs a verified native Claude binary and persists its selection across restarts", async () => {
		const onInstalled = vi.fn();
		const probe = vi.fn(async () => "2.1.0");
		const installer = create({ fetch: claudeDownloads("2.1.0"), probe, onInstalled });
		expect(installer.start("claude-code").state).toBe("checking");
		expect(await finished(installer, "claude-code")).toMatchObject({
			state: "ready",
			version: "2.1.0",
			downloadedBytes: 10,
		});
		const executable = AgentInstaller.executable(root, "claude-code", root);
		expect(executable).toBeDefined();
		expect(readFileSync(executable ?? "", "utf8")).toBe("native-cli");
		expect(probe).toHaveBeenCalledWith(expect.any(String), 15_000);
		expect(onInstalled).toHaveBeenCalledWith("claude-code");
		const restarted = create({});
		expect(restarted.status("claude-code").state).toBe("idle");
		expect(AgentInstaller.executable(root, "claude-code", root)).toBe(executable);
		vi.stubEnv("PATH", "");
		expect(findExecutable("claude", undefined, executable)).toBe(executable);
		expect(findExecutable("claude", join(root, "missing-override"), executable)).toBeUndefined();
	});

	it("periodically updates an installed CLI without a client, and skips current and newer versions", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const external = join(root, "external-claude");
		writeFileSync(external, "2.9.9");
		const download = claudeDownloads("2.10.0", Buffer.from("2.10.0"));
		const onInstalled = vi.fn();
		const installer = create({
			fetch: download,
			probe: async (path) => readFileSync(path, "utf8"),
			autoUpdateTarget: (runtime) =>
				runtime === "claude-code"
					? { source: "official", executable: AgentInstaller.executable(root, runtime, root) ?? external }
					: undefined,
			onInstalled,
		});
		installer.startAutoUpdates();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await finished(installer, "claude-code")).toMatchObject({ state: "ready", version: "2.10.0" });
		const installed = sharedAgentPaths("claude-code", root).executable;
		expect(readFileSync(installed, "utf8")).toBe("2.10.0");
		for (const version of ["2.10.0", "2.11.0+local"]) {
			writeFileSync(installed, version);
			download.mockClear();
			await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
			await vi.waitFor(() => expect(installer.status("claude-code").state).toBe("idle"));
			expect(download.mock.calls.map(([url]) => String(url))).toEqual([
				"https://downloads.claude.ai/claude-code-releases/latest",
				"https://downloads.claude.ai/claude-code-releases/2.10.0/manifest.json",
			]);
			expect(readFileSync(installed, "utf8")).toBe(version);
		}
		expect(onInstalled).toHaveBeenCalledTimes(1);
		expect(installer.status("codex").state).toBe("idle");
		await installer.shutdown();
		download.mockClear();
		await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
		expect(download).not.toHaveBeenCalled();
	});

	it("cancels a background check when disabled and allows a manual update while disabled", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let enabled = true;
		const download = claudeDownloads("2.1.0");
		download.mockImplementationOnce(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				}),
		);
		const installer = create({
			fetch: download,
			probe: async () => "2.1.0",
			autoUpdateTarget: (runtime) =>
				runtime === "claude-code" && enabled ? { source: "npmmirror", executable: join(root, "external") } : undefined,
		});
		installer.startAutoUpdates();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(installer.status("claude-code")).toMatchObject({ state: "checking", source: "npmmirror" });
		enabled = false;
		installer.disableAutoUpdate("claude-code");
		await vi.waitFor(() => expect(installer.status("claude-code").state).toBe("idle"));
		await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
		expect(download).toHaveBeenCalledTimes(1);
		installer.start("claude-code");
		installer.disableAutoUpdate("claude-code");
		expect((await finished(installer, "claude-code")).state).toBe("ready");
	});

	it("keeps the previous executable when a download fails SHA-256 verification", async () => {
		const old = create({ fetch: claudeDownloads("2.1.0"), probe: async () => "2.1.0" });
		old.start("claude-code");
		await finished(old, "claude-code");
		const previous = AgentInstaller.executable(root, "claude-code", root);
		const probe = vi.fn(async () => "2.1.0");
		const installer = create({ fetch: claudeDownloads("2.2.0", Buffer.from("corrupt"), "0".repeat(64)), probe });
		installer.start("claude-code");
		expect(await finished(installer, "claude-code")).toMatchObject({
			state: "error",
			error: expect.stringContaining("SHA-256"),
		});
		expect(probe).toHaveBeenCalledTimes(1); // Only the old selection was probed; corrupt bytes never run.
		expect(AgentInstaller.executable(root, "claude-code", root)).toBe(previous);
		await installer.shutdown();
		expect(
			readdirSync(join(root, ".local", "share", "claude", "versions")).filter((n) => n.startsWith(".install-")),
		).toEqual([]);
	});

	it("rejects a binary that does not report the expected version", async () => {
		const installer = create({ fetch: claudeDownloads("2.1.0"), probe: async () => undefined });
		installer.start("claude-code");
		expect(await finished(installer, "claude-code")).toMatchObject({
			state: "error",
			error: expect.stringContaining("版本验证失败"),
		});
		expect(AgentInstaller.executable(root, "claude-code", root)).toBeUndefined();
	});

	it("updates the public command, keeps versioned releases and skips redundant downloads", async () => {
		const first = create({ fetch: claudeDownloads("2.1.0"), probe: async () => "2.1.0" });
		first.start("claude-code");
		await finished(first, "claude-code");
		const previous = AgentInstaller.executable(root, "claude-code", root);
		const download = claudeDownloads("2.2.0", Buffer.from("new-native-cli"));
		const next = create({
			fetch: download,
			probe: async (path) => (readFileSync(path, "utf8") === "new-native-cli" ? "2.2.0" : "2.1.0"),
		});
		next.start("claude-code");
		await finished(next, "claude-code");
		if (process.platform !== "win32") expect(AgentInstaller.executable(root, "claude-code", root)).not.toBe(previous);
		expect(
			readdirSync(sharedAgentPaths("claude-code", root).versions).filter((name) => !name.startsWith(".")),
		).toHaveLength(2);
		expect(readFileSync(AgentInstaller.executable(root, "claude-code", root) ?? "", "utf8")).toBe("new-native-cli");
		download.mockClear();
		next.start("claude-code");
		expect(await finished(next, "claude-code")).toMatchObject({ state: "ready", version: "2.2.0" });
		expect(download).toHaveBeenCalledTimes(2); // Version and manifest, no binary download.
	});

	it.each(["claude-code", "codex"] as const)("migrates a latest-version Pier-only %s installation", async (runtime) => {
		const legacy = join(root, runtime, "old", ...(runtime === "codex" ? ["bin"] : []));
		mkdirSync(legacy, { recursive: true });
		const filename = `${runtime === "codex" ? "codex" : "claude"}${process.platform === "win32" ? ".exe" : ""}`;
		writeFileSync(join(legacy, filename), "verified-legacy");
		if (runtime === "codex") {
			writeFileSync(join(legacy, "companion"), "legacy-companion");
			writeFileSync(join(legacy, "..", "codex-package.json"), "{}");
			mkdirSync(join(legacy, "..", "codex-resources"));
			writeFileSync(join(legacy, "..", "codex-resources", "helper"), "legacy-resource");
		}
		writeFileSync(
			join(root, runtime, "current.json"),
			JSON.stringify({ executable: join("old", ...(runtime === "codex" ? ["bin"] : []), filename) }),
		);
		const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
			if (String(url).endsWith("/latest")) {
				return runtime === "claude-code"
					? new Response("2.1.0")
					: Response.json({
							tag_name: "rust-v2.1.0",
							assets: [
								{
									name: `codex-package-${installationTarget().codex}.tar.gz`,
									browser_download_url: "https://github.com/openai/codex/releases/download/rust-v2.1.0/package.tar.gz",
									digest: `sha256:${"0".repeat(64)}`,
								},
							],
						});
			}
			if (String(url).endsWith("/manifest.json"))
				return Response.json({ platforms: { [installationTarget().claude]: { checksum: "0".repeat(64) } } });
			throw new Error("Migration must reuse the verified binary without downloading it again");
		});
		const installer = create({ fetch, probe: async () => "2.1.0" });
		installer.start(runtime);
		expect(await finished(installer, runtime)).toMatchObject({ state: "ready" });
		const command =
			runtime === "codex" ? codexInstallPaths({ home: root }).executable : sharedAgentPaths(runtime, root).executable;
		expect(readFileSync(command, "utf8")).toBe("verified-legacy");
		expect(readFileSync(join(legacy, filename), "utf8")).toBe("verified-legacy");
		if (runtime === "codex") {
			const executable = AgentInstaller.executable(root, runtime, root) ?? "";
			expect(readFileSync(join(executable, "..", "companion"), "utf8")).toBe("legacy-companion");
			// The whole package moves, so Codex still finds its metadata and resources.
			expect(existsSync(join(executable, "..", "..", "codex-package.json"))).toBe(true);
			expect(readFileSync(join(executable, "..", "..", "codex-resources", "helper"), "utf8")).toBe("legacy-resource");
		}
	});

	it("does not replace the existing public command when PATH persistence fails", async () => {
		const paths = sharedAgentPaths("claude-code", root);
		mkdirSync(paths.bin, { recursive: true });
		writeFileSync(paths.executable, "old-native");
		const installer = create({
			fetch: claudeDownloads("2.2.0"),
			probe: async (path) => (path === paths.executable ? "2.1.0" : "2.2.0"),
			configurePath: async () => {
				throw new Error("profile not writable");
			},
		});
		installer.start("claude-code");
		expect(await finished(installer, "claude-code")).toMatchObject({ state: "error", error: "profile not writable" });
		expect(readFileSync(paths.executable, "utf8")).toBe("old-native");
	});

	it.skipIf(process.platform === "win32")(
		"runs the installed Claude from an external shell after Pier shuts down",
		async () => {
			const bytes = Buffer.from("#!/bin/sh\nprintf '2.1.0\\n'\n");
			const installer = create({ fetch: claudeDownloads("2.1.0", bytes) });
			installer.start("claude-code");
			expect(await finished(installer, "claude-code")).toMatchObject({ state: "ready" });
			await installer.shutdown();
			const output = execFileSync("/bin/sh", ["-c", '. "$HOME/.profile"; command -v claude; claude --version'], {
				env: { ...process.env, HOME: root, PATH: "/usr/bin:/bin" },
				encoding: "utf8",
			});
			expect(output.trim().split("\n")).toEqual([sharedAgentPaths("claude-code", root).executable, "2.1.0"]);
		},
	);

	it("rejects duplicate jobs and aborts downloads when the Host shuts down", async () => {
		const pending = vi.fn<typeof fetch>(
			(_url, options) =>
				new Promise((_resolve, reject) => {
					const signal = options?.signal;
					if (signal?.aborted) reject(signal.reason);
					else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		);
		const installer = create({ fetch: pending });
		installer.start("claude-code");
		expect(() => installer.start("claude-code")).toThrow("正在安装");
		await installer.shutdown();
		expect(installer.status("claude-code").state).toBe("error");
		expect(() => installer.start("claude-code")).toThrow("正在退出");
	});

	it("reports network and malformed metadata failures without creating an executable", async () => {
		const unavailable = create({ fetch: async () => new Response("unavailable", { status: 503 }) });
		unavailable.start("claude-code");
		expect(await finished(unavailable, "claude-code")).toMatchObject({
			state: "error",
			error: expect.stringContaining("503"),
		});
		const malformed = create({ fetch: claudeDownloads("../bad-version") });
		malformed.start("claude-code");
		expect(await finished(malformed, "claude-code")).toMatchObject({
			state: "error",
			error: expect.stringContaining("无效版本"),
		});
		expect(AgentInstaller.executable(root, "claude-code", root)).toBeUndefined();
	});

	it("extracts the full Codex package, including companion executables", async () => {
		const packageDir = join(root, "fixture");
		mkdirSync(join(packageDir, "bin"), { recursive: true });
		mkdirSync(join(packageDir, "codex-resources"));
		const name = process.platform === "win32" ? "codex.exe" : "codex";
		writeFileSync(join(packageDir, "bin", name), "codex-native");
		writeFileSync(join(packageDir, "bin", "companion"), "sandbox-companion");
		writeFileSync(join(packageDir, "codex-package.json"), "{}");
		writeFileSync(join(packageDir, "codex-resources", "helper"), "resource");
		const archive = join(root, "fixture.tar.gz");
		execFileSync("tar", ["-czf", archive, "-C", packageDir, "bin", "codex-package.json", "codex-resources"]);
		const bytes = readFileSync(archive);
		const installer = create({
			probe: async () => "0.162.0",
			fetch: async (url) => {
				if (String(url).endsWith("/latest"))
					return Response.json({
						tag_name: "rust-v0.162.0",
						assets: [
							{
								name: `codex-package-${installationTarget().codex}.tar.gz`,
								browser_download_url: "https://github.com/openai/codex/releases/download/rust-v0.162.0/package.tar.gz",
								digest: `sha256:${sha256(bytes)}`,
							},
						],
					});
				return new Response(new Uint8Array(bytes));
			},
		});
		installer.start("codex");
		expect(await finished(installer, "codex")).toMatchObject({ state: "ready" });
		const path = AgentInstaller.executable(root, "codex", root) ?? "";
		expect(readFileSync(path, "utf8")).toBe("codex-native");
		expect(readFileSync(join(path, "..", "companion"), "utf8")).toBe("sandbox-companion");
		// The command resolves into the package, where Codex looks for the rest of it.
		expect(existsSync(join(path, "..", "..", "codex-package.json"))).toBe(true);
		expect(readFileSync(join(path, "..", "..", "codex-resources", "helper"), "utf8")).toBe("resource");
	});

	/** A package that Pier 0.3.29 and earlier kept in `~/.local/share/codex/versions` on Windows. */
	const keptWindowsCodex = (version: string) => {
		const legacy = legacyCodexPaths(root, "win32");
		const release = join(legacy.versions, `${version}-id`);
		mkdirSync(join(release, "bin"), { recursive: true });
		writeFileSync(join(release, "codex-package.json"), "{}");
		writeFileSync(join(release, "bin", "codex.exe"), `codex ${version}`);
		return { legacy, release };
	};
	/** What the first Windows versions left: a kept package, and its `bin` copied to `~/.local/bin`. */
	const copiedWindowsCodex = (version: string) => {
		const { legacy, release } = keptWindowsCodex(version);
		mkdirSync(legacy.commands, { recursive: true });
		for (const name of ["codex.exe", "codex-code-mode-host.exe", "claude.exe"])
			writeFileSync(join(legacy.commands, name), "copied");
		return { legacy, release };
	};
	const windowsName = (version: string) => `${version}-${installationTarget("win32").codex}`;

	it("moves a Windows Codex selected by Pier's earlier junction to the official location", async () => {
		const { legacy, release } = keptWindowsCodex("0.170.0");
		mkdirSync(join(legacy.bin, "..", ".."), { recursive: true });
		symlinkSync(release, join(legacy.bin, ".."), "junction");
		const configurePath = vi.fn<typeof configureInstallationPath>(async () => {});
		const fetch = vi.fn<typeof globalThis.fetch>();
		const installer = create({
			platform: "win32",
			fetch,
			configurePath,
			probe: async (path) => (readFileSync(path, "utf8") === "codex 0.170.0" ? "0.170.0" : undefined),
		});
		await installer.repairInstallations();
		const paths = codexInstallPaths({ home: root, platform: "win32" });
		expect(realpathSync(paths.current)).toBe(realpathSync(join(paths.releases, windowsName("0.170.0"))));
		expect(readFileSync(paths.executable, "utf8")).toBe("codex 0.170.0");
		// The new command directory replaces the old one on the user's PATH.
		expect(configurePath).toHaveBeenCalledWith(paths.bin, { home: root, obsolete: [legacy.bin] });
		expect(readFileSync(join(release, "bin", "codex.exe"), "utf8")).toBe("codex 0.170.0");
		expect(fetch).not.toHaveBeenCalled();
	});

	it("moves a Windows Codex that the first versions copied out of its package, without a download", async () => {
		const { legacy } = copiedWindowsCodex("0.170.0");
		const fetch = vi.fn<typeof globalThis.fetch>();
		const configurePath = vi.fn<typeof configureInstallationPath>(async () => {});
		const onInstalled = vi.fn();
		const installer = create({
			platform: "win32",
			fetch,
			configurePath,
			onInstalled,
			probe: async (path) =>
				path === join(legacy.commands, "codex.exe") || readFileSync(path, "utf8") === "codex 0.170.0"
					? "0.170.0"
					: undefined,
		});
		await installer.repairInstallations();
		const paths = codexInstallPaths({ home: root, platform: "win32" });
		expect(realpathSync(paths.current)).toBe(realpathSync(join(paths.releases, windowsName("0.170.0"))));
		expect(configurePath).toHaveBeenCalledWith(paths.bin, { home: root, obsolete: [legacy.bin] });
		expect(readdirSync(legacy.commands)).toEqual(["claude.exe"]);
		expect(onInstalled).toHaveBeenCalledWith("codex");
		expect(fetch).not.toHaveBeenCalled();
		expect(installer.status("codex").state).toBe("idle");
	});

	it("leaves a copied Windows Codex without a kept package of its version to the next update", async () => {
		const { legacy } = copiedWindowsCodex("0.170.0");
		const configurePath = vi.fn<typeof configureInstallationPath>(async () => {});
		const installer = create({ platform: "win32", configurePath, probe: async () => "0.171.0" });
		await installer.repairInstallations();
		expect(configurePath).not.toHaveBeenCalled();
		expect(existsSync(codexInstallPaths({ home: root, platform: "win32" }).root)).toBe(false);
		expect(readdirSync(legacy.commands).sort()).toEqual(["claude.exe", "codex-code-mode-host.exe", "codex.exe"]);
		// Other systems never had copies to repair.
		const linux = create({ platform: "linux", configurePath, probe: async () => "0.170.0" });
		await linux.repairInstallations();
		expect(configurePath).not.toHaveBeenCalled();
	});

	const claudeName = process.platform === "win32" ? "claude.exe" : "claude";
	/** An npm package tarball like Claude Code's per-platform packages on npmmirror. */
	const npmPackage = (bytes: Buffer) => {
		const packageDir = join(root, "npm-fixture");
		mkdirSync(join(packageDir, "package"), { recursive: true });
		writeFileSync(join(packageDir, "package", claudeName), bytes);
		writeFileSync(join(packageDir, "package", "README.md"), "readme");
		const archive = join(root, "npm-fixture.tgz");
		execFileSync("tar", ["-czf", archive, "-C", packageDir, "package"]);
		rmSync(packageDir, { recursive: true });
		return readFileSync(archive);
	};
	const mirrorUrl = (version: string) => {
		const target = installationTarget().claude;
		return `https://registry.npmmirror.com/@anthropic-ai/claude-code-${target}/-/claude-code-${target}-${version}.tgz`;
	};

	it("installs Claude Code from npmmirror, verified against the official checksum", async () => {
		const bytes = Buffer.from("mirrored-native-cli");
		const tarball = npmPackage(bytes);
		const official = claudeDownloads("2.1.0", bytes);
		const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) =>
			String(url) === mirrorUrl("2.1.0") ? new Response(new Uint8Array(tarball)) : official(url, init),
		);
		const installer = create({ fetch, probe: async () => "2.1.0" });
		expect(installer.start("claude-code", "npmmirror")).toMatchObject({ state: "checking", source: "npmmirror" });
		expect(await finished(installer, "claude-code")).toMatchObject({ state: "ready", source: "npmmirror" });
		const executable = AgentInstaller.executable(root, "claude-code", root) ?? "";
		expect(readFileSync(executable, "utf8")).toBe("mirrored-native-cli");
		// Only the executable is extracted; the tarball and other package files are not kept.
		const [release = ""] = readdirSync(sharedAgentPaths("claude-code", root).versions);
		expect(readdirSync(join(sharedAgentPaths("claude-code", root).versions, release))).toEqual([claudeName]);
		expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
			"https://downloads.claude.ai/claude-code-releases/latest",
			"https://downloads.claude.ai/claude-code-releases/2.1.0/manifest.json",
			mirrorUrl("2.1.0"),
		]);
	});

	it("rejects a mirrored executable that does not match the official checksum", async () => {
		const tarball = npmPackage(Buffer.from("tampered"));
		const official = claudeDownloads("2.1.0", Buffer.from("native-cli"));
		const probe = vi.fn(async () => "2.1.0");
		const installer = create({
			fetch: async (url, init) =>
				String(url) === mirrorUrl("2.1.0") ? new Response(new Uint8Array(tarball)) : official(url, init),
			probe,
		});
		installer.start("claude-code", "npmmirror");
		expect(await finished(installer, "claude-code")).toMatchObject({
			state: "error",
			error: expect.stringContaining("SHA-256"),
		});
		expect(probe).not.toHaveBeenCalled();
		expect(AgentInstaller.executable(root, "claude-code", root)).toBeUndefined();
	});

	it("explains a version npmmirror has not synchronized yet", async () => {
		const official = claudeDownloads("2.1.0");
		const installer = create({
			fetch: async (url, init) =>
				String(url) === mirrorUrl("2.1.0") ? new Response("not found", { status: 404 }) : official(url, init),
		});
		installer.start("claude-code", "npmmirror");
		expect(await finished(installer, "claude-code")).toMatchObject({
			state: "error",
			error: expect.stringContaining("尚未同步"),
		});
	});

	it("downloads Codex through a GitHub acceleration route", async () => {
		const packageDir = join(root, "fixture");
		mkdirSync(join(packageDir, "bin"), { recursive: true });
		writeFileSync(join(packageDir, "bin", process.platform === "win32" ? "codex.exe" : "codex"), "codex-native");
		const archive = join(root, "fixture.tar.gz");
		execFileSync("tar", ["-czf", archive, "-C", packageDir, "bin"]);
		const bytes = readFileSync(archive);
		const asset = "https://github.com/openai/codex/releases/download/rust-v0.162.0/package.tar.gz";
		const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
			String(url).endsWith("/latest")
				? Response.json({
						tag_name: "rust-v0.162.0",
						assets: [
							{
								name: `codex-package-${installationTarget().codex}.tar.gz`,
								browser_download_url: asset,
								digest: `sha256:${sha256(bytes)}`,
							},
						],
					})
				: new Response(new Uint8Array(bytes)),
		);
		const installer = create({ fetch, probe: async () => "0.162.0" });
		installer.start("codex", "ghfast");
		expect(await finished(installer, "codex")).toMatchObject({ state: "ready", source: "ghfast" });
		expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
			"https://api.github.com/repos/openai/codex/releases/latest",
			`https://ghfast.top/${asset}`,
		]);
	});

	it("restarts a slow download on another route without the old job overwriting progress", async () => {
		const bytes = Buffer.from("mirrored-native-cli");
		const tarball = npmPackage(bytes);
		const official = claudeDownloads("2.1.0", bytes);
		const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
			if (String(url) === mirrorUrl("2.1.0")) return new Response(new Uint8Array(tarball));
			if (!String(url).endsWith(`/${claudeName}`)) return official(url, init);
			// The official download stalls after its first bytes until it is aborted.
			return new Response(
				new ReadableStream({
					start: (controller) => controller.enqueue(new Uint8Array([1])),
				}),
				{ headers: { "content-length": String(bytes.length) } },
			);
		});
		const installer = create({ fetch, probe: async () => "2.1.0" });
		installer.start("claude-code");
		await vi.waitFor(() => expect(installer.status("claude-code")).toMatchObject({ state: "downloading" }));
		expect(() => installer.start("claude-code")).toThrow("正在安装");
		expect(installer.start("claude-code", "npmmirror")).toMatchObject({ state: "checking", source: "npmmirror" });
		expect(installer.status("claude-code")).not.toHaveProperty("downloadedBytes");
		expect(await finished(installer, "claude-code")).toMatchObject({ state: "ready", source: "npmmirror" });
		expect(readFileSync(AgentInstaller.executable(root, "claude-code", root) ?? "", "utf8")).toBe(
			"mirrored-native-cli",
		);
		expect(readdirSync(sharedAgentPaths("claude-code", root).versions)).toHaveLength(1);
	});

	it("names the unreachable route so users can switch away from it", async () => {
		const asset = "https://github.com/openai/codex/releases/download/rust-v0.162.0/package.tar.gz";
		const installer = create({
			fetch: async (url) => {
				if (String(url).startsWith("https://ghfast.top/"))
					throw new TypeError("fetch failed", { cause: new Error("unexpected eof while reading") });
				return Response.json({
					tag_name: "rust-v0.162.0",
					assets: [
						{
							name: `codex-package-${installationTarget().codex}.tar.gz`,
							browser_download_url: asset,
							digest: `sha256:${"0".repeat(64)}`,
						},
					],
				});
			},
		});
		installer.start("codex", "ghfast");
		expect(await finished(installer, "codex")).toMatchObject({
			state: "error",
			error: "GHFast 加速线路连接失败（unexpected eof while reading），请稍后重试或切换下载线路",
		});
	});

	it("rejects download routes the runtime does not offer", () => {
		const installer = create({});
		expect(() => installer.start("codex", "npmmirror")).toThrow("不支持所选下载线路");
		expect(() => installer.start("claude-code", "ghfast")).toThrow("不支持所选下载线路");
		expect(installer.status("codex").state).toBe("idle");
	});

	it("maps native platforms and rejects unsupported architectures", () => {
		expect(installationTarget("darwin", "arm64")).toEqual({ claude: "darwin-arm64", codex: "aarch64-apple-darwin" });
		expect(installationTarget("win32", "x64")).toEqual({ claude: "win32-x64", codex: "x86_64-pc-windows-msvc" });
		expect(installationTarget("win32", "arm64").codex).toBe("aarch64-pc-windows-msvc");
		expect(() => installationTarget("linux", "ia32")).toThrow("暂不支持");
		expect(() => installationTarget("freebsd", "x64")).toThrow("暂不支持");
	});

	it("ignores invalid persisted selections that escape its installation directory", () => {
		mkdirSync(join(root, "claude-code"));
		writeFileSync(join(root, "outside"), "unrelated");
		writeFileSync(join(root, "claude-code", "current.json"), JSON.stringify({ executable: "../outside" }));
		expect(AgentInstaller.executable(root, "claude-code", root)).toBeUndefined();
	});
});

it("starts installation over the protocol, survives a disconnected client and refreshes runtime discovery", async () => {
	vi.stubEnv("PATH", process.env.PATH ?? "");
	const host = await startTestHost({
		agents: { claudeCode: {}, codex: false },
		agentInstaller: {
			fetch: claudeDownloads("2.1.0"),
			probe: async () => "2.1.0",
		},
	});
	try {
		const observer = await host.connect();
		const recorder = new Recorder();
		observer.onEvent(recorder.handler);
		const client = await host.connect();
		expect((await client.request("runtime.installStatus", { runtime: "claude-code" })).autoUpdate).toBe(true);
		await client.request("runtime.setAutoUpdate", { runtime: "claude-code", enabled: false });
		const persisted = new ConfigStore(join(host.root, "pier", "config.json"));
		expect(persisted.agentUpdate("claude-code").enabled).toBe(false);
		expect(persisted.agentUpdate("codex").enabled).toBe(true);
		expect((await observer.request("runtime.installStatus", { runtime: "claude-code" })).autoUpdate).toBe(false);
		const changed = recorder.waitForType("runtime.changed", recorder.mark());
		expect((await client.request("runtime.install", { runtime: "claude-code" })).installation.state).toBe("checking");
		client.close();
		await changed;
		const result = await observer.request("runtime.installStatus", { runtime: "claude-code" });
		expect(result).toMatchObject({ installation: { state: "ready" }, agent: { available: true } });
		expect(result.agent.executable).toContain(join(host.root, "home", ".local"));
		expect((await observer.request("runtime.list")).runtimes.find((r) => r.id === "claude-code")?.executable).toBe(
			result.agent.executable,
		);
		// pi (1.73) has a switch too, stored apart from `agentUpdates`, which older Hosts validate.
		expect((await observer.request("runtime.installStatus", { runtime: "pi" })).autoUpdate).toBe(true);
		await observer.request("runtime.setAutoUpdate", { runtime: "pi", enabled: false });
		expect((await observer.request("runtime.installStatus", { runtime: "pi" })).autoUpdate).toBe(false);
		const file = JSON.parse(readFileSync(join(host.root, "pier", "config.json"), "utf8"));
		expect(file.agentUpdates).toEqual({ "claude-code": { enabled: false, source: "official" } });
		expect(file.otherAgentUpdates).toEqual({ pi: { enabled: false, source: "official" } });
		await expect(
			observer.request("runtime.install", { runtime: "claude-code", source: "ghfast" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	} finally {
		await host.close();
		vi.unstubAllEnvs();
	}
});
