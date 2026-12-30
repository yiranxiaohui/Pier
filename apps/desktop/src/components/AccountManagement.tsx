import type { AgentInstallationResult, NativeAgentRuntime } from "@pier/protocol";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { agentLoginCommand } from "../lib/agent-login.ts";
import { type AccountSection, hostSpeaksMinor } from "../lib/settings-target.ts";
import { useAppState, useSettingsTarget, useStore } from "../lib/store.tsx";
import { YUNLIAN_NAME } from "../lib/yunlian.ts";
import { AccountSettings } from "./AccountPanel.tsx";
import { AccountSwitchSettings } from "./AccountSwitchSettings.tsx";
import { AgentAccountSettings } from "./AgentAccountSettings.tsx";
import { IconClaudeCode, IconCodex } from "./AgentIcons.tsx";
import { IconCheck, IconLoader, IconRefresh, IconWallet } from "./Icons.tsx";
import { CopyButton } from "./Markdown.tsx";
import { NativeAccountList } from "./NativeAccountList.tsx";
import { SettingRow, SettingsCard } from "./SettingsUi.tsx";

/** Also feeds settings search. The original "account" destination always opens the API service. */
export const ACCOUNT_SERVICES: Array<{
	id: AccountSection;
	label: string;
	icon: typeof IconCodex;
	keywords: string;
	online: boolean;
}> = [
	{
		online: true,
		id: "codexAccounts",
		label: "Codex",
		icon: IconCodex,
		keywords:
			"Codex ChatGPT OpenAI 官方账号 登录 默认账号 代理 proxy Xray 订阅 额度 剩余 重置 节点 SOCKS5 自动切换 备用 API",
	},
	{
		online: true,
		id: "claudeAccounts",
		label: "Claude Code",
		icon: IconClaudeCode,
		keywords:
			"Claude Code Anthropic 官方账号 登录 默认账号 代理 proxy Xray 订阅 额度 剩余 重置 节点 SOCKS5 自动切换 备用 API",
	},
	{
		online: true,
		id: "account",
		label: YUNLIAN_NAME,
		icon: IconWallet,
		keywords: "个人中心 云链 云链api API Key 注册 登录 余额 充值 分组 令牌 中转 yunlian",
	},
];

function useOfficialAccounts(runtime: NativeAgentRuntime) {
	const store = useStore();
	const target = useSettingsTarget();
	const version = useAppState((s) => s.agentConfigVersion);
	const [data, setData] = useState<AgentInstallationResult>();
	const [error, setError] = useState<string>();
	const [refresh, setRefresh] = useState(0);
	const supported = hostSpeaksMinor(target.hostInfo, 32);
	// biome-ignore lint/correctness/useExhaustiveDependencies: resync after runtime.changed or a manual retry.
	useEffect(() => {
		if (!target.online || !supported) return;
		let live = true;
		setError(undefined);
		void store.getAgentInstallation(runtime).then(
			(result) => {
				if (live) setData(result);
			},
			(e) => {
				if (live) setError(e instanceof Error ? e.message : String(e));
			},
		);
		return () => {
			live = false;
		};
	}, [store, runtime, target.online, supported, version, refresh]);
	return { runtime, data, setData, error, supported, retry: () => setRefresh((n) => n + 1) };
}

function summary({ data, error, supported }: ReturnType<typeof useOfficialAccounts>) {
	if (!supported) return "需更新 Pier";
	if (error) return "读取失败";
	if (!data) return "正在读取…";
	if (!data.agent.executable) return "尚未安装";
	if (!data.accounts) return "主机配置";
	const count = data.accounts.filter((a) => a.id !== "host").length;
	return count ? `${count} 个独立账号` : "使用主机配置";
}

function OfficialAccounts({ source }: { source: ReturnType<typeof useOfficialAccounts> }) {
	const store = useStore();
	const target = useSettingsTarget();
	const { runtime, data, setData, error, retry, supported } = source;
	const name = runtime === "codex" ? "Codex" : "Claude Code";
	const openConfig = () => store.openSettings(runtime === "codex" ? "codex" : "claude");
	if (!supported)
		return (
			<SettingsCard>
				<div className="settings-empty">请更新 Pier 后管理 {name} 账号。</div>
			</SettingsCard>
		);
	if (error)
		return (
			<SettingsCard>
				<SettingRow title={`无法读取 ${name} 账号`} description={error}>
					<button type="button" onClick={retry}>
						<IconRefresh size={14} />
						重试
					</button>
				</SettingRow>
			</SettingsCard>
		);
	if (!data)
		return (
			<p className="muted account-loading" role="status">
				<IconLoader className="spin" size={15} /> 正在读取 {name} 账号…
			</p>
		);
	const executable = data.agent.executable;
	const canSetProxy = hostSpeaksMinor(target.hostInfo, 94);
	return (
		<>
			<SettingsCard className="native-agent-card account-service-panel">
				{!executable ? (
					<div className="account-install">
						<span>
							请先在{target.local ? "本机" : target.name}安装 {name}，然后登录官方账号。
						</span>
						<button type="button" onClick={openConfig}>
							去安装
						</button>
					</div>
				) : null}
				{data.accounts ? (
					<NativeAccountList
						runtime={runtime}
						accounts={data.accounts}
						executable={executable}
						onSaved={(accounts) => setData((prev) => prev && { ...prev, accounts })}
					/>
				) : canSetProxy ? (
					<AgentAccountSettings
						runtime={runtime}
						executable={executable}
						proxy={data.accountProxy}
						onSaved={(accountProxy) => setData((prev) => prev && { ...prev, accountProxy })}
					/>
				) : executable ? (
					<div className="account-install">
						<span>
							在所选电脑的终端执行登录命令。{runtime === "claude-code" ? "进入 Claude Code 后输入 /login。" : null}更新
							Pier 后可管理多个账号和代理。
						</span>
						<CopyButton
							text={agentLoginCommand(runtime, executable, target.hostInfo?.platform === "win32")}
							label="复制登录命令"
						/>
					</div>
				) : null}
			</SettingsCard>
			{data.accounts && target.hostInfo && hostSpeaksMinor(target.hostInfo, 97) ? (
				<AccountSwitchSettings
					hostId={target.hostInfo.hostId}
					supportsQuota={hostSpeaksMinor(target.hostInfo, 102)}
					runtime={runtime}
					accounts={data.accounts}
					api={data.agent.accountApi}
				/>
			) : null}
		</>
	);
}

export function AccountManagement({
	section,
	hostControls,
	banner,
	targetBanner,
	unavailable,
	footer,
}: {
	section: AccountSection;
	hostControls: ReactNode;
	banner: ReactNode;
	targetBanner: ReactNode;
	unavailable?: ReactNode;
	footer?: ReactNode;
}) {
	const store = useStore();
	const target = useSettingsTarget();
	const codex = useOfficialAccounts("codex");
	const claude = useOfficialAccounts("claude-code");
	const scroll = useRef<HTMLElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: changing providers returns to the account selector.
	useEffect(() => {
		scroll.current?.scrollTo(0, 0);
	}, [section]);
	const details: Record<AccountSection, string> = {
		codexAccounts: summary(codex),
		claudeAccounts: summary(claude),
		account: "余额、分组与令牌",
	};
	return (
		<div className="account-management settings-screen">
			<main className="account-scroll" ref={scroll}>
				{banner}
				<div className="settings-content">
					<header className="account-heading">
						<div>
							<h1 className="settings-title">账号管理</h1>
							<p className="settings-subtitle">查看订阅额度、设置账号代理，或通过云链API 接入模型。</p>
						</div>
						{hostControls}
					</header>
					{targetBanner}
					<div className="account-services" role="tablist" aria-label="账号服务">
						{ACCOUNT_SERVICES.map(({ id, label, icon: Icon }, index) => {
							const active = section === id;
							return (
								<button
									key={id}
									type="button"
									className="account-service"
									role="tab"
									aria-selected={active}
									aria-controls="account-service-body"
									id={`account-service-${id}`}
									tabIndex={active ? 0 : -1}
									onClick={() => {
										if (!active) store.openSettings(id);
									}}
									onKeyDown={(event) => {
										const n = ACCOUNT_SERVICES.length;
										const positions: Record<string, number> = {
											ArrowLeft: (index + n - 1) % n,
											ArrowRight: (index + 1) % n,
											Home: 0,
											End: n - 1,
										};
										const next = ACCOUNT_SERVICES[positions[event.key] ?? -1];
										if (!next) return;
										event.preventDefault();
										store.openSettings(next.id);
										document.getElementById(`account-service-${next.id}`)?.focus();
									}}
								>
									<span className="service-mark">
										<Icon size={25} />
									</span>
									<span className="service-copy">
										<strong>{label}</strong>
										<span>{target.online ? details[id] : "未连接"}</span>
									</span>
									{active ? (
										<span className="service-check">
											<IconCheck size={12} />
										</span>
									) : null}
								</button>
							);
						})}
					</div>
					<div
						className="settings-page-body"
						id="account-service-body"
						role="tabpanel"
						aria-labelledby={`account-service-${section}`}
					>
						{unavailable ??
							(section === "account" ? (
								<AccountSettings />
							) : (
								<OfficialAccounts key={section} source={section === "codexAccounts" ? codex : claude} />
							))}
					</div>
				</div>
			</main>
			{footer}
		</div>
	);
}
