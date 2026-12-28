import { AccountProxySchema, type NativeAgentRuntime } from "@pier/protocol";
import { useState } from "react";
import { agentLoginCommand } from "../lib/agent-login.ts";
import { useSettingsTarget, useStore } from "../lib/store.tsx";
import { CopyButton } from "./Markdown.tsx";
import { SettingRow } from "./SettingsUi.tsx";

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
	const value = draft ?? proxy ?? "";
	const dirty = value.trim() !== (proxy ?? "");
	const windows = target.hostInfo?.platform === "win32";
	const account = runtime === "codex" ? "ChatGPT" : "Claude";
	const disabled = !target.online || saving;

	async function save(input: string) {
		const parsed = input.trim() ? AccountProxySchema.safeParse(input) : undefined;
		if (parsed && !parsed.success) {
			setError("请填写 HTTP 或 HTTPS 代理地址，不含账号、密码、路径或参数。");
			return;
		}
		setError(undefined);
		setSaving(true);
		try {
			const saved = await store.setAgentAccountProxy(runtime, parsed?.data ?? null);
			onSaved(saved ?? undefined);
			setDraft(undefined);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
		}
	}

	return (
		<>
			<SettingRow
				stack
				title={
					<span className="pi-setting-title">
						官方账号代理
						<span className={proxy ? "mini-tag accent" : "mini-tag"}>{proxy ? "已设置" : "沿用原网络"}</span>
					</span>
				}
				description={`仅应用于这台电脑上的 ${account} 账号登录命令和新建、重新打开的官方账号会话。API Key 和中转接口沿用原网络。支持无需认证的 HTTP 或 HTTPS 代理。`}
			>
				<form
					className="agent-account-proxy"
					onSubmit={(event) => {
						event.preventDefault();
						if (!disabled && dirty) void save(value);
					}}
				>
					<input
						className="mono"
						aria-label={`${account} 官方账号代理地址`}
						placeholder="http://127.0.0.1:7890"
						autoComplete="off"
						spellCheck={false}
						disabled={disabled}
						value={value}
						onChange={(event) => {
							setDraft(event.target.value);
							setError(undefined);
						}}
					/>
					<button type="submit" disabled={disabled || !dirty}>
						{saving ? "保存中…" : "保存"}
					</button>
					{proxy ? (
						<button type="button" className="ghost" disabled={disabled} onClick={() => void save("")}>
							移除代理
						</button>
					) : null}
					{error ? (
						<span className="error" role="alert">
							{error}
						</span>
					) : null}
				</form>
			</SettingRow>
			{executable ? (
				<SettingRow
					title={`${account} 账号登录`}
					description={
						dirty
							? "代理有未保存的修改。请先保存或还原地址，再复制登录命令。"
							: `在这台电脑的${windows ? " PowerShell " : "终端"}运行命令${runtime === "claude-code" && !proxy ? "，再输入 /login" : ""}。${proxy ? "命令已包含代理，浏览器授权页使用浏览器自己的网络设置。" : "按提示完成官方授权。"}`
					}
				>
					{!dirty && !saving ? (
						<CopyButton text={agentLoginCommand(runtime, executable, windows, proxy)} label="复制登录命令" />
					) : null}
				</SettingRow>
			) : null}
		</>
	);
}
