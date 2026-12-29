import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import releases from "../data/xray-releases.json" with { type: "json" };

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Fetch at build time only. A pre-seeded archive also permits offline builds.
function archiveFor({ platform, sha256: expected }) {
	const dir = join(import.meta.dirname, "../.tsbuild/xray", releases.version);
	const name = `Xray-${platform}.zip`;
	const archive = join(dir, name);
	if (existsSync(archive) && sha256(readFileSync(archive)) === expected) return archive;
	mkdirSync(dir, { recursive: true });
	const temp = join(dir, `.${randomUUID()}.zip`);
	try {
		console.log(`Downloading Xray-core ${releases.version} (${platform})…`);
		execFileSync(
			"curl",
			[
				"-q",
				"--proto",
				"=https",
				"--fail",
				"--location",
				"--silent",
				"--show-error",
				"--retry",
				"3",
				"--connect-timeout",
				"20",
				"--max-time",
				"180",
				"--max-filesize",
				String(32 * 1024 * 1024),
				"--output",
				temp,
				`https://github.com/XTLS/Xray-core/releases/download/v${releases.version}/${name}`,
			],
			{ stdio: "inherit" },
		);
		if (sha256(readFileSync(temp)) !== expected) throw new Error(`SHA-256 mismatch for ${name}`);
		renameSync(temp, archive);
		return archive;
	} finally {
		rmSync(temp, { force: true });
	}
}

/** Bundle just the unmodified target executable and its license. Do not run a cross-compiled binary. */
export function xrayAssets(target, staging) {
	const match = target?.match(/^bun-(linux|darwin|windows)-(x64|arm64)(?:-|$)/);
	if (target && !match) throw new Error(`Unsupported Xray target: ${target}`);
	const os = match ? (match[1] === "windows" ? "win32" : match[1]) : process.platform;
	const key = `${os}-${match?.[2] ?? process.arch}`;
	const release = releases.targets[key];
	if (!release) throw new Error(`No pinned Xray build for ${key}`);
	const archive = archiveFor(release);
	const filename = os === "win32" ? "xray.exe" : "xray";
	// Git Bash may put GNU tar ahead of Windows' ZIP-capable bsdtar.
	const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
	const linux = process.platform === "linux";
	execFileSync(linux ? "unzip" : tar, [linux ? "-q" : "-xf", archive, filename, "LICENSE"], { cwd: staging });
	const binary = readFileSync(join(staging, filename));
	const license = readFileSync(join(staging, "LICENSE"));
	if (!binary.length || !license.length) throw new Error(`Incomplete Xray archive for ${key}`);
	const core = join(staging, `pier-xray-${key}-${sha256(binary)}.gz`);
	const notice = join(staging, "pier-xray-LICENSE.txt");
	writeFileSync(core, gzipSync(binary));
	writeFileSync(notice, license);
	console.log(`Embedding Xray-core ${releases.version} (${key})`);
	return ["--asset", core, "--asset", notice];
}
