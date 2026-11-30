/**
 * Integrated terminals: tab state plus the xterm.js instances behind them.
 *
 * The xterm instances live outside React so terminals keep their scrollback and keep
 * running while their tab of the right-hand panel is closed, the settings page is open, or the
 * user switches sessions. React components only attach an instance's element to the visible
 * container. The app tells the manager how to show that tab (`setPanel`).
 *
 * A terminal runs on the computer of the workspace it was opened for: this one through the
 * desktop app's pseudo-terminals, a paired one through its Pier Host (`terminal.*`). The
 * store decides which (`setResolver`).
 *
 * Each workspace has its own terminals: the right-hand panel shows those of the workspace on
 * screen (`workspaceTerminals`), and the others keep running until their workspace is back.
 * The remote hosts page shows a computer's terminals, whatever their workspace.
 */

import type { WorkspaceInfo } from "@pier/protocol";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITheme, Terminal } from "@xterm/xterm";
import { useSyncExternalStore } from "react";
import { type Bridge, bridge, type TerminalBridge } from "./bridge.ts";
import { currentTheme as currentAppTheme, onThemeChange } from "./theme.ts";

export type TerminalStatus = "starting" | "running" | "exited" | "failed";

export interface TerminalTab {
	key: string;
	node?: string;
	/** Shell name once started, e.g. `zsh`. */
	shell?: string;
	/** Directory the shell started in. */
	cwd?: string;
	workspaceId?: string;
	workspaceName?: string;
	/** Name of the other computer the shell runs on; unset on this computer. */
	hostName?: string;
	status: TerminalStatus;
	exitCode?: number | null;
	/** The title the shell set (OSC 0/2), shown as a tooltip. */
	title?: string;
}

export interface TerminalState {
	tabs: TerminalTab[];
	/**
	 * Terminal keys from the least to the most recently shown. A view of some of the terminals
	 * (a workspace's, a computer's) brings the latest of its own to the front (`activeTerminal`).
	 */
	recent: string[];
}

/**
 * Where the workspace terminals show: the right-hand panel's terminal tab, with those of the
 * workspace on screen. Terminals opened on the remote hosts page (`node`) show there instead
 * and leave the panel alone.
 */
export interface TerminalPanelHost {
	/** The terminal tab is on screen. */
	shown(): boolean;
	/** Open the terminal tab, or bring it to the front. */
	show(): void;
	/** Hide the right-hand panel; the terminals keep running. */
	hide(): void;
	/**
	 * The last terminal of a workspace (undefined: of none) closed: close the terminal tab if it
	 * shows that workspace.
	 */
	closed(workspaceId: string | undefined): void;
}

export interface OpenTerminalOptions {
	node?: string;
	workspace?: WorkspaceInfo;
	/** Start directory; defaults to the workspace root, then the home directory. */
	cwd?: string;
}

/** Where a terminal runs. */
export interface TerminalTarget {
	backend: TerminalBridge;
	node: string;
	/** Set for another computer. */
	hostName?: string;
}

/** Picks the computer for a new terminal; undefined when it cannot run terminals. */
export type TerminalResolver = (workspace: WorkspaceInfo | undefined, node?: string) => TerminalTarget | undefined;

interface Instance {
	term: Terminal;
	fit: FitAddon;
	element: HTMLDivElement;
	opened: boolean;
	/** What runs the shell; undefined when the computer cannot run terminals. */
	backend: TerminalBridge | undefined;
	id?: number;
	/** Input typed before the shell was ready. */
	pending: Array<{ data: string; binary: boolean }>;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const isWindows = !isMac && typeof navigator !== "undefined" && /Win/.test(navigator.platform || navigator.userAgent);

/** Copy / paste / clear shortcuts on this platform, shown in the terminal's context menu. */
export const TERMINAL_SHORTCUTS: { copy: string; paste: string; clear?: string } = isMac
	? { copy: "⌘C", paste: "⌘V", clear: "⌘K" }
	: isWindows
		? { copy: "Ctrl+C", paste: "Ctrl+V" }
		: { copy: "Ctrl+Shift+C", paste: "Ctrl+Shift+V" };

const DARK_ANSI = {
	black: "#1c1e25",
	red: "#f06464",
	green: "#3fb96f",
	yellow: "#e9b44c",
	blue: "#6aa4f0",
	magenta: "#c678dd",
	cyan: "#2ab5aa",
	white: "#c9ccd6",
	brightBlack: "#646773",
	brightRed: "#ff8a8a",
	brightGreen: "#7ee2a8",
	brightYellow: "#f5cf7a",
	brightBlue: "#94bff7",
	brightMagenta: "#dba4ea",
	brightCyan: "#5fd6cb",
	brightWhite: "#ececf1",
};

const LIGHT_ANSI = {
	black: "#24262d",
	red: "#c93c3c",
	green: "#1f8a4c",
	yellow: "#9a6a00",
	blue: "#2f63b8",
	magenta: "#9b3fb5",
	cyan: "#138a81",
	white: "#6b6e7a",
	brightBlack: "#8a8d99",
	brightRed: "#e05252",
	brightGreen: "#2ba35f",
	brightYellow: "#b58300",
	brightBlue: "#3f7ad6",
	brightMagenta: "#b152cc",
	brightCyan: "#1aa198",
	brightWhite: "#2a2c33",
};

function cssVar(name: string, fallback: string): string {
	const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
	return value || fallback;
}

function currentTheme(): ITheme {
	const light = currentAppTheme() === "light";
	return {
		background: cssVar("--bg", light ? "#ffffff" : "#111217"),
		foreground: cssVar("--text", light ? "#1c1d22" : "#ececf1"),
		cursor: cssVar("--accent", light ? "#1c1b19" : "#ebe7df"),
		cursorAccent: cssVar("--bg", light ? "#ffffff" : "#111217"),
		selectionBackground: cssVar("--accent-ring", light ? "rgba(40, 32, 20, 0.25)" : "rgba(235, 231, 223, 0.32)"),
		scrollbarSliderBackground: light ? "rgba(0, 0, 0, 0.14)" : "rgba(255, 255, 255, 0.12)",
		scrollbarSliderHoverBackground: light ? "rgba(0, 0, 0, 0.24)" : "rgba(255, 255, 255, 0.2)",
		scrollbarSliderActiveBackground: light ? "rgba(0, 0, 0, 0.3)" : "rgba(255, 255, 255, 0.26)",
		...(light ? LIGHT_ANSI : DARK_ANSI),
	};
}

function fontFamily(): string {
	return cssVar("--mono", "Menlo, Consolas, 'DejaVu Sans Mono', monospace");
}

export class TerminalManager {
	private state: TerminalState;
	private readonly listeners = new Set<() => void>();
	private readonly instances = new Map<string, Instance>();
	private nextKey = 0;
	/** Hangs up shells orphaned by a page reload, once, before the first spawn. */
	private cleanup: Promise<void> | undefined;
	private linkOpener: ((url: string, tab?: TerminalTab) => void) | undefined;
	setLinkOpener(opener: (url: string, tab?: TerminalTab) => void): void {
		this.linkOpener = opener;
	}
	private resolver: TerminalResolver = () => (this.backend ? { backend: this.backend, node: "local" } : undefined);
	private panel: TerminalPanelHost | undefined;

	constructor(
		private readonly backend: TerminalBridge | undefined,
		private readonly openExternal: Bridge["openExternal"],
		private readonly readClipboard: Bridge["readClipboardText"],
	) {
		this.state = { tabs: [], recent: [] };
		onThemeChange(() => {
			const theme = currentTheme();
			for (const instance of this.instances.values()) instance.term.options.theme = theme;
		});
	}

	/** Whether this computer can run terminals (the desktop app). */
	get supported(): boolean {
		return this.backend !== undefined;
	}

	/** This computer's terminals, for resolvers. */
	get local(): TerminalBridge | undefined {
		return this.backend;
	}

	setResolver(resolver: TerminalResolver): void {
		this.resolver = resolver;
	}

	setPanel(panel: TerminalPanelHost): void {
		this.panel = panel;
	}

	getState = (): TerminalState => this.state;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	private set(next: Partial<TerminalState>): void {
		this.state = { ...this.state, ...next };
		for (const listener of this.listeners) listener();
	}

	private patchTab(key: string, patch: Partial<TerminalTab>): void {
		if (!this.state.tabs.some((t) => t.key === key)) return;
		this.set({ tabs: this.state.tabs.map((t) => (t.key === key ? { ...t, ...patch } : t)) });
	}

	/**
	 * Show or hide the terminal tab with the terminals of `workspace`. Showing it opens one when
	 * the workspace has none, as does asking again while the tab shows none (the user switched
	 * away from another workspace's terminals).
	 */
	toggle(options: OpenTerminalOptions = {}, open?: boolean): void {
		const tabs = workspaceTerminals(this.state, options.workspace?.id);
		if (!(open ?? (!this.panel?.shown() || !tabs.length))) {
			if (this.panel?.shown()) this.panel.hide();
			return;
		}
		if (!tabs.length) {
			this.create(options);
			return;
		}
		this.panel?.show();
		this.focusLater(activeTerminal(this.state, tabs));
	}

	select(key: string): void {
		const recent = this.state.recent;
		if (recent.at(-1) !== key) this.set({ recent: [...recent.filter((k) => k !== key), key] });
		this.focusLater(key);
	}

	/**
	 * Open a new terminal and show it: in the terminal tab of the right-hand panel, or with `node`
	 * on the remote hosts page. The shell starts once the terminal is laid out.
	 */
	create({ workspace, cwd, node }: OpenTerminalOptions = {}): string {
		const key = `t${++this.nextKey}`;
		const target = this.resolver(workspace, node);
		const tab: TerminalTab = {
			key,
			node: target?.node ?? node,
			status: "starting",
			...((cwd ?? workspace?.path) ? { cwd: cwd ?? workspace?.path } : {}),
			...(workspace ? { workspaceId: workspace.id, workspaceName: workspace.name } : {}),
			...(target?.hostName ? { hostName: target.hostName } : {}),
		};
		this.instances.set(key, this.createInstance(key, target?.backend));
		this.set({ tabs: [...this.state.tabs, tab], recent: [...this.state.recent, key] });
		if (!node) this.panel?.show();
		return key;
	}

	/**
	 * Close a terminal and hang up its shell. When it was its workspace's terminal on screen, its
	 * neighbour takes over, as in a browser; closing a workspace's last one closes the terminal
	 * tab when it shows that workspace.
	 */
	close(key: string): void {
		const instance = this.instances.get(key);
		if (instance) {
			this.instances.delete(key);
			if (instance.id !== undefined) void instance.backend?.kill(instance.id).catch(() => {});
			instance.term.dispose();
			instance.element.remove();
		}
		const closed = this.state.tabs.find((t) => t.key === key);
		if (!closed) return;
		const siblings = workspaceTerminals(this.state, closed.workspaceId);
		const rest = siblings.filter((t) => t !== closed);
		const neighbour = rest[Math.min(siblings.indexOf(closed), rest.length - 1)];
		const recent =
			neighbour && activeTerminal(this.state, siblings) === key
				? this.state.recent.filter((k) => k !== neighbour.key).map((k) => (k === key ? neighbour.key : k))
				: this.state.recent.filter((k) => k !== key);
		this.set({ tabs: this.state.tabs.filter((t) => t !== closed), recent });
		if (rest.length) this.focusLater(activeTerminal(this.state, rest));
		else this.panel?.closed(closed.workspaceId);
	}

	/** Hang up every shell, e.g. before quitting. */
	closeAll(): void {
		for (const tab of [...this.state.tabs]) this.close(tab.key);
	}

	clear(key: string): void {
		this.instances.get(key)?.term.clear();
	}

	hasSelection(key: string): boolean {
		return this.instances.get(key)?.term.hasSelection() ?? false;
	}

	/** Copy the selected text to the clipboard. */
	copySelection(key: string): void {
		const instance = this.instances.get(key);
		if (instance) this.copy(instance);
	}

	/** Paste the clipboard's text into the shell (bracketed when the program asked for it). */
	paste(key: string): void {
		const instance = this.instances.get(key);
		if (instance) this.pasteInto(key, instance);
	}

	selectAll(key: string): void {
		this.instances.get(key)?.term.selectAll();
	}

	private copy(instance: Instance): void {
		const selection = instance.term.getSelection();
		if (selection) void navigator.clipboard?.writeText(selection).catch(() => {});
	}

	private pasteInto(key: string, instance: Instance): void {
		void this.readClipboard()
			.then((text) => {
				if (text && this.instances.get(key) === instance) instance.term.paste(text);
			})
			.catch(() => {});
	}

	/** Show a tab's terminal in `container` (the visible panel body), replacing the previous one. */
	attach(key: string, container: HTMLElement): void {
		const instance = this.instances.get(key);
		if (!instance) return;
		if (instance.element.parentElement !== container) container.replaceChildren(instance.element);
		if (!instance.opened) {
			instance.opened = true;
			instance.term.open(instance.element);
			this.fit(key);
			instance.term.focus();
			void this.start(key, instance);
		} else {
			this.fit(key);
			instance.term.refresh(0, instance.term.rows - 1);
		}
	}

	/** Resize a terminal to its container; the PTY follows through `onResize`. */
	fit(key: string): void {
		const instance = this.instances.get(key);
		if (!instance?.opened || !instance.element.isConnected || !instance.element.clientWidth) return;
		try {
			instance.fit.fit();
		} catch {
			// Not laid out yet.
		}
	}

	focus(key: string): void {
		this.instances.get(key)?.term.focus();
	}

	private focusLater(key: string | undefined): void {
		if (key) requestAnimationFrame(() => this.focus(key));
	}

	private createInstance(key: string, backend: TerminalBridge | undefined): Instance {
		const element = document.createElement("div");
		element.className = "terminal-instance";
		const term = new Terminal({
			allowProposedApi: false,
			cursorBlink: true,
			fontFamily: fontFamily(),
			fontSize: 13,
			lineHeight: 1.15,
			macOptionIsMeta: true,
			scrollback: 5000,
			theme: currentTheme(),
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.loadAddon(
			new WebLinksAddon((event, uri) => {
				event.preventDefault();
				if (this.linkOpener)
					this.linkOpener(
						uri,
						this.state.tabs.find((tab) => tab.key === key),
					);
				else void this.openExternal(uri);
			}),
		);
		const instance: Instance = { term, fit, element, opened: false, backend, pending: [] };

		term.attachCustomKeyEventHandler((event) => this.handleKey(key, instance, event));
		term.onData((data) => this.input(key, instance, data, false));
		term.onBinary((data) => this.input(key, instance, data, true));
		term.onResize(({ cols, rows }) => {
			if (instance.id !== undefined) void instance.backend?.resize(instance.id, cols, rows).catch(() => {});
		});
		term.onTitleChange((title) => this.patchTab(key, { title }));
		return instance;
	}

	/** `false` hands the key to the browser / app shortcuts instead of the shell. */
	private handleKey(key: string, instance: Instance, event: KeyboardEvent): boolean {
		if (event.type !== "keydown") return true;
		const lower = event.key.toLowerCase();
		const mod = isMac ? event.metaKey : event.ctrlKey;
		// App shortcuts: Ctrl+` toggles the terminal (on macOS too, like editors), Ctrl/⌘+Shift+E / G the file and
		// source control views.
		if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === "`") return false;
		if (mod && event.shiftKey && !event.altKey && (lower === "e" || lower === "g")) return false;
		if (isMac) {
			if (event.metaKey && !event.ctrlKey && !event.altKey && lower === "k") {
				event.preventDefault();
				instance.term.clear();
				return false;
			}
			// Other ⌘ shortcuts (copy, paste, select all) belong to the webview.
			return !event.metaKey;
		}
		// Windows conventions (Windows Terminal, VS Code): Ctrl+C copies a selection and otherwise
		// interrupts; Ctrl+V pastes.
		if (isWindows && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
			if (lower === "c" && instance.term.hasSelection()) {
				event.preventDefault();
				this.copy(instance);
				// So that the next Ctrl+C interrupts again, as in Windows Terminal.
				instance.term.clearSelection();
				return false;
			}
			if (lower === "v") {
				event.preventDefault();
				this.pasteInto(key, instance);
				return false;
			}
		}
		if (event.ctrlKey && event.shiftKey && !event.altKey) {
			if (lower === "c") {
				event.preventDefault();
				this.copy(instance);
				return false;
			}
			if (lower === "v") {
				event.preventDefault();
				this.pasteInto(key, instance);
				return false;
			}
		}
		return true;
	}

	private input(key: string, instance: Instance, data: string, binary: boolean): void {
		const tab = this.state.tabs.find((t) => t.key === key);
		if (tab?.status === "exited" || tab?.status === "failed") {
			if (data === "\r") this.close(key);
			return;
		}
		if (instance.id === undefined) {
			instance.pending.push({ data, binary });
			return;
		}
		void instance.backend?.write(instance.id, data, binary).catch(() => {});
	}

	private async start(key: string, instance: Instance): Promise<void> {
		const tab = this.state.tabs.find((t) => t.key === key);
		const backend = instance.backend;
		if (!tab || !backend) {
			instance.term.write(
				tab?.workspaceId
					? "\x1b[33m这个工作区所在的电脑不支持终端（它的 Pier 可能需要升级，Windows 上需要运行桌面版，或者暂时无法连接）。\x1b[0m\r\n"
					: "\x1b[33m仅桌面应用支持终端。\x1b[0m\r\n",
			);
			instance.term.write("\x1b[2m按回车键关闭\x1b[0m");
			this.patchTab(key, { status: "failed" });
			return;
		}
		try {
			if (backend === this.backend) {
				this.cleanup ??= backend.killAll().catch(() => {});
				await this.cleanup;
			}
			const spawned = await backend.spawn(
				{ ...(tab.cwd ? { cwd: tab.cwd } : {}), cols: instance.term.cols, rows: instance.term.rows },
				{
					output: (data) => instance.term.write(data),
					exit: (code, error) => this.exited(key, instance, code, error),
				},
			);
			if (this.instances.get(key) !== instance) {
				// Closed while starting.
				void backend.kill(spawned.id).catch(() => {});
				return;
			}
			instance.id = spawned.id;
			this.patchTab(key, { status: "running", shell: spawned.shell, cwd: spawned.cwd });
			// The panel may have been resized while the shell was starting.
			void backend.resize(spawned.id, instance.term.cols, instance.term.rows).catch(() => {});
			for (const { data, binary } of instance.pending.splice(0)) {
				void backend.write(spawned.id, data, binary).catch(() => {});
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			instance.term.write(`\x1b[31m无法启动终端：${message}\x1b[0m\r\n`);
			instance.term.write("\x1b[2m按回车键关闭\x1b[0m");
			this.patchTab(key, { status: "failed" });
		}
	}

	/** `exit` (code 0) closes the tab like other terminals; failures and lost terminals stay visible. */
	private exited(key: string, instance: Instance, code: number | null, error?: string): void {
		if (this.instances.get(key) !== instance) return;
		instance.id = undefined;
		if (code === 0 && !error) {
			this.close(key);
			return;
		}
		const detail = error ?? (code === null ? "进程已结束" : `进程已退出，代码 ${code}`);
		instance.term.write(`\r\n\x1b[2m[${detail}] 按回车键关闭\x1b[0m`);
		this.patchTab(key, { status: "exited", exitCode: code });
	}
}

export const terminals = new TerminalManager(bridge.terminal, bridge.openExternal, bridge.readClipboardText);

export function useTerminals<T>(selector: (state: TerminalState) => T): T {
	return useSyncExternalStore(terminals.subscribe, () => selector(terminals.getState()));
}

/** The terminals of a workspace (undefined: those opened for none), in tab order. */
export function workspaceTerminals(state: TerminalState, workspaceId: string | undefined): TerminalTab[] {
	return state.tabs.filter((tab) => tab.workspaceId === workspaceId);
}

/** The terminal a view of `tabs` shows: the one of them shown last, else the last one. */
export function activeTerminal(state: TerminalState, tabs: readonly TerminalTab[]): string | undefined {
	const keys = new Set(tabs.map((tab) => tab.key));
	return state.recent.findLast((key) => keys.has(key)) ?? tabs.at(-1)?.key;
}

/** Short tab label: `zsh · workspace`, with the computer for another one: `zsh · workspace（Ubuntu）`. */
export function terminalLabel(tab: TerminalTab): string {
	const shell = tab.shell ?? "终端";
	const where = tab.workspaceName ?? tab.hostName;
	const host = tab.hostName && tab.workspaceName ? `（${tab.hostName}）` : "";
	return where ? `${shell} · ${where}${host}` : shell;
}
