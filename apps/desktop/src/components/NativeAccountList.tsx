import {
	AccountProxySchema,
	type MethodParams,
	type NativeAccount,
	type NativeAgentRuntime,
	type NativeLoginStatus,
} from "@pier/protocol";
import { useEffect, useState } from "react";
import { agentLoginCommand } from "../lib/agent-login.ts";
import { useSettingsTarget, useStore } from "../lib/store.tsx";
import { IconChevronDown, IconLoader, IconPlus, IconRefresh, IconTrash, IconUser } from "./Icons.tsx";
import { CopyButton } from "./Markdown.tsx";

const statusLabels: Record<NativeLoginStatus, string> = {
	official: "已登录",
	other: "其他登录方式",
	"signed-out": "未登录",
	unknown: "状态未知",
};
type Change = MethodParams<"runtime.updateAccount">["change"];

function LoginStatus({
	runtime,
	account,
	refresh,
}: {
	runtime: NativeAgentRuntime;
	account: NativeAccount;
	refresh: number;
}) {
	const store = useStore();
	const target = useSettingsTarget();
	const [status, setStatus] = useState<NativeLoginStatus>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh after CLI login or proxy changes.
	useEffect(() => {
		if (!target.online) return;
		let live = true;
		setStatus(undefined);
		void store.nativeAccountStatus(runtime, account.id).then(
			(value) => {
				if (live) setStatus(value);
			},
			() => {
				if (live) setStatus("unknown");
			},
		);
		return () => {
			live = false;
		};
	}, [store, target.online, runtime, account.id, account.proxy, refresh]);
	return (
		<span className="profile-status" data-status={status}>
			{!target.online ? "离线" : status ? statusLabels[status] : "检测中…"}
		</span>
	);
}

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
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const disabled = busy || !target.online;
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
		setEditing(account?.id ?? "new");
		setConfirmation(false);
		setError("");
		setName(account?.name ?? "");
		setProxy(account?.proxy ?? "");
	}
	function close() {
		setEditing(undefined);
		setConfirmation(false);
		setError("");
	}

	async function save(change?: Change) {
		if (disabled) return;
		setError("");
		const value = proxy.trim();
		if (!change && value && !AccountProxySchema.safeParse(value).success) {
			setError("请输入 HTTP 或 HTTPS 代理地址，不能包含账号、密码、路径或参数。");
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
				onSaved(accounts.map((a) => (a.id === "host" ? { ...a, proxy: result ?? undefined } : a)));
			} else {
				if (!change && editing)
					change = adding
						? { action: "create", name: name.trim(), proxy: value || undefined }
						: { action: "edit", id: editing, name: name.trim(), proxy: value || null };
				if (!change) return;
				onSaved(await store.updateNativeAccount({ runtime, change }));
			}
			close();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	}

	function editor(account?: NativeAccount) {
		const dirty = adding || name.trim() !== account?.name || proxy.trim() !== (account?.proxy ?? "");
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
						</div>
						<p>
							支持无需认证的 HTTP 或 HTTPS
							代理，留空沿用主机网络。仅用于官方登录命令和新建、重开的账号会话。浏览器授权页沿用浏览器网络。
						</p>
						{adding ? <p>添加后请复制该账号的登录命令，完成 {vendor} 授权。</p> : null}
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
							{account && executable ? (
								<CopyButton
									disabled={disabled || dirty}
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
							<button type="submit" className="primary" disabled={disabled || !dirty}>
								{busy ? <IconLoader className="spin" size={14} /> : null}
								{adding ? "添加并保存" : "保存修改"}
							</button>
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
				<h3>官方账号</h3>
				{executable ? (
					<button
						type="button"
						className="ghost icon"
						title="刷新登录状态"
						disabled={disabled}
						onClick={() => setRefresh((n) => n + 1)}
					>
						<IconRefresh size={14} />
					</button>
				) : null}
				<button type="button" disabled={disabled || !!editing} className="primary" onClick={() => edit()}>
					<IconPlus size={14} />
					添加账号
				</button>
			</div>
			{adding ? editor() : null}
			{accounts.map((a) => {
				const active = editing === a.id;
				return (
					<div className="profile-item" key={a.id}>
						<div className="profile-summary">
							<span className="profile-avatar">{a.directory ? Array.from(a.name)[0] : <IconUser size={17} />}</span>
							<div className="profile-info">
								<div className="profile-line">
									<strong>{a.name}</strong>
									{a.isDefault ? <span className="mini-tag accent">默认</span> : null}
									{executable ? <LoginStatus runtime={runtime} account={a} refresh={refresh} /> : null}
								</div>
								<span className="profile-network" title={a.proxy}>
									{a.proxy ? <span className="mono">{a.proxy}</span> : "沿用主机网络"}
									{!a.directory ? " · 共用终端登录和 API 配置" : null}
								</span>
							</div>
							<div className="profile-actions">
								{executable ? (
									<CopyButton
										key={a.proxy}
										text={agentLoginCommand(runtime, executable, windows, a.proxy, a.directory)}
										label="复制登录命令"
										disabled={disabled || active}
									/>
								) : null}
								<button
									type="button"
									aria-expanded={active}
									disabled={busy || (!!editing && !active)}
									onClick={() => (active ? close() : edit(a))}
								>
									{active ? "收起" : "管理"}
									<IconChevronDown size={13} />
								</button>
							</div>
						</div>
						{active ? editor(a) : null}
					</div>
				);
			})}
			<p className="profile-note">
				{executable ? (
					<>
						在{target.local ? "本机" : ` ${target.name} 的`}
						{windows ? " PowerShell " : "终端"}运行命令，完成后刷新登录状态。
						{runtime === "claude-code" && !accounts[0]?.proxy
							? "主机配置未设代理时，进入 Claude Code 后输入 /login。"
							: null}
					</>
				) : (
					"安装后即可复制登录命令。"
				)}
				新增账号的登录与会话相互独立。
			</p>
		</div>
	);
}
