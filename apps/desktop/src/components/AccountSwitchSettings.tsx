import type { AgentRuntimeInfo, NativeAccount, NativeAgentRuntime } from "@pier/protocol";
import { useState } from "react";
import { accountPause, useRoutingVersion } from "../lib/account-availability.ts";
import { policyKey, readPolicy, savePolicy } from "../lib/account-routing.ts";
import { useStore } from "../lib/store.tsx";
import { IconArrowDown, IconArrowUp, IconChevronDown, IconRefresh, IconWallet } from "./Icons.tsx";
import { Select } from "./Select.tsx";
import { SettingsCard, Switch } from "./SettingsUi.tsx";

export function AccountSwitchSettings({
	hostId,
	supportsQuota,
	runtime,
	accounts,
	api,
}: {
	hostId: string;
	supportsQuota: boolean;
	runtime: NativeAgentRuntime;
	accounts: NativeAccount[];
	api: AgentRuntimeInfo["accountApi"];
}) {
	const store = useStore();
	const key = policyKey(hostId, runtime);
	useRoutingVersion();
	const [saved, setSaved] = useState(() => readPolicy(key));
	const [autoRecover, setAutoRecover] = useState(false);
	const [editing, setEditing] = useState(false);
	const subscriptions = accounts
		.filter((a) => a.id !== "host")
		.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
	const [order, setOrder] = useState<string[]>([]);
	const [paid, setPaid] = useState<string>();
	const [retry, setRetry] = useState(0);
	const [budget, setBudget] = useState("");
	const stale = saved?.api && saved.api !== api?.id;
	const names = new Map(subscriptions.map((a) => [a.id, a.name]));
	const ordered = order.filter((id) => names.has(id));
	const enabled = !!api && paid === api.id;
	const automatic = supportsQuota && autoRecover;
	const canSave = ordered.length > 0 && (ordered.length > 1 || enabled || automatic);
	const title = saved
		? [
				...saved.order.map(
					(id) => (names.get(id) ?? "账号已移除") + (saved.autoRecover && accountPause(key, id) ? "（已禁用）" : ""),
				),
				...(saved.api ? [stale ? "API 待确认" : "API"] : []),
			].join(" → ")
		: "订阅额度用完后，按优先级换账号继续。";
	function edit() {
		setOrder(saved?.order ?? subscriptions.map((a) => a.id));
		setRetry(saved?.retryMinutes ?? 0);
		setAutoRecover(supportsQuota && (!saved || !!saved.autoRecover));
		setPaid(stale ? undefined : saved?.api);
		setBudget(saved?.budget?.toString() ?? "");
		setEditing(true);
	}
	function move(i: number, offset: number) {
		const next = [...ordered];
		const id = next.splice(i, 1)[0];
		if (id) next.splice(i + offset, 0, id);
		setOrder(next);
	}
	function save(active: boolean) {
		const policy = active
			? {
					order: ordered,
					...(automatic ? { autoRecover: true } : {}),
					retryMinutes: retry,
					...(enabled ? { api: paid, ...(budget ? { budget: Number(budget) } : {}) } : {}),
				}
			: undefined;
		try {
			savePolicy(key, policy);
			setSaved(policy);
			setEditing(false);
			store.toast("info", active ? "已保存自动切换策略" : "已关闭自动切换");
		} catch {
			store.toast("error", "无法保存自动切换策略，请检查本机存储。");
		}
	}
	return (
		<SettingsCard className="account-switch-card">
			<header>
				<span className="route-icon">
					<IconRefresh size={16} />
				</span>
				<div>
					<h2>
						自动切换 <span className={saved ? "mini-tag accent" : "mini-tag"}>{saved ? "已开启" : "已关闭"}</span>
						{saved?.autoRecover && supportsQuota && <span className="mini-tag">自动禁用和恢复</span>}
					</h2>
					<p>{title}</p>
				</div>
				<button type="button" aria-expanded={editing} onClick={() => (editing ? setEditing(false) : edit())}>
					{editing ? "收起" : "切换策略"} <IconChevronDown size={13} />
				</button>
			</header>
			{editing ? (
				<form
					onSubmit={(e) => {
						e.preventDefault();
						if (canSave) save(true);
					}}
				>
					<h3>订阅账号优先级</h3>
					<p>
						勾选可用的独立账号，按箭头排序，1 为最高优先级。切换会保留原会话。
						{!automatic && "新会话沿用默认账号。"}
						{supportsQuota && "优先使用有剩余额度的账号，额度未知的账号排在备用 API 之前。"}
					</p>
					{!subscriptions.length ? <p>请先添加独立的官方账号。</p> : null}
					{[...ordered, ...subscriptions.filter((a) => !ordered.includes(a.id)).map((a) => a.id)].map((id) => {
						const index = ordered.indexOf(id);
						const name = names.get(id);
						return (
							<div className="route-row" key={id}>
								<label>
									<input
										type="checkbox"
										checked={index >= 0}
										onChange={(e) => setOrder(e.target.checked ? [...ordered, id] : ordered.filter((x) => x !== id))}
									/>
									{index >= 0 ? <span className="route-rank">{index + 1}</span> : null}
									{name}
									{supportsQuota && accountPause(key, id) && <span className="mini-tag">已自动禁用</span>}
								</label>
								{index >= 0 ? (
									<>
										<button
											type="button"
											className="icon ghost"
											aria-label={`上移${name}`}
											disabled={!index}
											onClick={() => move(index, -1)}
										>
											<IconArrowUp size={14} />
										</button>
										<button
											type="button"
											className="icon ghost"
											aria-label={`下移${name}`}
											disabled={index === ordered.length - 1}
											onClick={() => move(index, 1)}
										>
											<IconArrowDown size={14} />
										</button>
									</>
								) : null}
							</div>
						);
					})}
					{supportsQuota && (
						<div className="route-row">
							<div>
								<h3>自动禁用和恢复</h3>
								<p>
									新会话按优先级选择订阅。任一周期额度用尽后自动禁用该账号，重置后复查，确认有额度才恢复。没有重置时间时每
									15 分钟复查。
								</p>
								<p>自动切换的会话会在下次发送时切回已恢复的优先账号。复查不会发送消息。</p>
							</div>
							<Switch label="自动禁用和恢复" checked={automatic} onChange={setAutoRecover} />
						</div>
					)}
					<div className="route-row">
						<div>
							<h3>
								<IconWallet size={15} /> 备用 API
							</h3>
							<p>{api?.name ?? "请先为当前 Agent 接入云链API 或配置带密钥的 API 服务商。"}</p>
						</div>
						{api ? (
							<Switch
								label="允许自动切换至付费 API"
								checked={enabled}
								onChange={(on) => setPaid(on ? api.id : undefined)}
							/>
						) : (
							<button type="button" onClick={() => store.openSettings("account")}>
								去接入
							</button>
						)}
					</div>
					{stale && !enabled ? <p className="route-alert">原 API 配置已变更。请核对当前地址后重新开启。</p> : null}
					{enabled ? (
						<div className="route-cost">
							<p>订阅账号均不可用时，允许将对话、工具输出和工作区上下文发给上述服务商，使用其默认模型并按 API 计费。</p>
							<label>
								每日费用提醒与暂停（美元）
								<input
									type="number"
									min="0.01"
									step="0.01"
									placeholder="不设阈值"
									value={budget}
									onChange={(e) => setBudget(e.target.value)}
								/>
							</label>
							<p>
								仅统计这台桌面端自动切到 API
								的会话。每轮前按用量估算，达到阈值或价格未知时暂停。单轮仍可能超出，硬限额请在服务商处设置。
							</p>
						</div>
					) : null}
					{!automatic && (
						<div className="route-row">
							<div>
								<h3>重试优先账号</h3>
								<p>等待期结束后，下次发送时再尝试订阅。不会在后台发消息。</p>
							</div>
							<Select
								ariaLabel="重试优先账号"
								value={retry}
								onChange={setRetry}
								options={[
									{ value: 0, label: "仅手动切回" },
									{ value: 60, label: "1 小时后" },
									{ value: 300, label: "5 小时后" },
									{ value: 1440, label: "24 小时后" },
								]}
							/>
						</div>
					)}
					<div className="route-actions">
						{saved ? (
							<button type="button" className="ghost" onClick={() => save(false)}>
								关闭自动切换
							</button>
						) : null}
						<button type="button" onClick={() => setEditing(false)}>
							取消
						</button>
						<button className="primary" type="submit" disabled={!canSave}>
							保存并开启
						</button>
					</div>
					<p>
						策略仅适用于当前桌面端发起的前台对话，按电脑和 Agent 分别保存。
						{automatic
							? "至少选择一个订阅账号。新会话不会自动使用付费 API。"
							: "至少选择两个订阅账号，或一个订阅账号和备用 API。"}
					</p>
				</form>
			) : null}
		</SettingsCard>
	);
}
