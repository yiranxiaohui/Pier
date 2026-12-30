import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LogsSettings } from "../src/components/HostPanels.tsx";
import { PairedRemoteSettings } from "../src/components/RemoteOverview.tsx";
import { LocalRemoteSettings } from "../src/components/RemotePanel.tsx";
import { SettingsPage } from "../src/components/Settings.tsx";
import { UpdateSettings } from "../src/components/UpdatePanel.tsx";
import type { AppState, ComputerInfo, SettingsTarget } from "../src/lib/store.tsx";

const { state, target, computers, store, polling } = vi.hoisted(() => ({
	state: {} as AppState,
	target: {} as SettingsTarget,
	computers: [] as ComputerInfo[],
	store: {
		nodeName: () => "Local machine",
		settingsBlocker: vi.fn(),
		remoteOverview: vi.fn(),
		hostLogs: vi.fn(),
		bridgeKind: "tauri",
	},
	polling: { value: undefined as unknown, error: undefined as string | undefined },
}));

vi.mock("../src/lib/store.tsx", () => ({
	LOCAL_NODE: "local",
	useStore: () => store,
	useAppState: (selector: (s: AppState) => unknown) => selector(state),
	useSettingsTarget: () => target,
	useComputers: () => computers,
	useHasPeers: () => true,
}));
vi.mock("../src/lib/use-host-polling.ts", () => ({ useHostPolling: () => polling }));
vi.mock("../src/lib/theme.ts", () => ({ useThemePreference: () => "system", setThemePreference: vi.fn() }));

beforeEach(() => {
	vi.clearAllMocks();
	store.settingsBlocker.mockReturnValue(undefined);
	Object.assign(target, { node: "peer", name: "Remote machine", local: false, online: true, revoked: false });
	Object.assign(state, {
		settingsNode: "peer",
		settingsSync: 0,
		host: { state: "ready" },
		localConnection: "open",
		devices: [],
		nodes: {},
		peerPairings: {},
		pairingRequests: [],
		update: {},
		peerUpdates: {},
		providers: undefined,
	});
	computers.length = 0;
	for (const id of ["local", "peer"])
		computers.push({
			id,
			name: id === "local" ? "Local machine" : "Remote machine",
			local: id === "local",
			online: true,
			canManage: true,
			state: { workspaces: [{ id, name: `${id}-workspace-marker`, path: `/${id}`, policy: "ask" }] },
		} as ComputerInfo);
	polling.value = undefined;
	polling.error = undefined;
});

describe("selected host settings UI", () => {
	it("shows the selected peer's saved update route and explains older or offline hosts", () => {
		state.peers = [];
		const status = { state: "idle" as const, currentVersion: "0.3.2", autoCheck: false, downloaded: 0 };
		state.peerUpdates.peer = { status: { ...status, mirrorPrefix: "https://remote.example/" } };
		const render = () => renderToStaticMarkup(createElement(UpdateSettings));
		expect(render()).toContain("https://remote.example/");
		state.peerUpdates.peer = { status };
		expect(render()).toContain("升级这台远程电脑");
		expect(render()).not.toContain('aria-label="更新线路"');
		target.online = false;
		expect(render()).not.toContain("https://remote.example/");
	});

	it("shows remote access, devices and peers without local controls or local badges", () => {
		polling.value = {
			remote: {
				enabled: true,
				port: 7444,
				running: true,
				addresses: ["10.0.0.42:7444"],
				hostFingerprint: "remote-fingerprint",
				mdns: true,
				pairingActive: true,
				relay: { enabled: true, state: "online", url: "wss://relay.test", hasToken: true },
			},
			devices: [{ id: "phone", name: "Remote phone", connected: true, fingerprint: "phone-key", platform: "android" }],
			peers: [
				{
					id: "other",
					name: "Remote peer",
					addresses: ["10.0.0.43:7444"],
					connected: true,
					pairedAt: "2026-01-01T00:00:00Z",
				},
			],
		};
		const html = renderToStaticMarkup(createElement(PairedRemoteSettings, { node: target.node, name: target.name }));
		for (const text of [
			"10.0.0.42:7444",
			"remote-fingerprint",
			"wss://relay.test",
			"Remote phone",
			"Remote peer",
			"已保存（不显示令牌）",
		])
			expect(html).toContain(text);
		expect(html).not.toMatch(/本机设置|这一页只针对本机|重命名|显示配对二维码|生成配对码<|清除令牌|保存并重新连接/);
		expect(html).toContain("只能在那台电脑上操作");
		// Older hosts only pair on their own screen.
		expect(html).toContain("Remote machine 上的 Pier 版本较旧");
	});

	it("generates a pairing code on a paired host that supports it and shows it here", () => {
		const remote = {
			enabled: true,
			port: 7444,
			running: true,
			addresses: ["10.0.0.42:7444"],
			hostFingerprint: "remote-fingerprint",
			mdns: false,
			pairingActive: true,
			pairingExpiresAt: new Date(Date.now() + 60_000).toISOString(),
		};
		polling.value = { remote, devices: [], peers: [] };
		state.nodes = { peer: { hostInfo: { protocolVersion: "1.84" } } } as unknown as AppState["nodes"];
		const render = () =>
			renderToStaticMarkup(createElement(PairedRemoteSettings, { node: target.node, name: target.name }));
		let html = render();
		expect(html).toContain("生成配对码</button>");
		expect(html).toContain("可以在这里为它配对新设备");
		// The code that is valid there now, and that a new one replaces it.
		expect(html).toContain("Remote machine 上已有一个有效的配对码");
		expect(html).not.toContain('配对二维码"');

		state.peerPairings = {
			peer: {
				uri: "pier://pair?v=2&d=remote-marker",
				expiresAt: remote.pairingExpiresAt,
				addresses: ["10.0.0.42:7444"],
				relays: ["wss://relay.test"],
			},
		};
		html = render();
		expect(html).toContain('aria-label="配对二维码"');
		expect(html).toContain("复制配对链接");
		expect(html).toContain("在这里确认允许该设备连接 Remote machine");
		expect(html).toContain("10.0.0.42:7444、中继 wss://relay.test");
	});

	it("shows the remote log tail and never offers the local restart button", () => {
		polling.value = ["remote log marker"];
		const html = renderToStaticMarkup(createElement(LogsSettings));
		expect(html).toContain("Remote machine · Pier Host 日志");
		expect(html).toContain("remote log marker");
		expect(html).not.toMatch(/<button[^>]*>重启 Host/);
	});

	it("filters workspaces to the selected host", () => {
		const html = renderToStaticMarkup(createElement(SettingsPage, { section: "workspaces" }));
		expect(html).toContain("peer-workspace-marker");
		expect(html).not.toContain("local-workspace-marker");
		expect(html).not.toContain("所有电脑");
	});

	it.each(["logs"] as const)("explains old and disconnected hosts on %s without rendering local content", (section) => {
		store.settingsBlocker.mockReturnValue("请先更新远程主机：需要协议 1.55");
		let html = renderToStaticMarkup(createElement(SettingsPage, { section }));
		expect(html).toContain("需要协议 1.55");
		target.online = false;
		html = renderToStaticMarkup(createElement(SettingsPage, { section }));
		expect(html).toContain("Remote machine 未连接");
		expect(html).not.toContain("本机设置");
	});

	it("keeps local access controls and restart available after selecting this computer", () => {
		target.local = true;
		target.node = "local";
		state.settingsNode = "local";
		state.remote = {
			enabled: true,
			running: true,
			port: 7433,
			addresses: ["local-only-address:7433"],
			hostFingerprint: "local-key",
			mdns: false,
			pairingActive: false,
		};
		state.peers = [];
		const html = renderToStaticMarkup(createElement(LocalRemoteSettings));
		expect(html).toContain("local-only-address:7433");
		expect(html).toContain("显示配对二维码");
		expect(renderToStaticMarkup(createElement(LogsSettings))).toContain(">重启 Host</button>");
		// A paired computer generated the code that is valid here now (1.84).
		state.remote = {
			...state.remote,
			pairingActive: true,
			pairingExpiresAt: new Date(Date.now() + 60_000).toISOString(),
			pairingInitiator: { deviceId: "d1", name: "Other desk" },
		};
		const shared = renderToStaticMarkup(createElement(LocalRemoteSettings));
		expect(shared).toContain("Other desk 正在为这台电脑配对新设备");
		expect(shared).toContain("取消配对码</button>");
	});

	it("shows load failures rather than spinning forever", () => {
		polling.error = "connection lost";
		expect(
			renderToStaticMarkup(createElement(PairedRemoteSettings, { node: target.node, name: target.name })),
		).toContain("读取连接设置失败：connection lost");
		expect(renderToStaticMarkup(createElement(LogsSettings))).toContain("读取日志失败：connection lost");
	});
});

describe("settings navigation", () => {
	it.each(["codexAccounts", "claudeAccounts", "account"] as const)(
		"opens %s in the standalone account manager and keeps the selected offline host",
		(section) => {
			target.online = false;
			const html = renderToStaticMarkup(createElement(SettingsPage, { section }));
			expect(html).toContain('class="settings-title">账号管理</h1>');
			expect(html).not.toContain("settings-nav-label");
			expect(html).toContain("切换到本机");
			expect(html).toContain("Remote machine 未连接");
			expect(html).toContain(`aria-labelledby="account-service-${section}"`);
			expect(html.match(/role="tab"/g)).toHaveLength(3);
			expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
			for (const label of ["Codex", "Claude Code", "云链API"]) expect(html).toContain(`>${label}<`);
			expect(html).not.toContain("个人中心");
		},
	);

	// Offline, so the pages themselves (which talk to the host) are not rendered.
	const render = (section: "pi" | "models" | "extensions" | "claude") => {
		target.online = false;
		return renderToStaticMarkup(createElement(SettingsPage, { section }));
	};

	it("keeps account management out of the settings sidebar", () => {
		const html = render("pi");
		expect(html).toContain('settings-nav-group-title">通用<');
		expect(html).not.toContain('settings-nav-group-title">账号<');
		expect(html).not.toContain('settings-nav-label">账号管理<');
		expect(html).not.toContain('settings-nav-label">个人中心<');
	});

	it("keeps pi's models and providers under Agent 配置 → pi instead of a navigation entry of their own", () => {
		const html = render("models");
		expect(html).not.toContain('settings-nav-label">模型与服务商<');
		expect(html).toMatch(/settings-nav-item selected"[^>]*>.*?settings-nav-label">Agent 配置</);
		expect(html).toMatch(/aria-selected="true" id="settings-tab-pi"/);
		expect(html).toMatch(/aria-selected="true" id="settings-subtab-models"/);
		expect(html).toContain('aria-labelledby="settings-tab-pi settings-subtab-models"');
		// pi's secondary tabs: its settings, then its models, then its extensions.
		expect(html.match(/id="settings-subtab-(\w+)"/g)).toEqual([
			'id="settings-subtab-pi"',
			'id="settings-subtab-models"',
			'id="settings-subtab-extensions"',
		]);
	});

	it("marks Agent 配置, its pi tab and the models tab while pi has no usable model", () => {
		state.providers = { availableCount: 0 } as AppState["providers"];
		let html = render("models");
		expect(html.match(/nav-dot warn/g)).toHaveLength(3);
		expect(html).toMatch(/settings-nav-label">Agent 配置<\/span><span class="nav-dot warn"/);
		expect(html).toMatch(/id="settings-tab-pi"[^>]*>.*?pi<span class="nav-dot warn"/);
		expect(html).toMatch(/id="settings-subtab-models"[^>]*>.*?模型与服务商<span class="nav-dot warn"/);
		state.providers = { availableCount: 2 } as AppState["providers"];
		html = render("models");
		expect(html).not.toContain("nav-dot warn");
	});

	it("keeps pi's extensions under Agent 配置 → pi instead of a navigation entry of their own", () => {
		const html = render("extensions");
		expect(html).not.toContain('settings-nav-label">扩展<');
		expect(html).toMatch(/settings-nav-item selected"[^>]*>.*?settings-nav-label">Agent 配置</);
		expect(html).toContain("<strong>Agent 配置</strong>");
		expect(html).toMatch(/aria-selected="true" id="settings-tab-pi"/);
		expect(html).toMatch(/aria-selected="true" id="settings-subtab-extensions"/);
		expect(html).toMatch(/aria-selected="false" id="settings-subtab-pi"/);
		expect(html).toContain('aria-labelledby="settings-tab-pi settings-subtab-extensions"');
	});

	it("opens pi's settings as its first secondary tab and shows none for other agents", () => {
		let html = render("pi");
		expect(html).toMatch(/aria-selected="true" id="settings-tab-pi"/);
		expect(html).toMatch(/aria-selected="true" id="settings-subtab-pi"/);
		expect(html).toContain('aria-labelledby="settings-tab-pi settings-subtab-pi"');
		html = render("claude");
		expect(html).toMatch(/aria-selected="true" id="settings-tab-claude"/);
		expect(html).not.toContain("settings-subtab");
		expect(html).toContain('aria-labelledby="settings-tab-claude"');
	});
});
