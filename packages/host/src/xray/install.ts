import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { PierProtocolError } from "@pier/protocol";
import { findExecutable, probeVersion } from "../runtimes/executable.ts";

// SHA-256 of the complete platform archives published by XTLS/Xray-core. Never trust a URL or checksum from a feed.
const version = "26.12.22";
const releases: Record<string, [string, string]> = {
	"linux-x64": ["linux-64", "70d9c5eaee8950b117c1a00ee118ae1e65d3bfd4217c7447a4b37b0cb9d7d34e"],
	"linux-arm64": ["linux-arm64-v8a", "8285bb6947cd549abdee391ec022860bdf1230a410b4fc57bd2ecbedbe9c4bd6"],
	"darwin-x64": ["macos-64", "feb840618e02b5df981a920f19b00222c5ff939dfde8e56ac2f7b2cf5a91e6da"],
	"darwin-arm64": ["macos-arm64-v8a", "c3557df4142391c5d10e9f05ef35bd7ed5ea0bb6e6d847eeb03ec350db2f130d"],
	"win32-x64": ["windows-64", "911102b2e68f91e38c44a54081657c25c586a1f4119a809b68e24c2e382a369d"],
	"win32-arm64": ["windows-arm64-v8a", "7617ed02a0cbe8c1257d042b3adc0ce480df148fbd60dce72259341e606811db"],
};
const release = releases[`${process.platform}-${process.arch}`];
const filename = process.platform === "win32" ? "xray.exe" : "xray";

export function xrayExecutable(dir: string) {
	return findExecutable("xray", process.env.PIER_XRAY_PATH, join(dir, version, filename));
}

export function canInstallXray() {
	return !!release && !process.env.PIER_XRAY_PATH;
}

export async function readLimited(response: Response, max: number): Promise<Buffer> {
	if (!response.ok || !response.body || Number(response.headers.get("content-length")) > max) {
		await response.body?.cancel();
		throw new Error("Invalid response");
	}
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.byteLength;
		if (size > max) throw new Error("Response too large");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

export async function installXray(dir: string, abort: AbortSignal) {
	if (!canInstallXray() || !release) throw new PierProtocolError("UNSUPPORTED", "请在主机设置 PIER_XRAY_PATH。");
	const [platform, sha256] = release;
	const url = `https://github.com/XTLS/Xray-core/releases/download/v${version}/Xray-${platform}.zip`;
	const signal = AbortSignal.any([abort, AbortSignal.timeout(180_000)]);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const staging = await mkdtemp(join(dir, ".install-"));
	try {
		const response = await fetch(url, { signal });
		if (!response.url.startsWith("https://")) throw new Error("Unexpected redirect");
		const zip = await readLimited(response, 32 * 1024 * 1024);
		if (createHash("sha256").update(zip).digest("hex") !== sha256)
			throw new PierProtocolError("CONFLICT", "Xray 安装包 SHA-256 校验失败，未安装。");
		const file = join(staging, "release.zip");
		await writeFile(file, zip, { mode: 0o600 });
		const linux = process.platform === "linux";
		await promisify(execFile)(linux ? "unzip" : "tar", [linux ? "-q" : "-xf", file, filename, "LICENSE"], {
			cwd: staging,
			signal,
			windowsHide: true,
		});
		await rm(file);
		const binary = join(staging, filename);
		await chmod(binary, 0o700);
		if ((await probeVersion(binary, 5000, { args: ["version"] })) !== version) throw new Error("Unexpected binary");
		signal.throwIfAborted();
		await rename(staging, join(dir, version));
	} catch (e) {
		if (e instanceof PierProtocolError) throw e;
		throw new PierProtocolError(
			"CONFLICT",
			"安装 Xray 失败，请检查 GitHub 网络和解压工具（Linux 需要 unzip），或手动安装后设置 PIER_XRAY_PATH。",
		);
	} finally {
		await rm(staging, { recursive: true, force: true }).catch(() => {});
	}
}
