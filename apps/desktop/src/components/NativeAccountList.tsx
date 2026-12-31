import {
	AccountProxySettingSchema,
	type MethodParams,
	type NativeAccount,
	type NativeAgentRuntime,
	type NativeLoginStatus,
} from "@pier/protocol";
import { useEffect, useRef, useState } from "react";
import { accountPause, useRoutingVersion } from "../lib/account-availability.ts";
import { byPriority, policyKey, readPolicy } from "../lib/account-routing.ts";
import { agentLoginCommand } from "../lib/agent-login.ts";
import type { LoginPrompt } from "../lib/native-login.ts";
import { hostSpeaksMinor } from "../lib/settings-target.ts";
import { useSettingsTarget, useStore } from "../lib/store.tsx";
import {
	IconChevronDown,
	IconExternal,
	IconInfo,
	IconLoader,
	IconMonitor,
	IconNetwork,
	IconPlus,
	IconRefresh,
	IconSliders,
	IconTrash,
} from "./Icons.tsx";
import { CopyButton } from "./Markdown.tsx";
import { NativeAccountQuota } from "./NativeAccountQuota.tsx";
import { ProxyNodeCheck, useProxyNodeTests } from "./ProxyNodeCheck.tsx";
import { ProxyNodePanel } from "./ProxyNodePanel.tsx";
import { Select } from "./Select.tsx";

function proxySetting(account?: NativeAccount) {
	return account?.proxyNode ? `xray:${account.proxyNode.id}` : (account?.proxy ?? "");
}

function proxyLabel(account: NativeAccount) {
	return account.proxyNode ? `${account.proxyNode.name} · ${account.proxyNode.protocol}` : account.proxy;
}

const statusLabels: Record<NativeLoginStatus, string> = {
	official: "已登录",
	other: "其他登录方式",
	"signed-out": "未登录",
	unknown: "状态未知",
};
type Change = MethodParams<"runtime.updateAccount">["change"];

export function NativeAccountList({
	runtime,
	accounts,
	executable,
	onSaved,
}: {
	runtime: NativeAgentRuntime;
	accounts: NativeAccount[];
	executable?: string;
	onSaved: (accounts: NativeAccount[]) => void;
}) {
	const store = useStore();
	const target = useSettingsTarget();
	const windows = target.hostInfo?.platform === "win32";
	const [editing, setEditing] = useState<string>();
	const [confirmation, setConfirmation] = useState(false);
	const [name, setName] = useState("");
	const [proxy, setProxy] = useState("");
	const [showSources, setShowSources] = useState(false);
	const xray = hostSpeaksMinor(target.hostInfo, 98);
	const tests = useProxyNodeTests();
	const picking = xray && proxy.startsWith("xray:");
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const refreshAll = useRef(false);
	const guided = hostSpeaksMinor(target.hostInfo, 96);
	const supportsQuota = hostSpeaksMinor(target.hostInfo, 102);
	useRoutingVersion();
	const key = target.hostInfo?.hostId ? policyKey(target.hostInfo.hostId, runtime) : undefined;
	const policy = key ? readPolicy(key) : undefined;
	const [statuses, setStatuses] = useState<Record<string, NativeLoginStatus>>({});
	const [login, setLogin] = useState<{ id: string; prompt?: LoginPrompt; error?: string }>();
	const pending = useRef<AbortController | undefined>(undefined);
	const waiting = !!login && !login.error;
	const disabled = busy || !target.online || waiting;
	function refreshAccounts(forceQuota = false) {
		refreshAll.current = forceQuota;
		// Unmount the old quota rows before even an immediate login check can resolve.
		setStatuses({});
		setRefresh((n) => n + 1);
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh after login or manual refresh.
	useEffect(() => {
		if (!target.online || !executable) return;
		const controller = new AbortController();
		const force = refreshAll.current;
		refreshAll.current = false;
		setStatuses({});
		for (const account of accounts) {
			void store
				.nativeAccountStatus(runtime, account.id)
				.catch(() => "unknown" as const)
				.then((status) => {
					if (controller.signal.aborted) return;
					setStatuses((old) => ({ ...old, [account.id]: status }));
					if (force && supportsQuota && status === "official") {
						void store
							.nativeAccountQuota(runtime, account.id, controller.signal, target.node, "refresh")
							.catch(() => {});
					}
				});
		}
		return () => controller.abort();
	}, [accounts, store, target.node, target.online, runtime, executable, refresh, supportsQuota]);

	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			pending.current?.abort();
		};
	}, []);

	function cancelLogin() {
		pending.current?.abort();
		pending.current = undefined;
		setLogin(undefined);
	}

	async function signIn(id: string) {
		if (pending.current) return;
		const controller = new AbortController();
		pending.current = controller;
		setLogin({ id });
		try {
			await store.loginNativeAccount({ runtime, id }, controller.signal, (prompt) => setLogin({ id, prompt }));
			if (!controller.signal.aborted) {
				setLogin(undefined);
				refreshAccounts();
			}
		} catch (e) {
			if (!controller.signal.aborted) setLogin({ id, error: e instanceof Error ? e.message : "登录失败，请重试。" });
		} finally {
			if (pending.current === controller) pending.current = undefined;
		}
	}
	const host = editing === "host";
	const adding = editing === "new";
	const vendor = runtime === "codex" ? "ChatGPT" : "Claude";
	useEffect(() => {
		if (editing && editing !== "new" && !accounts.some((account) => account.id === editing)) {
			setEditing(undefined);
			setConfirmation(false);
			setError("");
		}
	}, [accounts, editing]);

	function edit(account?: NativeAccount) {
		tests.stop();
		setLogin(undefined);
		setEditing(account?.id ?? "new");
		setConfirmation(false);
		setError("");
		setName(account?.name ?? "");
		setShowSources(false);
		setProxy(proxySetting(account));
	}
	function close() {
		tests.stop();
		setEditing(undefined);
		setConfirmation(false);
		setError("");
	}

	async function save(change?: Change, loginAfter = false) {
		if (disabled) return;
		setError("");
		const value = proxy.trim();
		if (!change && value && !AccountProxySettingSchema.safeParse(value).success) {
			setError(
				picking
					? "请先选择代理节点。"
					: xray
						? "请输入无需认证的 HTTP(S) 代理地址。SOCKS5、带认证的代理和订阅请在「Xray 节点」中导入。"
						: "请输入 HTTP 或 HTTPS 代理地址，不能包含账号、密码、路径或参数。",
			);
			return;
		}
		if (!change && !host && !name.trim()) {
			setError("请填写账号名称。");
			return;
		}
		setBusy(true);
		try {
			if (!change && host) {
				const result = await store.setAgentAccountProxy(runtime, value || null);
				onSaved(
					accounts.map((a) =>
						a.id === "host" ? { ...a, proxy: result.proxy ?? undefined, proxyNode: result.proxyNode } : a,
					),
				);
			} else {
				if (!change && editing)
					change = adding
						? { action: "create", name: name.trim(), proxy: value || undefined }
						: { action: "edit", id: editing, name: name.trim(), proxy: value || null };
				if (!change) return;
				const updated = await store.updateNativeAccount({ runtime, change });
				onSaved(updated);
				if (loginAfter && change.action === "create") {
					const created = updated.find((a) => a.name === name.trim());
					if (created && mounted.current) void signIn(created.id);
				}
			}
			close();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	}

	function editor(account?: NativeAccount) {
		const dirty = adding || name.trim() !== account?.name || proxy.trim() !== proxySetting(account);
		return (
			<form
				className="agent-proxy-editor profile-editor"
				onSubmit={(e) => {
					e.preventDefault();
					if (!confirmation && dirty) void save();
				}}
				onKeyDownCapture={(e) => {
					if (e.key === "Escape" && !e.nativeEvent.isComposing && !busy) {
						e.stopPropagation();
						close();
					}
				}}
			>
				{confirmation && account ? (
					<>
						<strong>移除「{account.name}」？</strong>
						<p>
							此账号的会话将从列表隐藏。移除不会退出登录，也不会删除磁盘上的配置和历史记录。如需退出，请先运行退出命令。
						</p>
						<div className="profile-buttons">
							<button
								type="button"
								disabled={busy}
								onClick={() => {
									setConfirmation(false);
									setError("");
								}}
							>
								返回
							</button>
							<button
								type="button"
								disabled={disabled}
								className="profile-remove"
								onClick={() => void save({ action: "remove", id: account.id })}
							>
								确认移除
							</button>
						</div>
					</>
				) : (
					<>
						<div className="profile-fields">
							{!host ? (
								<label>
									账号名称
									<input
										value={name}
										placeholder="例如，工作账号"
										disabled={busy}
										maxLength={48}
										autoComplete="off"
										onChange={(e) => {
											setName(e.target.value);
											setError("");
										}}
									/>
								</label>
							) : null}
							{xray && (
								<div className="proxy-mode">
									网络代理
									<Select
										ariaLabel="网络代理"
										value={picking ? "xray" : "http"}
										disabled={busy}
										options={[
											{ value: "http", label: "HTTP(S) 或主机网络" },
											{ value: "xray", label: "Xray 节点 · 订阅 / SOCKS5" },
										]}
										onChange={(mode) => {
											tests.stop();
											setError("");
											setProxy(
												mode === "xray"
													? `xray:${account?.proxyNode?.id ?? ""}`
													: account?.proxyNode
														? ""
														: (account?.proxy ?? ""),
											);
										}}
									/>
								</div>
							)}
							{!picking && (
								<label>
									代理地址（选填）
									<input
										className="mono"
										value={proxy}
										placeholder="http://127.0.0.1:7890"
										disabled={busy}
										autoComplete="off"
										spellCheck={false}
										onChange={(e) => {
											setProxy(e.target.value);
											setError("");
										}}
									/>
								</label>
							)}
						</div>
						{picking && (
							<ProxyNodePanel
								tests={tests}
								disabled={disabled}
								selected={proxy.slice(5)}
								onPick={(id) => {
									setProxy(`xray:${id}`);
									setError("");
								}}
							/>
						)}
						<p>
							{picking
								? "登录命令需要这台主机上的 Pier 保持运行。"
								: "支持无需认证的 HTTP 或 HTTPS 代理，留空沿用主机网络。"}
							仅用于官方登录和新建、重开的账号会话。浏览器授权页沿用浏览器网络。
						</p>
						{adding && executable ? (
							<p>
								{guided ? "选择「添加并登录」，在浏览器中完成" : "添加后请复制登录命令，完成"} {vendor} 授权。
							</p>
						) : null}
						{account?.directory ? (
							<div className="profile-path">
								<span className="mono">{account.directory}</span>
								<CopyButton text={account.directory} label="复制账号目录" iconOnly />
							</div>
						) : null}
						<div className="profile-buttons">
							{account && !account.isDefault ? (
								<button
									type="button"
									disabled={disabled || dirty}
									onClick={() => void save({ action: "default", id: account.id })}
								>
									设为默认
								</button>
							) : null}
							{account && executable && guided ? (
								<CopyButton
									disabled={disabled || dirty || (!!account.proxyNode && !account.proxy)}
									label="复制登录命令"
									text={agentLoginCommand(runtime, executable, windows, account.proxy, account.directory)}
								/>
							) : null}
							{account && executable ? (
								<CopyButton
									disabled={disabled || dirty || (!!account.proxyNode && !account.proxy)}
									label="复制退出命令"
									text={agentLoginCommand(runtime, executable, windows, account.proxy, account.directory, "logout")}
								/>
							) : null}
							{account?.directory ? (
								<button
									type="button"
									disabled={disabled || dirty}
									className="ghost profile-remove"
									onClick={() => {
										setConfirmation(true);
										setError("");
									}}
								>
									<IconTrash size={13} />
									移除
								</button>
							) : null}
							<button type="button" disabled={busy} className="profile-cancel" onClick={close}>
								取消
							</button>
							<button
								type="submit"
								className={adding && guided && executable ? undefined : "primary"}
								disabled={disabled || !dirty}
							>
								{busy ? <IconLoader className="spin" size={14} /> : null}
								{adding ? "添加并保存" : "保存修改"}
							</button>
							{adding && guided && executable ? (
								<button
									type="button"
									disabled={disabled}
									className="primary"
									onClick={() => void save(undefined, true)}
								>
									添加并登录
								</button>
							) : null}
						</div>
					</>
				)}
				{error ? (
					<p role="alert" className="error">
						{error}
					</p>
				) : null}
			</form>
		);
	}

	return (
		<div className="native-profiles">
			<div className="profile-toolbar">
				<h2>{runtime === "codex" ? "Codex" : "Claude Code"} 官方账号</h2>
				{executable ? (
					<button
						type="button"
						className="ghost icon"
						title={supportsQuota ? "刷新登录状态和订阅额度" : "刷新登录状态"}
						disabled={disabled}
						onClick={() => refreshAccounts(true)}
					>
						<IconRefresh size={14} />
					</button>
				) : null}
				<button
					type="button"
					className="ghost profile-config"
					disabled={waiting || busy}
					onClick={() => store.openSettings(runtime === "codex" ? "codex" : "claude")}
				>
					<IconSliders size={14} />
					Agent 配置
				</button>
				{xray && !editing && (
					<button
						type="button"
						disabled={disabled}
						aria-expanded={showSources}
						onClick={() => {
							if (showSources) tests.stop();
							setShowSources(!showSources);
						}}
					>
						<IconNetwork size={14} /> {showSources ? "收起节点" : "代理节点"}
					</button>
				)}
				<button type="button" disabled={disabled || !!editing} className="primary" onClick={() => edit()}>
					<IconPlus size={14} />
					添加账号
				</button>
			</div>
			{xray && showSources && (
				<div className="agent-proxy-editor profile-editor">
					<ProxyNodePanel disabled={disabled} tests={tests} />
				</div>
			)}
			{adding ? editor() : null}
			<div className="profile-labels" aria-hidden="true">
				<span>账号</span>
				<span>登录状态</span>
				<span>网络代理</span>
				<span>操作</span>
			</div>
			{byPriority(accounts, policy).map((a) => {
				const active = editing === a.id;
				const rank = policy?.order.indexOf(a.id) ?? -1;
				const monitored = supportsQuota && !!policy?.autoRecover && rank >= 0;
				const pause = monitored && key ? accountPause(key, a.id) : undefined;
				const status = statuses[a.id];
				const current = login?.id === a.id ? login : undefined;
				return (
					<div className="profile-item" key={a.id}>
						<div className="profile-summary">
							<div className="profile-info">
								<span className="profile-avatar" data-managed={!!a.directory} aria-hidden="true">
									{a.directory ? Array.from(a.name)[0] : <IconMonitor size={17} />}
								</span>
								<div className="profile-identity">
									<div className="profile-line">
										<strong>{a.name}</strong>
										{a.isDefault ? <span className="mini-tag accent">默认</span> : null}
										{rank >= 0 && <span className="mini-tag">优先级 {rank + 1}</span>}
									</div>
									{pause && (
										<span className="profile-paused">
											已自动禁用 · {pause.unconfirmed ? "待确认 · " : ""}
											{new Date(pause.checkAt).toLocaleString("zh-CN", {
												month: "long",
												day: "numeric",
												hour: "2-digit",
												minute: "2-digit",
												hour12: false,
											})}{" "}
											复查
										</span>
									)}
									{!a.directory ? <span className="profile-origin">共用终端登录和 API 配置</span> : null}
								</div>
							</div>
							<span className="profile-status" data-status={executable ? status : undefined}>
								{!target.online ? "离线" : !executable ? "未安装" : status ? statusLabels[status] : "检测中…"}
							</span>
							<div className="profile-network">
								<IconNetwork size={14} />
								<div>
									{proxyLabel(a) ? <span className="mono">{proxyLabel(a)}</span> : "沿用主机网络"}
									{tests.supported && a.proxyNode && (
										<ProxyNodeCheck node={a.proxyNode} tests={tests} disabled={disabled || !a.proxy} />
									)}
								</div>
							</div>
							<div className="profile-actions">
								{executable && guided ? (
									<button
										type="button"
										className="profile-sign-in"
										disabled={disabled || !!editing || (!!a.proxyNode && !a.proxy)}
										onClick={() => void signIn(a.id)}
									>
										{current && waiting ? <IconLoader size={14} className="spin" /> : <IconExternal size={14} />}
										{current && waiting ? "登录中" : status === "official" ? "重新登录" : "登录"}
									</button>
								) : executable ? (
									<CopyButton
										key={a.proxy}
										text={agentLoginCommand(runtime, executable, windows, a.proxy, a.directory)}
										label="复制登录命令"
										disabled={disabled || active || (!!a.proxyNode && !a.proxy)}
									/>
								) : null}
								<button
									type="button"
									aria-expanded={active}
									disabled={busy || waiting || (!!editing && !active)}
									onClick={() => (active ? close() : edit(a))}
								>
									{active ? "收起" : "管理"}
									<IconChevronDown size={13} />
								</button>
							</div>
						</div>
						{supportsQuota && target.online && executable && status === "official" && !current ? (
							<NativeAccountQuota
								key={`${target.node}.${runtime}.${a.proxy}`}
								node={target.node}
								runtime={runtime}
								account={a}
								disabled={disabled}
							/>
						) : null}
						{current ? (
							<div className="profile-login" role="status">
								{current.error ? (
									<span className="error">{current.error}</span>
								) : current.prompt ? (
									<div>
										{current.prompt.userCode ? (
											<>
												<div>
													在官方网页输入设备码，授权「{target.name}」上的 {a.name}。
												</div>
												<div className="profile-code">
													<strong className="mono">{current.prompt.userCode}</strong>
													<CopyButton text={current.prompt.userCode} label="复制设备码" />
												</div>
											</>
										) : (
											<div>请在浏览器中完成 {vendor} 授权，登录状态将自动更新。</div>
										)}
										<button
											type="button"
											className="link-button"
											onClick={() => store.openExternal(current.prompt?.authorizeUrl ?? "")}
										>
											重新打开授权页
										</button>
									</div>
								) : (
									<span>正在准备 {vendor} 授权…</span>
								)}
								<button type="button" onClick={cancelLogin}>
									{current.error ? "关闭" : "取消登录"}
								</button>
							</div>
						) : null}
						{active ? editor(a) : null}
					</div>
				);
			})}
			<div className="profile-note">
				<IconInfo size={14} />
				<span>
					{guided && executable ? (
						<>
							点击登录，在本机浏览器中授权。
							{target.local ? "登录状态保存在本机。" : `登录状态保存在「${target.name}」。`}
							也可在「管理」中复制登录命令。
						</>
					) : executable ? (
						<>
							在{target.local ? "本机" : ` ${target.name} 的`}
							{windows ? " PowerShell " : "终端"}运行命令，完成后刷新登录状态。
							{runtime === "claude-code" && !accounts[0]?.proxy
								? "主机配置未设代理时，进入 Claude Code 后输入 /login。"
								: null}
						</>
					) : (
						"安装后即可登录。"
					)}
					{guided ? null : "新增账号的登录与会话相互独立。"}
					{executable && !supportsQuota && "更新所选电脑上的 Pier 后可查看订阅额度。"}
					{accounts.some((a) => a.proxy || a.proxyNode) && (
						<span className="profile-proxy-note">
							账号代理用于官方 CLI 登录、额度查询和订阅会话。浏览器授权和自定义 API
							沿用各自的网络。更换节点后请关闭并重开会话。
						</span>
					)}
				</span>
			</div>
		</div>
	);
}
