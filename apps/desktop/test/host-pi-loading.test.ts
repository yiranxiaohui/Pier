/* biome-ignore-all lint/complexity/useLiteralKeys: Seed private store state without changing its public API. */
import type { PierClient } from "@pier/client";
import type { EventFrame, HostInfo } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../src/lib/bridge.ts";
import { LOCAL_NODE, PierStore } from "../src/lib/store.tsx";

beforeEach(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));
afterEach(() => vi.unstubAllGlobals());

const info = (patch: Partial<HostInfo>): HostInfo => ({
	hostId: "h",
	hostName: "studio",
	version: "0.3.25",
	protocolVersion: "1.83",
	platform: "win32",
	piVersion: "",
	agentDir: "C:\\Users\\me\\.pi\\agent",
	...patch,
});

const piChanged: EventFrame = { type: "evt", event: { type: "runtime.changed", runtime: "pi" } };

function setup(node: string) {
	const store = new PierStore({ kind: "tauri" } as unknown as Bridge);
	const request = vi.fn(async (method: string) => {
		if (method === "host.info") return info({ piVersion: "1.8.0" });
		if (method === "workspace.list") return { workspaces: [] };
		if (method === "task.list") return { tasks: [] };
		throw new Error(`Unexpected request: ${method}`);
	});
	store["clients"].set(node, { request } as unknown as PierClient);
	store["patchNode"](node, { connection: "open", hostInfo: info({ piLoading: true }) });
	return { store, request };
}

describe("a host that loads pi after it listens (1.83)", () => {
	it("shows this computer's pi once it has loaded, and lists its sessions again", async () => {
		const { store, request } = setup(LOCAL_NODE);
		expect(store.getState().localHostInfo?.piLoading).toBe(true);
		store["onLocalEvent"](piChanged);
		await vi.waitFor(() => expect(store.getState().localHostInfo).toMatchObject({ piVersion: "1.8.0" }));
		expect(store.getState().localHostInfo).not.toHaveProperty("piLoading");
		await vi.waitFor(() => expect(request).toHaveBeenCalledWith("workspace.list"));
	});

	it("does the same for a paired computer", async () => {
		const { store } = setup("peer");
		store["onNodeEvent"]("peer", piChanged);
		await vi.waitFor(() => expect(store.getState().nodes.peer?.hostInfo?.piVersion).toBe("1.8.0"));
	});

	it("does not read host info again for other agents", async () => {
		const { store, request } = setup(LOCAL_NODE);
		store["onLocalEvent"]({ type: "evt", event: { type: "runtime.changed", runtime: "codex" } });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(request).not.toHaveBeenCalled();
	});
});
