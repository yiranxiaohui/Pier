import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config.ts";
import { PiLoader, type PiLocation } from "../src/pi/sdk.ts";
import { DEV_PI_PACKAGE_DIR, Recorder, startTestHost, testPiSdk } from "./helpers.ts";

describe("a Host that listens before pi has loaded (1.83)", () => {
	const installed: PiLocation = {
		state: "found",
		installation: { packageDir: DEV_PI_PACKAGE_DIR, version: testPiSdk().version },
	};

	it("answers what needs no pi, loads pi when a request needs it, and tells clients", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const load = vi.fn(async () => {
			await gate;
			return testPiSdk();
		});
		const host = await startTestHost({ piLoader: new PiLoader({ locate: () => installed, load }), deferPiLoad: true });
		try {
			const client = await host.connect();
			const recorder = new Recorder();
			client.onEvent(recorder.handler);
			expect(client.host).toMatchObject({ piVersion: "", piLoading: true });
			const { workspace } = await client.request("workspace.add", { path: host.workspaceDir });
			expect(load).not.toHaveBeenCalled();

			const changed = recorder.waitForType("runtime.changed", recorder.mark());
			const sessions = client.request("session.list", { workspaceId: workspace.id });
			const runtimes = client.request("runtime.list");
			await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
			expect((await client.request("workspace.list")).workspaces.map((w) => w.id)).toEqual([workspace.id]);
			expect((await client.request("host.info")).piLoading).toBe(true);

			release();
			expect((await sessions).sessions).toEqual([]);
			expect((await runtimes).runtimes.find((r) => r.id === "pi")).toMatchObject({
				available: true,
				version: testPiSdk().version,
			});
			expect(await changed).toMatchObject({ event: { type: "runtime.changed", runtime: "pi" } });
			const info = await client.request("host.info");
			expect(info.piVersion).toBe(testPiSdk().version);
			expect(info).not.toHaveProperty("piLoading");
			expect(load).toHaveBeenCalledOnce();
		} finally {
			await host.close();
		}
	});

	it("tells clients when pi fails to load", async () => {
		const load = vi.fn(async (): Promise<ReturnType<typeof testPiSdk>> => {
			throw new Error("broken install");
		});
		const host = await startTestHost({ piLoader: new PiLoader({ locate: () => installed, load }), deferPiLoad: true });
		try {
			const client = await host.connect();
			const recorder = new Recorder();
			client.onEvent(recorder.handler);
			expect(client.host?.piLoading).toBe(true);
			const changed = recorder.waitForType("runtime.changed", recorder.mark());
			const pi = (await client.request("runtime.list")).runtimes.find((r) => r.id === "pi");
			expect(pi).toMatchObject({ available: false, reason: expect.stringContaining("broken install") });
			expect(await changed).toMatchObject({ event: { type: "runtime.changed", runtime: "pi" } });
			const info = await client.request("host.info");
			expect(info.piVersion).toBe("");
			expect(info).not.toHaveProperty("piLoading");
		} finally {
			await host.close();
		}
	});

	it("does not wait for a pi that is not installed", async () => {
		const load = vi.fn(async () => testPiSdk());
		const host = await startTestHost({
			piLoader: new PiLoader({ locate: () => ({ state: "missing" }), load }),
			deferPiLoad: true,
		});
		try {
			const client = await host.connect();
			expect(client.host?.piVersion).toBe("");
			expect(client.host).not.toHaveProperty("piLoading");
			expect(load).not.toHaveBeenCalled();
		} finally {
			await host.close();
		}
	});
});

describe("a Host without pi", () => {
	it("starts, reports why pi is unavailable, and loads pi once it is installed", async () => {
		let location: PiLocation = { state: "missing" };
		const loader = new PiLoader({ locate: () => location, load: async () => testPiSdk() });
		const host = await startTestHost({ piLoader: loader });
		try {
			const client = await host.connect();
			const recorder = new Recorder();
			client.onEvent(recorder.handler);
			expect(client.host?.piVersion).toBe("");

			const pi = (await client.request("runtime.list")).runtimes.find((r) => r.id === "pi");
			expect(pi).toMatchObject({ available: false, reason: expect.stringContaining("pi.dev/install.sh") });
			const { workspace } = await client.request("workspace.add", { path: host.workspaceDir });
			expect((await client.request("session.list", { workspaceId: workspace.id })).sessions).toEqual([]);
			expect(await client.request("model.list", { runtime: "pi" })).toEqual({ models: [] });
			await expect(client.request("session.create", { workspaceId: workspace.id })).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining("未找到 pi"),
			});
			await expect(client.request("provider.list")).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(client.request("extension.list")).rejects.toMatchObject({ code: "CONFLICT" });
			// pi's settings files do not need pi.
			expect((await client.request("settings.get")).user.exists).toBe(false);
			expect(await client.request("runtime.installStatus", { runtime: "pi" })).toMatchObject({
				installation: { runtime: "pi", state: "idle" },
				agent: { id: "pi", available: false },
			});

			// Installed in a terminal while the Host runs: picked up on the next use.
			location = { state: "found", installation: { packageDir: DEV_PI_PACKAGE_DIR, version: testPiSdk().version } };
			const changed = recorder.waitForType("runtime.changed", recorder.mark());
			const listed = (await client.request("runtime.list")).runtimes.find((r) => r.id === "pi");
			expect(listed).toMatchObject({ available: true, version: testPiSdk().version });
			expect(await changed).toMatchObject({ event: { type: "runtime.changed", runtime: "pi" } });
			expect((await client.request("provider.list")).providers.length).toBeGreaterThan(0);
			const { session } = await client.request("session.create", { workspaceId: workspace.id });
			expect(session.runtime).toBe("pi");

			// A newer pi on disk waits for a Host restart.
			location = { state: "found", installation: { packageDir: DEV_PI_PACKAGE_DIR, version: "99.0.0" } };
			expect(await client.request("runtime.installStatus", { runtime: "pi" })).toMatchObject({
				agent: { available: true, version: testPiSdk().version },
				installedVersion: "99.0.0",
			});
		} finally {
			await host.close();
		}
	});

	it("asks for Node.js before running pi's installer, after reading the user's PATH again", async () => {
		const loader = new PiLoader({ locate: () => ({ state: "missing" }), load: async () => testPiSdk() });
		const refreshPath = vi.fn(async () => ["C:\\Program Files\\nodejs\\"]);
		const host = await startTestHost({
			piLoader: loader,
			refreshPath,
			piInstaller: { platform: "win32", findNode: async () => ({}) },
		});
		try {
			const client = await host.connect();
			await client.request("runtime.install", { runtime: "pi", source: "npmmirror" });
			await vi.waitFor(async () =>
				expect((await client.request("runtime.installStatus", { runtime: "pi" })).installation.state).toBe("error"),
			);
			expect((await client.request("runtime.installStatus", { runtime: "pi" })).installation).toMatchObject({
				state: "error",
				source: "npmmirror",
				error: expect.stringContaining("winget install OpenJS.NodeJS.LTS"),
				nodeRequirement: { minimum: "22.19.0", problem: "missing", command: "winget install OpenJS.NodeJS.LTS" },
			});
			expect(refreshPath).toHaveBeenCalledOnce();
			// Background updates keep the route of the last manual installation (1.73).
			expect(new ConfigStore(join(host.root, "pier", "config.json")).agentUpdate("pi")).toEqual({
				enabled: true,
				source: "npmmirror",
			});
		} finally {
			await host.close();
		}
	});
});
