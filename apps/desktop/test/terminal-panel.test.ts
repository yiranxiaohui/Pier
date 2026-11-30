import type { WorkspaceInfo } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalPanelHost } from "../src/lib/terminals.ts";

vi.mock("@xterm/xterm", () => ({
	Terminal: class {
		options = {};
		rows = 24;
		cols = 80;
		loadAddon() {}
		attachCustomKeyEventHandler() {}
		onData() {}
		onBinary() {}
		onResize() {}
		onTitleChange() {}
		focus() {}
		dispose() {}
	},
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("../src/lib/theme.ts", () => ({ currentTheme: () => "dark", onThemeChange: () => () => {} }));
vi.mock("../src/lib/bridge.ts", () => ({
	bridge: { terminal: undefined, openExternal: async () => {}, readClipboardText: async () => "" },
}));

/** The right-hand panel's terminal tab, as the app installs it: shown or not, and what was asked. */
function fakePanel() {
	const calls: string[] = [];
	let shown = false;
	const panel: TerminalPanelHost = {
		shown: () => shown,
		show: () => {
			calls.push("show");
			shown = true;
		},
		hide: () => {
			calls.push("hide");
			shown = false;
		},
		closed: (workspaceId) => {
			calls.push(`closed:${workspaceId ?? "none"}`);
			shown = false;
		},
	};
	return { panel, calls, setShown: (value: boolean) => (shown = value) };
}

function workspace(id: string): WorkspaceInfo {
	return { id, name: id, path: `/home/me/${id}` } as WorkspaceInfo;
}

async function load() {
	vi.resetModules();
	const { TerminalManager, activeTerminal, workspaceTerminals } = await import("../src/lib/terminals.ts");
	const manager = new TerminalManager(
		undefined,
		async () => {},
		async () => "",
	);
	const fake = fakePanel();
	manager.setPanel(fake.panel);
	/** The terminals the panel shows for a workspace, and which of them is on screen. */
	const view = (id?: string) => {
		const tabs = workspaceTerminals(manager.getState(), id);
		return { keys: tabs.map((tab) => tab.key), active: activeTerminal(manager.getState(), tabs) };
	};
	return { manager, view, ...fake };
}

beforeEach(() => {
	vi.stubGlobal("navigator", { platform: "Linux x86_64", userAgent: "" });
	vi.stubGlobal("document", {
		createElement: () => ({ className: "", remove() {} }),
		documentElement: {},
	});
	vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
	vi.stubGlobal("requestAnimationFrame", () => 0);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("terminals in the right-hand panel", () => {
	it("shows the terminal tab for a new workspace terminal, not for a remote hosts page shell", async () => {
		const { manager, calls } = await load();
		manager.create({ node: "peer" });
		expect(calls).toEqual([]);
		manager.create();
		expect(calls).toEqual(["show"]);
		expect(manager.getState().tabs).toHaveLength(2);
	});

	it("toggles the tab, opening a terminal the first time and keeping the shells when hiding", async () => {
		const { manager, calls } = await load();
		manager.toggle();
		expect(calls).toEqual(["show"]);
		expect(manager.getState().tabs).toHaveLength(1);
		manager.toggle();
		expect(calls).toEqual(["show", "hide"]);
		expect(manager.getState().tabs).toHaveLength(1);
		// Showing again brings back the same terminal rather than another one.
		manager.toggle();
		expect(calls).toEqual(["show", "hide", "show"]);
		expect(manager.getState().tabs).toHaveLength(1);
	});

	it("only shows or only hides when asked to", async () => {
		const { manager, calls, setShown } = await load();
		manager.toggle({}, false);
		expect(calls).toEqual([]);
		manager.create();
		manager.toggle({}, true);
		expect(calls).toEqual(["show", "show"]);
		expect(manager.getState().tabs).toHaveLength(1);
		setShown(false);
		manager.toggle({}, false);
		expect(calls).toEqual(["show", "show"]);
	});

	it("closes the terminal tab with the last terminal", async () => {
		const { manager, calls, view } = await load();
		const first = manager.create();
		const second = manager.create();
		manager.close(first);
		expect(calls).toEqual(["show", "show"]);
		expect(view().active).toBe(second);
		manager.close(second);
		expect(calls).toEqual(["show", "show", "closed:none"]);
		expect(manager.getState()).toEqual({ tabs: [], recent: [] });
	});
});

describe("terminals per workspace", () => {
	it("keeps each workspace's terminals apart, and running while another workspace is on screen", async () => {
		const { manager, view } = await load();
		const a = manager.create({ workspace: workspace("a") });
		const b = manager.create({ workspace: workspace("b") });
		expect(view("a")).toEqual({ keys: [a], active: a });
		expect(view("b")).toEqual({ keys: [b], active: b });
		expect(manager.getState().tabs.find((tab) => tab.key === a)).toMatchObject({ workspaceId: "a", cwd: "/home/me/a" });
	});

	it("opens a terminal for a workspace without one, even while the tab shows another workspace's", async () => {
		const { manager, calls, view } = await load();
		const a = manager.create({ workspace: workspace("a") });
		expect(calls).toEqual(["show"]);
		// Switching to workspace b leaves a's terminal running, and the tab open but empty.
		manager.toggle({ workspace: workspace("b") });
		expect(calls).toEqual(["show", "show"]);
		expect(view("b").keys).toHaveLength(1);
		expect(view("a")).toEqual({ keys: [a], active: a });
		// With b's terminal on screen, the shortcut hides the tab again.
		manager.toggle({ workspace: workspace("b") });
		expect(calls).toEqual(["show", "show", "hide"]);
		expect(manager.getState().tabs).toHaveLength(2);
	});

	it("shows the terminal each workspace showed last", async () => {
		const { manager, view } = await load();
		const a1 = manager.create({ workspace: workspace("a") });
		const a2 = manager.create({ workspace: workspace("a") });
		manager.select(a1);
		const b1 = manager.create({ workspace: workspace("b") });
		manager.create({ workspace: workspace("b") });
		manager.select(b1);
		expect(view("a")).toEqual({ keys: [a1, a2], active: a1 });
		expect(view("b").active).toBe(b1);
	});

	it("hands over to the closed terminal's neighbour within its workspace", async () => {
		const { manager, view } = await load();
		const a1 = manager.create({ workspace: workspace("a") });
		const a2 = manager.create({ workspace: workspace("a") });
		const a3 = manager.create({ workspace: workspace("a") });
		manager.select(a2);
		const b1 = manager.create({ workspace: workspace("b") });
		manager.close(a2);
		expect(view("a")).toEqual({ keys: [a1, a3], active: a3 });
		// b's terminal, shown after a2, stays the latest one.
		expect(manager.getState().recent.at(-1)).toBe(b1);
		// Closing one that is not on screen keeps the one that is.
		manager.close(a1);
		expect(view("a")).toEqual({ keys: [a3], active: a3 });
	});

	it("reports which workspace lost its last terminal", async () => {
		const { manager, calls } = await load();
		const a = manager.create({ workspace: workspace("a") });
		const b = manager.create({ workspace: workspace("b") });
		manager.close(b);
		expect(calls).toEqual(["show", "show", "closed:b"]);
		manager.close(a);
		expect(calls).toEqual(["show", "show", "closed:b", "closed:a"]);
	});
});
