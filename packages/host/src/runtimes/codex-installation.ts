import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	rmdir,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Codex's standalone installation, laid out exactly as Codex's official installers (`install.sh`,
 * `install.ps1`) lay it out:
 *
 * - `<CODEX_HOME>/packages/standalone/releases/<version>-<target>`: complete release packages;
 * - `<CODEX_HOME>/packages/standalone/current`: a symlink (a junction on Windows) to the selected one;
 * - the public command: `~/.local/bin/codex`, a symlink to `current/bin/codex`; on Windows the
 *   directory `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`, a junction to `current\bin`.
 *
 * Codex recognizes a CLI that runs from `releases` as a standalone installation, so `codex update`
 * and Codex's own update prompt run the official installer, which updates this same installation.
 * A Codex installed anywhere else is "Other" to Codex, and `codex update` refuses to run.
 */
export interface CodexInstallPaths {
	platform: NodeJS.Platform;
	/** `CODEX_HOME`, else `~/.codex`. */
	codexHome: string;
	/** `<CODEX_HOME>/packages/standalone`, which also holds the installers' lock. */
	root: string;
	releases: string;
	current: string;
	/** The public command directory, put on the user's `PATH`. */
	bin: string;
	/** `<bin>/codex` (`codex.exe`). */
	executable: string;
}

/**
 * `home` replaces the user's whole profile (tests): `CODEX_HOME` and `LOCALAPPDATA` are then read
 * from it instead of the environment.
 */
export function codexInstallPaths(
	options: { home?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): CodexInstallPaths {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const home = options.home ?? homedir();
	const codexHome = (options.home === undefined && env.CODEX_HOME) || join(home, ".codex");
	const localAppData = (options.home === undefined && env.LOCALAPPDATA) || join(home, "AppData", "Local");
	const root = join(codexHome, "packages", "standalone");
	const bin =
		platform === "win32" ? join(localAppData, "Programs", "OpenAI", "Codex", "bin") : join(home, ".local", "bin");
	return {
		platform,
		codexHome,
		root,
		releases: join(root, "releases"),
		current: join(root, "current"),
		bin,
		executable: join(bin, codexFilename(platform)),
	};
}

export function codexFilename(platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? "codex.exe" : "codex";
}

/** Whether `path` is inside `directory` (both resolved), case-insensitively on Windows. */
export function within(path: string, directory: string): boolean {
	const rel = relative(directory, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Codex's executable in a release: `bin/codex`, or at the root in packages older than 0.157. */
function releaseExecutable(release: string, platform: NodeJS.Platform): string | undefined {
	for (const path of [join(release, "bin", codexFilename(platform)), join(release, codexFilename(platform))]) {
		try {
			if (statSync(path).isFile()) return path;
		} catch {
			// Not this layout.
		}
	}
	return undefined;
}

/** A release the official installers would also keep: its metadata and executable are there. */
function completeRelease(release: string, platform: NodeJS.Platform): boolean {
	return existsSync(join(release, "codex-package.json")) && releaseExecutable(release, platform) !== undefined;
}

/** The selected standalone Codex, resolved into its release, when one is installed. */
export function standaloneCodexExecutable(paths: CodexInstallPaths): string | undefined {
	try {
		const release = realpathSync(paths.current);
		if (!within(release, realpathSync(paths.releases))) return undefined;
		const executable = releaseExecutable(release, paths.platform);
		return executable && realpathSync(executable);
	} catch {
		return undefined;
	}
}

/** Whether `executable` runs from a standalone release, which `codex update` can update. */
export function isStandaloneCodex(executable: string, paths: CodexInstallPaths): boolean {
	try {
		return within(realpathSync(executable), realpathSync(paths.releases));
	} catch {
		return false;
	}
}

/**
 * Finish a package extracted into `directory` as `install.sh` does: executable bits, and the
 * package root's `codex` link to `bin/codex`, without which `install.sh` never removes the release
 * when it cleans up old ones. Windows packages need neither.
 */
export async function prepareCodexPackage(directory: string, platform: NodeJS.Platform = process.platform) {
	if (platform === "win32") return;
	for (const name of [
		["bin", "codex"],
		["bin", "codex-code-mode-host"],
		["bin", "codex-exec-server"],
		["codex-path", "rg"],
		["codex-resources", "bwrap"],
	]) {
		await chmod(join(directory, ...name), 0o755).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
	}
	if (!existsSync(join(directory, "bin", "codex"))) return;
	const alias = join(directory, "codex");
	const existing = await lstat(alias).catch(() => undefined);
	if (existing && !existing.isSymbolicLink()) return;
	if (existing) await unlink(alias);
	await symlink(join("bin", "codex"), alias);
}

/**
 * Select `staging`, a verified package of the release `name` (`<version>-<target>`), as the
 * standalone Codex: move it to `releases/<name>`, point `current` at it, record it as the latest
 * release like the official installers do, and publish the public command. A complete release of
 * that name already there is kept (`staging` is left for the caller to remove), as the official
 * installers keep it. Without `staging`, selects the release already in `releases`.
 *
 * Runs under the official installers' lock, so it never interleaves with `codex update`.
 */
export async function selectCodexRelease(
	paths: CodexInstallPaths,
	name: string,
	staging: string | undefined,
	signal?: AbortSignal,
): Promise<string> {
	return withCodexInstallLock(
		paths,
		async () => {
			const release = join(paths.releases, name);
			if (staging && !completeRelease(release, paths.platform)) {
				// The official installers also replace an incomplete release of the same name.
				await rm(release, { recursive: true, force: true });
				await mkdir(paths.releases, { recursive: true });
				await rename(staging, release);
			}
			if (!releaseExecutable(release, paths.platform)) throw new Error(`Codex 发行包不完整：${release}`);
			await pointCurrent(paths, release);
			// What a "latest" installation records: Codex's own updater updates only such a selection.
			const marker = join(paths.root, "auto-update-version");
			const temporary = `${marker}.tmp.pier-${randomUUID()}`;
			await writeFile(temporary, name);
			await rename(temporary, marker);
			await publishCommand(paths);
			return release;
		},
		signal,
	);
}

/** Point the public command at `current` again (it already is unless something replaced it). */
export function publishCodexCommand(paths: CodexInstallPaths, signal?: AbortSignal): Promise<void> {
	return withCodexInstallLock(paths, () => publishCommand(paths), signal);
}

async function linkStat(path: string) {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
}

/**
 * Replace the directory link `link` with one to `target` in two renames, so the path is missing
 * only for an instant and running programs keep their files. A junction needs no privileges on
 * Windows; other systems (tests) create a symlink.
 */
async function swapJunction(link: string, target: string): Promise<void> {
	const next = `${link}.pier-${randomUUID()}`;
	await symlink(target, next, "junction");
	let previous: string | undefined;
	try {
		if (await linkStat(link)) {
			previous = `${link}.previous-${randomUUID()}`;
			await rename(link, previous);
		}
		try {
			await rename(next, link);
		} catch (error) {
			if (previous) await rename(previous, link);
			previous = undefined;
			throw error;
		}
	} catch (error) {
		await unlink(next).catch(() => {});
		throw error;
	}
	// Removes the old link only, never the directory it pointed to.
	if (previous) await unlink(previous).catch(() => {});
}

/** Replace `link` with a symlink to `target` in one rename, as `install.sh` does. */
async function replaceSymlink(link: string, target: string, temporary: string): Promise<void> {
	await symlink(target, temporary);
	try {
		await rename(temporary, link);
	} catch (error) {
		await unlink(temporary).catch(() => {});
		const existing = await linkStat(link).catch(() => undefined);
		if (existing?.isDirectory()) throw new Error(`命令路径是目录，无法替换：${link}`);
		throw error;
	}
}

async function pointCurrent(paths: CodexInstallPaths, release: string): Promise<void> {
	const existing = await linkStat(paths.current);
	if (existing && !existing.isSymbolicLink()) {
		throw new Error(`${paths.current} 不是 Codex 安装程序创建的链接，未切换 Codex 版本`);
	}
	const selected = existing ? await realpath(paths.current).catch(() => undefined) : undefined;
	if (selected && selected === (await realpath(release))) return;
	if (paths.platform !== "win32") {
		// install.sh cleans up `.current.*` left by an interrupted switch, under the same lock.
		return replaceSymlink(paths.current, release, join(paths.root, `.current.pier-${randomUUID()}`));
	}
	// install.ps1 refuses to retarget a `current` that points outside `releases`.
	if (selected && !within(selected, await realpath(paths.releases))) {
		throw new Error(`${paths.current} 指向的不是 Codex 安装的版本，未切换 Codex 版本`);
	}
	await swapJunction(paths.current, release);
}

function sameDirectory(a: string, b: string): boolean {
	const normal = (path: string) =>
		resolve(path.replace(/^\\\\\?\\/, "").replace(/^\\\?\?\\/, ""))
			.replace(/[\\/]+$/, "")
			.toLowerCase();
	return normal(a) === normal(b);
}

async function publishCommand(paths: CodexInstallPaths): Promise<void> {
	if (paths.platform === "win32") return publishWindowsCommand(paths);
	await mkdir(paths.bin, { recursive: true });
	const packaged = existsSync(join(paths.current, "bin", "codex"));
	// install.sh cleans up `.codex.*` in the command directory, under the same lock.
	const temporary = () => join(paths.bin, `.codex.pier-${randomUUID()}`);
	await replaceSymlink(
		paths.executable,
		join(paths.current, ...(packaged ? ["bin", "codex"] : ["codex"])),
		temporary(),
	);
	if (paths.platform !== "darwin") return;
	// install.sh also publishes the code-mode host on macOS.
	const host = join(paths.current, "bin", "codex-code-mode-host");
	const link = join(paths.bin, "codex-code-mode-host");
	if (packaged && existsSync(host)) await replaceSymlink(link, host, temporary());
	else if ((await readlink(link).catch(() => undefined)) === host) await rm(link, { force: true });
}

/** `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`: a junction to `current\bin`, like install.ps1's. */
async function publishWindowsCommand(paths: CodexInstallPaths): Promise<void> {
	// Packages older than 0.157 keep `codex.exe` at their root.
	const target = existsSync(join(paths.current, "bin")) ? join(paths.current, "bin") : paths.current;
	const existing = await linkStat(paths.bin);
	if (!existing) {
		await mkdir(dirname(paths.bin), { recursive: true });
		await symlink(target, paths.bin, "junction");
		return;
	}
	if (existing.isSymbolicLink()) {
		if (sameDirectory(await readlink(paths.bin), target)) return;
		// install.ps1 retargets only the junctions it manages, those that lead into its directory.
		const resolved = await realpath(paths.bin).catch(() => undefined);
		const root = await realpath(paths.root);
		if (resolved && !within(resolved, root)) {
			throw new Error(`${paths.bin} 指向其他程序的目录，未安装 Codex 命令。请删除这个目录后重试`);
		}
		return swapJunction(paths.bin, target);
	}
	if (existing.isDirectory() && (await readdir(paths.bin)).length === 0) {
		await rmdir(paths.bin);
		await symlink(target, paths.bin, "junction");
		return;
	}
	// An older Codex installer copied the programs here; install.ps1 replaces them after asking.
	throw new Error(
		`${paths.bin} 中已有其他 Codex 程序，未安装 Codex 命令。请运行一次 Codex 官方安装程序，或删除这个目录后重试`,
	);
}

/** libuv's `UV_FS_O_EXLOCK`: opens a file on Windows without sharing, like install.ps1's lock. */
const UV_FS_O_EXLOCK = 0x10000000;
/** Prints when the lock is held, then holds it until its standard input closes. */
const HOLD = "echo locked; exec cat >/dev/null";
const MKDIR_LOCK_STALE_SECONDS = 600;
/** The official installers hold the lock while they download, which may take minutes. */
const LOCK_TIMEOUT_MS = 10 * 60_000;

/**
 * Run `fn` holding `<root>/install.lock`, the lock of Codex's official installers: install.ps1
 * opens it without sharing; install.sh `lockf`s it on macOS, else `flock`s it, else falls back to
 * creating `install.lock.d`. Pier uses the same mechanism, so it waits for a running `codex update`
 * (which holds the lock while it downloads) and the installer waits for Pier.
 */
export async function withCodexInstallLock<T>(
	paths: CodexInstallPaths,
	fn: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	await mkdir(paths.root, { recursive: true });
	const timeout = AbortSignal.timeout(LOCK_TIMEOUT_MS);
	const release = await acquireLock(paths.root, signal ? AbortSignal.any([signal, timeout]) : timeout).catch(
		(error: unknown) => {
			if (timeout.aborted && !signal?.aborted) {
				throw new Error("另一个 Codex 安装程序长时间占用安装锁（例如正在运行的 codex update），请稍后重试");
			}
			throw error;
		},
	);
	try {
		return await fn();
	} finally {
		await release();
	}
}

function findCommand(name: string): string | undefined {
	const dirs = [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), "/usr/bin", "/bin", "/usr/local/bin"];
	for (const dir of dirs) {
		const path = join(dir, name);
		try {
			if (statSync(path).isFile()) return path;
		} catch {
			// Not here.
		}
	}
	return undefined;
}

async function acquireLock(root: string, signal?: AbortSignal): Promise<() => Promise<void>> {
	const file = join(root, "install.lock");
	if (process.platform === "win32") {
		for (;;) {
			signal?.throwIfAborted();
			try {
				const handle = await open(file, constants.O_RDWR | constants.O_CREAT | UV_FS_O_EXLOCK);
				return () => handle.close();
			} catch (error) {
				// A sharing violation: the official installer holds it.
				if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
			}
			await sleep(250, undefined, { signal });
		}
	}
	const lockf = process.platform === "darwin" ? findCommand("lockf") : undefined;
	const flock = lockf ? undefined : findCommand("flock");
	if (lockf) return holdLock(lockf, ["-k", file], signal);
	if (flock) return holdLock(flock, [file], signal);
	return mkdirLock(join(root, "install.lock.d"), signal);
}

/** Holds the lock in a child process, which releases it when Pier closes its input or exits. */
function holdLock(command: string, args: string[], signal?: AbortSignal): Promise<() => Promise<void>> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, [...args, "/bin/sh", "-c", HOLD], { stdio: ["pipe", "pipe", "ignore"] });
		const closed = new Promise<void>((done) => child.once("close", () => done()));
		child.stdin.on("error", () => {});
		let output = "";
		let settled = false;
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", abort);
			child.kill();
			reject(error);
		};
		const abort = () => fail(signal?.reason);
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) return abort();
		child.once("error", (error) => fail(new Error(`无法获取 Codex 安装锁：${error.message}`)));
		child.once("close", (code) => fail(new Error(`无法获取 Codex 安装锁（${basename(command)} 退出码 ${code}）`)));
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();
			if (settled || !output.includes("locked")) return;
			settled = true;
			signal?.removeEventListener("abort", abort);
			resolvePromise(async () => {
				child.stdin.end();
				await closed;
			});
		});
	});
}

/** install.sh's fallback without `flock`/`lockf`, including its stale-lock rule. */
async function mkdirLock(directory: string, signal?: AbortSignal): Promise<() => Promise<void>> {
	for (;;) {
		signal?.throwIfAborted();
		try {
			await mkdir(directory);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		if (await staleMkdirLock(directory)) {
			await rm(directory, { recursive: true, force: true });
			continue;
		}
		await sleep(1000, undefined, { signal });
	}
	await writeFile(join(directory, "pid"), `${process.pid}\n`);
	await writeFile(join(directory, "started_at"), `${Math.floor(Date.now() / 1000)}\n`);
	return () => rm(directory, { recursive: true, force: true });
}

async function staleMkdirLock(directory: string): Promise<boolean> {
	const read = (name: string) => readFile(join(directory, name), "utf8").then(Number, () => 0);
	const pid = await read("pid");
	const startedAt = await read("started_at");
	if (pid > 0) {
		try {
			process.kill(pid, 0);
			return false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
		}
	}
	return !startedAt || Date.now() / 1000 - startedAt >= MKDIR_LOCK_STALE_SECONDS;
}

/**
 * Where Pier 0.3.29 and earlier installed Codex: releases in `~/.local/share/codex/versions`,
 * selected by the symlink `~/.local/bin/codex`, or on Windows by the junction
 * `~/.local/share/codex/current`, whose `bin` Pier put on the user's `PATH`. Codex does not
 * recognize this location, so `codex update` refused to update it.
 */
export function legacyCodexPaths(home: string, platform: NodeJS.Platform = process.platform) {
	const share = join(home, ".local", "share", "codex");
	return {
		versions: join(share, "versions"),
		/** The Windows command directory, on the user's `PATH`. */
		bin: join(share, "current", "bin"),
		command: platform === "win32" ? join(share, "current", "bin", "codex.exe") : join(home, ".local", "bin", "codex"),
		/** Where the first Windows versions copied the package's `bin`. */
		commands: join(home, ".local", "bin"),
		/** Temporary holder for retired copies, on the same volume. */
		share,
	};
}

/** The Codex selected in Pier's earlier location, resolved into its release. */
export function legacyCodexExecutable(home: string, platform: NodeJS.Platform = process.platform): string | undefined {
	const legacy = legacyCodexPaths(home, platform);
	try {
		const executable = realpathSync(legacy.command);
		return statSync(executable).isFile() && within(executable, realpathSync(legacy.versions)) ? executable : undefined;
	} catch {
		return undefined;
	}
}

/** The package directory around `<package>/bin/<executable>`, when its metadata is there too. */
export function completePackage(executable: string): string | undefined {
	const root = dirname(dirname(executable));
	return basename(dirname(executable)) === "bin" && existsSync(join(root, "codex-package.json")) ? root : undefined;
}

/** A complete package of `version` that Pier kept in its earlier location. */
export function keptLegacyPackage(versions: string, version: string, filename: string): string | undefined {
	let names: string[];
	try {
		names = readdirSync(versions);
	} catch {
		return undefined;
	}
	for (const name of names.filter((n) => n.startsWith(`${version}-`))) {
		const executable = join(versions, name, "bin", filename);
		try {
			if (statSync(executable).isFile() && completePackage(executable)) return join(versions, name);
		} catch {
			// Not a release directory.
		}
	}
	return undefined;
}

/** Files of Codex's `bin` that the first Windows versions of Pier copied next to `codex.exe`. */
const COPIED_COMPANIONS = [
	"codex-code-mode-host.exe",
	"codex-exec-server.exe",
	"codex-command-runner.exe",
	"codex-windows-sandbox-setup.exe",
];

/** The `codex.exe` that the first Windows versions of Pier copied into `~/.local/bin`, if any. */
export function copiedCodex(home: string, platform: NodeJS.Platform): string | undefined {
	if (platform !== "win32") return undefined;
	const copy = join(legacyCodexPaths(home, platform).commands, "codex.exe");
	return existsSync(copy) ? copy : undefined;
}

/**
 * The first Windows versions of Pier copied the files of Codex's `bin` into `~/.local/bin`, which
 * Pier also puts on `PATH` (for Claude Code). Remove those copies, which would run instead of the
 * installed Codex, together with older shell launchers. Programs still running stay in place until
 * the next Host start retries.
 */
export async function retireCopiedCodex(home: string, platform: NodeJS.Platform): Promise<void> {
	if (platform !== "win32") return;
	const legacy = legacyCodexPaths(home, platform);
	const names = new Set([...["exe", "cmd", "bat", "ps1"].map((ext) => `codex.${ext}`), ...COPIED_COMPANIONS]);
	for (const name of await readdir(legacy.share).catch(() => [])) {
		if (name.startsWith(".retired-"))
			await rm(join(legacy.share, name), { recursive: true, force: true }).catch(() => {});
	}
	let retired: string | undefined;
	for (const name of names) {
		const target = join(legacy.commands, name);
		try {
			if ((await lstat(target)).isDirectory()) continue;
			retired ??= join(legacy.share, `.retired-${randomUUID()}`);
			await mkdir(retired, { recursive: true, mode: 0o700 });
			// Windows can rename, but not delete, a program that is running.
			await rename(target, join(retired, name));
		} catch {
			// Missing, or in use; retried later.
		}
	}
	if (retired) await rm(retired, { recursive: true, force: true }).catch(() => {});
}
