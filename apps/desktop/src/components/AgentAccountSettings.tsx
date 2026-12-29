import { AccountProxySchema, type NativeAgentRuntime } from "@pier/protocol";
import { useId, useRef, useState } from "react";
import { agentLoginCommand } from "../lib/agent-login.ts";
import { useSettingsTarget, useStore } from "../lib/store.tsx";
import { IconAlert, IconLoader, IconNetwork, IconPencil, IconPlus, IconTerminal, IconTrash } from "./Icons.tsx";
import { CopyButton } from "./Markdown.tsx";

function focusAddress(input: HTMLInputElement | null) {
	input?.focus();
}

export function AgentAccountSettings({
	runtime,
	proxy,
	executable,
	onSaved,
}: {
	runtime: NativeAgentRuntime;
	proxy?: string;
	executable?: string;
	onSaved: (proxy: string | undefined) => void;
}) {
	const store = useStore();
	const target = useSettingsTarget();
	const [draft, setDraft] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const editButton = useRef<HTMLButtonElement>(null);
	const editorId = useId();
	const editing = draft !== undefined;
	const value = draft?.trim() ?? "";
	const dirty = editing && value !== (proxy ?? "");
	const windows = target.hostInfo?.platform === "win32";
	const account = runtime === "codex" ? "ChatGPT" : "Claude";
	const disabled = !target.online || saving;
	const terminal = windows ? " PowerShell " : "终端";
	const where = target.local ? "本机" : ` ${target.name} 的`;
	const loginHint = proxy
		? "命令已包含代理，授权页沿用浏览器网络。"
		: runtime === "claude-code"
			? "进入 Claude Code 后输入 /login 完成授权。"
			: "按提示完成授权。";

	function closeEditor() {
		setDraft(undefined);
		setError(undefined);
		editButton.current?.focus();
	}

	async function save(input: string | null) {
		const parsed = input === null ? undefined : AccountProxySchema.safeParse(input);
		if (parsed && !parsed.success) {
			setError("请输入 HTTP 或 HTTPS 代理地址，不能包含账号、密码、路径或参数。");
			return;
		}
		setError(undefined);
		setSaving(true);
		try {
			const { proxy: saved } = await store.setAgentAccountProxy(runtime, parsed?.data ?? null);
			onSaved(saved ?? undefined);
			closeEditor();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
		}
	}

	return (
		<>
			{executable ? (
				<div className="agent-account-row">
					<IconTerminal size={18} />
					<div className="agent-account-copy">
						<h3>{account} 账号登录</h3>
						<p>{dirty ? "保存或取消代理修改后，即可复制登录命令。" : `在${where}${terminal}运行命令。${loginHint}`}</p>
					</div>
					<CopyButton
						key={proxy}
						text={agentLoginCommand(runtime, executable, windows, proxy)}
						label="复制登录命令"
						disabled={disabled || dirty}
					/>
				</div>
			) : null}
			<div className="agent-account-row">
				<IconNetwork size={18} />
				<div className="agent-account-copy">
					<h3>官方账号代理</h3>
					<p aria-live="polite">
						{editing ? (
							"仅用于官方登录和会话，API Key 和中转接口不受影响。"
						) : proxy ? (
							<>
								<span className="mono">{proxy}</span> · 仅用于官方登录和会话
							</>
						) : (
							"沿用主机网络，可为官方登录和会话单独设置代理。"
						)}
					</p>
				</div>
				<button
					ref={editButton}
					type="button"
					aria-expanded={editing}
					aria-controls={editorId}
					aria-disabled={saving || undefined}
					disabled={!target.online && !editing}
					onClick={() => {
						if (saving) return;
						if (editing) closeEditor();
						else setDraft(proxy ?? "");
					}}
				>
					{editing ? null : proxy ? <IconPencil size={14} /> : <IconPlus size={15} />}
					{editing ? "取消" : proxy ? "编辑代理" : "设置代理"}
				</button>
			</div>
			<div id={editorId} hidden={!editing}>
				{editing ? (
					<form
						className="agent-proxy-editor"
						onSubmit={(event) => {
							event.preventDefault();
							if (!disabled && dirty && value) void save(value);
						}}
						onKeyDownCapture={(event) => {
							if (event.key === "Escape" && !saving && !event.nativeEvent.isComposing) {
								event.stopPropagation();
								closeEditor();
							}
						}}
					>
						<label htmlFor={`${editorId}-url`}>代理地址</label>
						<div className="agent-proxy-field">
							<input
								ref={focusAddress}
								id={`${editorId}-url`}
								className="mono"
								aria-label={`${account} 官方账号代理地址`}
								aria-invalid={!!error}
								aria-describedby={`${editorId}-hint`}
								placeholder="http://127.0.0.1:7890"
								autoComplete="off"
								spellCheck={false}
								disabled={disabled}
								value={draft}
								onChange={(event) => {
									setDraft(event.target.value);
									setError(undefined);
								}}
							/>
							<button type="submit" className="primary" disabled={disabled || !dirty || !value}>
								{saving ? <IconLoader size={14} className="spin" /> : null}
								保存代理
							</button>
						</div>
						<div className="agent-proxy-footer">
							<div id={`${editorId}-hint`}>
								{error ? (
									<span className="error" role="alert">
										<IconAlert size={14} /> {error}
									</span>
								) : (
									"支持无需认证的 HTTP 或 HTTPS 代理。新建或重开会话后生效。"
								)}
							</div>
							{proxy ? (
								<button type="button" className="ghost" disabled={disabled} onClick={() => void save(null)}>
									<IconTrash size={13} /> 移除代理
								</button>
							) : null}
						</div>
					</form>
				) : null}
			</div>
		</>
	);
}
