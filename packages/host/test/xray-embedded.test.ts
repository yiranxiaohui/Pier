import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import releases from "../data/xray-releases.json" with { type: "json" };
import { embeddedXray } from "../src/xray/embedded.ts";
import { XraySources } from "../src/xray/sources.ts";
import { startTestHost } from "./helpers.ts";

const platform = `${process.platform}-${process.arch}`;
const digest = createHash("sha256").update("core").digest("hex");
const payload = (contents = "core", target = platform) => [
	new File([Uint8Array.from(gzipSync(contents))], `pier-xray-${target}-${digest}.gz`),
	new File(["license"], "pier-xray-LICENSE.txt"),
];

describe("embedded Xray-core", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pier-embedded-xray-"));
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	it("selects the correct platform, extracts once on demand, and checks the cached executable again after restart", async () => {
		const files = payload();
		expect(embeddedXray(dir, payload("wrong", "another-platform"))).toBeUndefined();
		expect(embeddedXray(dir, files.slice(0, 1))).toBeUndefined();
		const core = embeddedXray(dir, files);
		if (!core) throw new Error("missing embedded Xray");
		expect(readdirSync(dir)).toEqual([]);
		const a = core.prepare();
		expect(core.prepare()).toBe(a);
		const path = await a;
		expect(readFileSync(path, "utf8")).toBe("core");
		expect(readFileSync(join(dirname(path), "LICENSE"), "utf8")).toBe("license");
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o700);
		const read = vi.spyOn(files[0] as File, "arrayBuffer");
		expect(await embeddedXray(dir, files)?.prepare()).toBe(path);
		expect(read).not.toHaveBeenCalled();
		writeFileSync(path, "modified");
		expect(await core.prepare()).toBe(path);
		expect(readFileSync(path, "utf8")).toBe("core");
		rmSync(path);
		expect(await core.prepare()).toBe(path);
		expect(read).toHaveBeenCalledTimes(2);
		expect(readdirSync(dirname(path))).not.toContainEqual(expect.stringMatching(/^\.prepare-/));
	});

	it("rejects invalid embedded bytes without writing an executable or fetching a replacement", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		await expect(embeddedXray(dir, payload("invalid"))?.prepare()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readdirSync(dir)).toEqual([]);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("reports the bundled version without extracting and honors explicit paths, including invalid ones", async () => {
		const t = await startTestHost();
		try {
			vi.stubEnv("PIER_XRAY_PATH", "");
			vi.stubGlobal("Bun", { embeddedFiles: payload() });
			const sources = new XraySources(t.host.pierDir, t.host.config);
			const status = sources.list();
			expect(status).toMatchObject({ installed: true, installable: false, bundledVersion: releases.version });
			expect(await sources.change({ action: "install" })).toEqual(status);
			expect(existsSync(join(t.host.pierDir, "xray"))).toBe(false);
			vi.stubEnv("PIER_XRAY_PATH", process.execPath);
			expect(sources.list().installed).toBe(true);
			expect(sources.list().bundledVersion).toBeUndefined();
			vi.stubEnv("PIER_XRAY_PATH", join(dir, "absent"));
			expect(sources.list()).toMatchObject({ installed: false, installable: false });
			expect(sources.list().bundledVersion).toBeUndefined();
			sources.shutdown();
		} finally {
			await t.close();
		}
	});
});
