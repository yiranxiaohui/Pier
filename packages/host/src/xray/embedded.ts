import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { PierProtocolError } from "@pier/protocol";
import releases from "../../data/xray-releases.json" with { type: "json" };

const platform = `${process.platform}-${process.arch}`;
const prefix = `pier-xray-${platform}-`;
const filename = process.platform === "win32" ? "xray.exe" : "xray";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const decompress = promisify(gunzip);

/** Bun exposes --asset files as blobs. Listing sources must never decompress or start the core. */
export function embeddedXray(
	dir: string,
	files = (globalThis as { Bun?: { embeddedFiles?: File[] } }).Bun?.embeddedFiles,
) {
	const core = files?.find((f) => f.name.startsWith(prefix));
	const license = files?.find((f) => f.name === "pier-xray-LICENSE.txt");
	if (!core || !license) return undefined;
	const digest = core.name.slice(prefix.length, -3);
	if (!core.name.endsWith(".gz") || !/^[a-f0-9]{64}$/.test(digest)) return undefined;
	return new EmbeddedXray(join(dir, "bundled", `${releases.version}-${platform}`), core, license, digest);
}

class EmbeddedXray {
	readonly version = releases.version;
	private pending?: Promise<string>;
	private verified?: string;

	constructor(
		private readonly dir: string,
		private readonly core: Blob,
		private readonly license: Blob,
		private readonly digest: string,
	) {}

	/** Multiple accounts may bind or reconnect concurrently, including after a Host restart. */
	prepare(): Promise<string> {
		this.pending ??= this.extract()
			.catch(() => {
				throw new PierProtocolError("CONFLICT", "无法准备内置 Xray，请检查 Pier 数据目录的权限和剩余空间。");
			})
			.finally(() => {
				this.pending = undefined;
			});
		return this.pending;
	}

	private async cached(path: string) {
		const stat = await lstat(path).catch(() => undefined);
		if (!stat?.isFile() || stat.size > 64 * 1024 * 1024 || (process.platform !== "win32" && !(stat.mode & 0o100)))
			return false;
		const key = [stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(":");
		if (key === this.verified) return true;
		if (sha256(await readFile(path)) !== this.digest) return false;
		this.verified = key;
		return true;
	}

	private async extract() {
		const executable = join(this.dir, filename);
		if (await this.cached(executable)) return executable;

		const bytes = await decompress(Buffer.from(await this.core.arrayBuffer()), { maxOutputLength: 64 * 1024 * 1024 });
		if (sha256(bytes) !== this.digest) throw new Error("Embedded Xray checksum mismatch");
		await mkdir(this.dir, { recursive: true, mode: 0o700 });
		const staging = await mkdtemp(join(this.dir, ".prepare-"));
		try {
			await writeFile(join(staging, "LICENSE"), Buffer.from(await this.license.arrayBuffer()), { mode: 0o600 });
			await writeFile(join(staging, filename), bytes, { mode: 0o700 });
			await rename(join(staging, "LICENSE"), join(this.dir, "LICENSE"));
			await rename(join(staging, filename), executable);
			if (!(await this.cached(executable))) throw new Error("Cached Xray checksum mismatch");
			return executable;
		} finally {
			await rm(staging, { recursive: true, force: true });
		}
	}
}
