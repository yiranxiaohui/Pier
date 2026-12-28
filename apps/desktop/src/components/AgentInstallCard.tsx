import {
	AGENT_INSTALL_SOURCES,
	type AgentInstallationResult,
	type AgentInstallationStatus,
	type AgentInstallRuntime,
	type NodeRequirement,
} from "@pier/protocol";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AGENT_CONFIG_META } from "../lib/agent-config.ts";
import {
	addDownloadSample,
	type DownloadSample,
	downloadPercent,
	downloadProgressText,
	downloadRate,
} from "../lib/agent-install-progress.ts";
import { agentInstallSourceInfo, readAgentInstallSource, saveAgentInstallSource } from "../lib/agent-install-source.ts";
import { hostSpeaksMinor } from "../lib/settings-target.ts";
import { useAppState, useSettingsTarget, useStore } from "../lib/store.tsx";
import { AgentAccountSettings } from "./AgentAccountSettings.tsx";
import { AgentIcon } from "./AgentIcons.tsx";
import { IconAlert, IconChevronDown, IconDownload, IconExternal, IconLoader, IconRefresh } from "./Icons.tsx";
import { CopyButton } from "./Markdown.tsx";
import { NativeAccountList } from "./NativeAccountList.tsx";
import { Select } from "./Select.tsx";
import { SettingRow, SettingsCard, SettingsGroup, Switch } from "./SettingsUi.tsx";

const LABELS: Record<AgentInstallationStatus["state"], string> = {
	idle: "",
	checking: "正在获取最新版本…",
	downloading: "正在下载…",
	verifying: "正在校验下载文件…",
	installing: "正在安装并验证版本…",
	ready: "安装完成",
	error: "安装失败",
};

/** pi runs the official installer or `pi update`, without download progress. */
const PI_LABELS: Partial<Record<AgentInstallationStatus["state"], string>> = {
	checking: "正在检查 pi…",
	installing: "正在安装或更新 pi…",
};

/** pi's installer needs Node.js and npm on the Host's PATH (Host 1.66 checks before running it). */
const NODE_REQUIREMENT_TITLES: Record<NodeRequirement["problem"], string> = {
	missing: "需要先安装 Node.js",
	outdated: "需要更新 Node.js",
	"npm-missing": "需要先安装 npm",
};
const NODE_DOWNLOAD_URL = "https://nodejs.org/zh-cn/download";

export function AgentInstallCard({ runtime }: { runtime: AgentInstallRuntime }) {
	const store = useStore();
	const pi = runtime === "pi";
	const opencode = runtime === "opencode";
	const target = useSettingsTarget();
	const version = useAppState((s) => s.agentConfigVersion);
	const [data, setData] = useState<AgentInstallationResult>();
	const [error, setError] = useState<string>();
	const [loadError, setLoadError] = useState<string>();
	const [starting, setStarting] = useState(false);
	const [savingAutoUpdate, setSavingAutoUpdate] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const installPanelId = useId();
	const [installOpen, setInstallOpen] = useState<boolean>();
	// Recent byte counts of a running download, so the card can show its speed.
	const samples = useRef<DownloadSample[]>([]);
	const [rate, setRate] = useState<number>();
	// Hosts before 1.61 have pi built in and update it with Pier; OpenCode needs 1.65.
	const since = pi ? 61 : opencode ? 65 : 32;
	const supported = hostSpeaksMinor(target.hostInfo, since);
	// Background updates: Claude Code and Codex since 1.56, pi and OpenCode since 1.73.
	const supportsAutoUpdate = hostSpeaksMinor(target.hostInfo, pi || opencode ? 73 : 56);
	// Hosts before 1.50 only download from the official route.
	const routes = hostSpeaksMinor(target.hostInfo, Math.max(since, 50));
	const [source, setSource] = useState(() => readAgentInstallSource(target.node, runtime));
	const identity = `${target.node}:${runtime}`;
	const identityRef = useRef(identity);
	identityRef.current = identity;
	const status = data?.installation;
	const busy = starting || (status !== undefined && !["idle", "ready", "error"].includes(status.state));
	// Choosing another route restarts a download that is still slow, but never a running installation.
	const switchable =
		!pi &&
		routes &&
		!starting &&
		status?.source !== undefined &&
		status.source !== source &&
		(status.state === "checking" || status.state === "downloading");
	const name = pi ? "pi" : AGENT_CONFIG_META[runtime].name;

	// biome-ignore lint/correctness/useExhaustiveDependencies: switching computers or agents clears their previous status.
	useEffect(() => {
		setData(undefined);
		setInstallOpen(undefined);
		setError(undefined);
		setLoadError(undefined);
		setStarting(false);
		setSavingAutoUpdate(false);
		setSource(readAgentInstallSource(target.node, runtime));
		samples.current = [];
		setRate(undefined);
	}, [identity]);

	// Polling resumes a running job when a user reopens this page or reconnects to its Host.
	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh on a completed install and explicit refresh.
	useEffect(() => {
		if (!supported || !target.online) return;
		let live = true;
		let refreshInfo = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const load = async () => {
			try {
				const request = store.getAgentInstallation(runtime, refreshInfo);
				refreshInfo = false;
				const result = await request;
				if (!live) return;
				const { installation } = result;
				samples.current =
					installation.state === "downloading"
						? addDownloadSample(samples.current, { at: Date.now(), bytes: installation.downloadedBytes ?? 0 })
						: [];
				setRate(downloadRate(samples.current));
				setData(result);
				setLoadError(undefined);
				if (!["idle", "ready", "error"].includes(installation.state)) {
					// Downloads refresh more often, so their progress moves smoothly.
					timer = setTimeout(() => void load(), installation.state === "downloading" ? 1000 : 1500);
				} else if (result.autoUpdate) {
					timer = setTimeout(() => void load(), 30_000);
				}
			} catch (e) {
				if (live) {
					setLoadError(e instanceof Error ? e.message : String(e));
					timer = setTimeout(() => void load(), 5000);
				}
			}
		};
		void load();
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [store, runtime, identity, supported, target.online, version, refresh]);

	const install = useCallback(async () => {
		setStarting(true);
		setError(undefined);
		try {
			const result = await store.installAgent(runtime, routes ? source : undefined);
			if (identityRef.current === identity) setData(result);
		} catch (e) {
			if (identityRef.current === identity) setError(e instanceof Error ? e.message : String(e));
		} finally {
			if (identityRef.current === identity) {
				setStarting(false);
				setRefresh((n) => n + 1);
			}
		}
	}, [store, runtime, identity, routes, source]);

	async function setAutoUpdate(enabled: boolean) {
		setSavingAutoUpdate(true);
		setError(undefined);
		try {
			await store.setAgentAutoUpdate(runtime, enabled);
			if (identityRef.current === identity) setData((prev) => prev && { ...prev, autoUpdate: enabled });
		} catch (e) {
			if (identityRef.current === identity) setError(e instanceof Error ? e.message : String(e));
		} finally {
			if (identityRef.current === identity) {
				setSavingAutoUpdate(false);
				setRefresh((n) => n + 1);
			}
		}
	}

	const percent = downloadPercent(status);
	const downloading = status?.state === "downloading";
	const working = status !== undefined && !["idle", "ready", "error"].includes(status.state);
	const versionText = status?.version
		? `${pi ? "版本" : "目标版本"} v${status.version}${status.source && routes ? ` · 线路：${agentInstallSourceInfo(runtime, status.source).name}` : ""}`
		: undefined;
	const stateLabel = status ? ((pi ? PI_LABELS[status.state] : undefined) ?? LABELS[status.state]) : "";
	const nodeRequirement = pi && status?.state === "error" ? status.nodeRequirement : undefined;
	const executable = data?.agent.executable;
	// Both POSIX shells and PowerShell accept single-quoted paths, with different quote escaping.
	const windows = target.hostInfo?.platform === "win32";
	const quoted = executable ? `'${executable.replaceAll("'", windows ? "''" : "'\\''")}'` : "";
	const login =
		executable && !pi
			? `${windows ? "& " : ""}${quoted}${runtime === "codex" ? " login" : opencode ? " auth login" : ""}`
			: opencode
				? "opencode auth login"
				: undefined;
	const installedVersion = pi ? data?.installedVersion : undefined;
	const canRestart = target.local && store.bridgeKind === "tauri";

	const accountSettings = (runtime === "codex" || runtime === "claude-code") && hostSpeaksMinor(target.hostInfo, 94);
	const available = data?.agent.available;
	const installError = !!(error || loadError || status?.state === "error");
	const expanded = installOpen ?? (available === false || working || installError);
	const computer = target.local ? "本机" : ` ${target.name} `;

	function installDescription() {
		if (pi) {
			return supported
				? `Pier 使用${computer}上你自己安装的 pi，与终端里的 pi 是同一份，版本由你管理。没有 pi 时运行 pi 的官方安装程序，已安装时运行 pi update；需要 Node.js 22.19 或更新版本及 npm。更新后重启 Pier Host 生效。`
				: "这台电脑上的 Pier 内置了 pi，随 Pier 一起更新。更新 Pier 后可以改用自己安装的 pi。";
		}
		if (!supported) return "请先更新这台电脑上的 Pier，以支持应用内安装和更新。";
		if (opencode) {
			return `在${computer}安装 OpenCode 官方最新原生版本（OpenCode 1），无需 Node.js。放在 ~/.opencode/bin，与 OpenCode 官方安装脚本相同，Pier 与外部终端共用，也可以在终端用 opencode upgrade 更新；安装后请重新打开终端。`;
		}
		return available
			? "Pier 与终端共用同一份程序。更新后请重新打开终端。"
			: `在${computer}安装官方原生版本，无需 Node.js。安装后请重新打开终端。`;
	}

	const installTitle = data?.agent.available
		? `${name}${data.agent.version ? ` v${data.agent.version}` : " · 已安装"}`
		: data
			? `${name}${data.agent.version ? ` v${data.agent.version} · 不可用` : " · 未安装"}`
			: name;
	const installRows = (
		<>
			<SettingRow
				title={accountSettings ? (available ? "版本更新" : "安装程序") : installTitle}
				description={installDescription()}
			>
				<button
					type="button"
					disabled={!supported || !target.online || !data || (busy && !switchable)}
					onClick={() => void install()}
				>
					{busy && !switchable ? <IconLoader size={14} className="spin" /> : <IconDownload size={14} />}
					{switchable
						? "切换线路重新下载"
						: busy
							? downloading
								? `正在下载${percent === undefined ? "…" : ` ${percent}%`}`
								: "正在安装…"
							: data?.agent.available
								? "更新到最新版本"
								: "安装"}
				</button>
				<button
					type="button"
					className="ghost icon"
					title="重新检测版本"
					disabled={!supported || !target.online || starting}
					onClick={() => setRefresh((n) => n + 1)}
				>
					<IconRefresh size={14} />
				</button>
			</SettingRow>
			{supportsAutoUpdate ? (
				<SettingRow
					title="后台自动更新"
					description={
						pi
							? "Pier 运行时每 6 小时检查一次 pi 的新版本，有新版本时运行 pi update，重启 Pier Host 后生效。下载沿用上次手动安装的线路，默认使用官方线路。"
							: opencode
								? "Pier 运行时每 6 小时检查一次已安装的 OpenCode，有新的 OpenCode 1 正式版时安装到 ~/.opencode/bin。下载沿用上次手动安装的线路，默认使用官方线路。OpenCode 自己的「检查更新」设置不受此开关影响。"
								: `每 6 小时检查一次，沿用上次的下载线路。${runtime === "codex" ? "通过 npm 或 Homebrew 安装的版本需自行更新。" : ""}`
					}
				>
					<Switch
						label={`${name} 后台自动更新`}
						checked={data?.autoUpdate ?? true}
						disabled={!target.online || data?.autoUpdate === undefined || savingAutoUpdate}
						onChange={(enabled) => void setAutoUpdate(enabled)}
					/>
				</SettingRow>
			) : null}
			{pi && data && !data.agent.available && data.agent.reason && (data.agent.version || data.agent.executable) ? (
				// A pi was found but cannot be used (too old, not an npm installation, failed to load).
				<SettingRow title="无法使用这个 pi" description={data.agent.reason} />
			) : null}
			{installedVersion ? (
				<SettingRow
					title={`已安装 pi v${installedVersion}`}
					description={
						canRestart
							? "Host 仍在使用启动时加载的 pi，重启 Pier Host 后生效（运行中的会话会中断）。"
							: `Host 仍在使用启动时加载的 pi，重启${target.local ? "" : `${target.name}上的`} Pier 后生效。`
					}
				>
					{canRestart ? (
						<button type="button" onClick={() => store.restartHost()}>
							<IconRefresh size={14} />
							重启 Host
						</button>
					) : null}
				</SettingRow>
			) : null}
			{routes ? (
				<SettingRow
					title="下载线路"
					description={
						pi
							? "npmmirror 镜像提供 pi 依赖的 npm 包，适合国内网络；pi 的安装程序与版本信息仍从 pi.dev 获取。"
							: opencode
								? "加速线路转发 GitHub 上的官方发行包；npmmirror 镜像提供同一版本的 npm 平台包，适合国内网络。版本与校验值仍从 npm 和 GitHub 官方获取。"
								: runtime === "codex"
									? "加速线路转发 GitHub 上的官方发行包，版本与 SHA-256 校验值仍从 GitHub 官方获取。"
									: "npmmirror 镜像提供与官方相同的原生程序，适合国内网络；版本与 SHA-256 校验值仍从官方获取。"
					}
				>
					<Select
						ariaLabel="下载线路"
						value={source}
						disabled={starting}
						options={AGENT_INSTALL_SOURCES[runtime].map((s) => {
							const info = agentInstallSourceInfo(runtime, s);
							return { value: s, label: `${info.name}（${info.host}）` };
						})}
						onChange={(next) => {
							setSource(next);
							saveAgentInstallSource(target.node, runtime, next);
						}}
					/>
				</SettingRow>
			) : null}
			{status && status.state !== "idle" ? (
				<SettingRow
					title={
						<span role="status">
							{nodeRequirement
								? NODE_REQUIREMENT_TITLES[nodeRequirement.problem]
								: downloading && percent !== undefined
									? `正在下载 ${percent}%`
									: stateLabel}
						</span>
					}
					description={
						status.state === "error" ? (
							<span className="agent-install-error">{status.error}</span>
						) : working ? (
							<>
								<InstallProgress status={status} percent={percent} rate={rate} />
								{status.detail ? <span className="mono">{status.detail}</span> : versionText}
							</>
						) : (
							versionText
						)
					}
				>
					{nodeRequirement ? (
						<>
							{nodeRequirement.command ? <CopyButton text={nodeRequirement.command} label="复制安装命令" /> : null}
							<button type="button" className="ghost" onClick={() => store.openExternal(NODE_DOWNLOAD_URL)}>
								<IconExternal size={14} />
								nodejs.org
							</button>
						</>
					) : null}
				</SettingRow>
			) : null}
			{error || loadError ? (
				<SettingRow
					title={
						<span className="error">
							<IconAlert size={14} /> {error || loadError}
						</span>
					}
				/>
			) : null}
			{!accountSettings && login ? (
				<SettingRow
					title="账号登录"
					description={
						opencode
							? "在这台电脑的终端运行登录命令，选择服务商并保存凭据；也可以在下方「服务商」中填写接口地址与 API Key。"
							: runtime === "codex"
								? "首次使用可在这台电脑的终端运行登录命令；也可以在个人中心配置接口。"
								: "首次使用可运行此命令，在 Claude Code 中执行 /login；也可以在个人中心配置接口。"
					}
				>
					<CopyButton text={login} label="复制登录命令" />
				</SettingRow>
			) : null}
			{executable ? (
				<SettingRow title="当前程序" description={<span className="mono">{executable}</span>}>
					{accountSettings ? <CopyButton text={executable} label="复制程序路径" iconOnly /> : null}
				</SettingRow>
			) : null}
		</>
	);

	if (!accountSettings) {
		return (
			<SettingsGroup title="安装与更新">
				<SettingsCard>{installRows}</SettingsCard>
			</SettingsGroup>
		);
	}

	return (
		<SettingsGroup>
			<SettingsCard className="native-agent-card">
				<header className="native-agent-header">
					<span className={`native-agent-logo ${runtime}`}>
						<AgentIcon runtime={runtime} size={26} />
					</span>
					<div className="native-agent-name">
						<h2>{name}</h2>
						<span className="native-agent-version">
							<span className={`status-dot${available ? " ok" : ""}`} />
							{available
								? "已安装"
								: data
									? data.agent.version
										? "不可用"
										: "未安装"
									: loadError
										? "检测失败"
										: "检测中…"}
							{data?.agent.version ? <span className="mono">v{data.agent.version}</span> : null}
						</span>
					</div>
					<button
						className="ghost native-agent-disclosure"
						type="button"
						aria-expanded={expanded}
						aria-controls={installPanelId}
						onClick={() => setInstallOpen(!expanded)}
					>
						{working ? <IconLoader size={14} className="spin" /> : null}
						{!expanded && installError ? <IconAlert size={14} className="error" /> : null}
						安装与更新 <IconChevronDown size={15} />
					</button>
				</header>
				<div className="native-agent-install" id={installPanelId} hidden={!expanded}>
					{installRows}
				</div>
				{data?.accounts ? (
					<NativeAccountList
						key={identity}
						runtime={runtime}
						accounts={data.accounts}
						executable={executable}
						onSaved={(accounts) => {
							if (identityRef.current !== identity) return;
							setData((prev) => prev && { ...prev, accounts });
							setRefresh((n) => n + 1);
						}}
					/>
				) : data ? (
					<AgentAccountSettings
						key={identity}
						runtime={runtime}
						executable={executable}
						proxy={data.accountProxy}
						onSaved={(proxy) => {
							if (identityRef.current !== identity) return;
							setData((prev) => prev && { ...prev, accountProxy: proxy });
							setRefresh((n) => n + 1);
						}}
					/>
				) : null}
			</SettingsCard>
		</SettingsGroup>
	);
}

/** A bar for the running job: how much is downloaded, or an indeterminate bar while it checks or installs. */
function InstallProgress({
	status,
	percent,
	rate,
}: {
	status: AgentInstallationStatus;
	percent: number | undefined;
	rate: number | undefined;
}) {
	const text = downloadProgressText(status, rate);
	return (
		<div className="agent-install-progress">
			<div className="update-progress-track">
				<div
					className={`update-progress-bar${percent === undefined ? " indeterminate" : ""}`}
					style={percent === undefined ? undefined : { width: `${percent}%` }}
				/>
			</div>
			{text ? <div className="agent-install-progress-text">{text}</div> : null}
		</div>
	);
}
