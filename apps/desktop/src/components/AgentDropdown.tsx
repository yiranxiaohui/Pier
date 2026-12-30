import { agentRuntimeLabel, type ChatState, hasConversation } from "@pier/chat-state";
import type { AgentRuntimeId, AgentRuntimeInfo } from "@pier/protocol";
import { type ReactNode, useEffect, useState } from "react";
import { accountPause, useRoutingVersion } from "../lib/account-availability.ts";
import {
	byPriority,
	isAccountRuntime,
	policyKey,
	readPolicy,
	switchReady,
	targetName,
} from "../lib/account-routing.ts";
import { hostSpeaksMinor, nativeAccountSection } from "../lib/settings-target.ts";
import { type Draft, LOCAL_NODE, useAppState, useStore } from "../lib/store.tsx";
import { AgentIcon } from "./AgentIcons.tsx";
import { IconCheck, IconChevronUp, IconLoader } from "./Icons.tsx";
import { useAgentRuntimes } from "./NewChatSlashMenu.ts";
import { Select } from "./Select.tsx";
import { useOutsideClick } from "./SessionControls.tsx";

/** Agents Pier can install from the settings page (OpenCode since Host 1.65; older Hosts explain how). */
export function installableAgent(id: string): boolean {
	return id === "claude-code" || id === "codex" || id === "pi" || id === "opencode";
}

export function agentDescription(id: string): string {
	switch (id) {
		case "pi":
			return "这台电脑上安装的 pi，使用在 Pier 中配置的模型与扩展";
		case "claude-code":
			return "这台电脑上安装的 Claude Code，使用它自己的登录与配置";
		case "codex":
			return "这台电脑上安装的 Codex，使用它自己的登录与配置";
		case "opencode":
			return "这台电脑上安装的 OpenCode，使用它自己的模型与配置";
		case "hermes":
			return "这台电脑上安装的 Hermes Agent，使用它自己的模型、记忆与配置";
		default:
			return "";
	}
}

function settingsPage(id: string) {
	return id === "codex" ? "codex" : id === "pi" ? "pi" : id === "opencode" ? "opencode" : "claude";
}

/**
 * The composer chip that shows and picks an agent, on the new-chat screen and in a session. Agents
 * that are not installed open their settings page, where Pier installs them.
 */
export function AgentDropdown({
	runtime,
	accountName,
	runtimes,
	node,
	heading,
	note,
	title,
	disabled,
	busy,
	open,
	setOpen,
	onPick,
}: {
	runtime: AgentRuntimeId;
	accountName?: string;
	runtimes: AgentRuntimeInfo[];
	/** The computer the agents run on, for their settings page. */
	node: string;
	heading: string;
	note?: ReactNode;
	title: string;
	disabled?: boolean;
	/** A pick is being carried out. */
	busy?: boolean;
	open: boolean;
	setOpen: (open: boolean) => void;
	onPick: (runtime: AgentRuntimeId) => void;
}) {
	const store = useStore();
	const ref = useOutsideClick(open, () => setOpen(false));
	return (
		<div className="dropdown" ref={ref}>
			<button
				type="button"
				className={`chip agent-chip${open ? " open" : ""}`}
				disabled={disabled || busy}
				onClick={() => setOpen(!open)}
				title={title}
			>
				{busy ? <IconLoader size={14} className="spin" /> : <AgentIcon runtime={runtime} size={14} />}
				<span>
					{agentRuntimeLabel(runtime)}
					{accountName ? ` · ${accountName}` : ""}
				</span>
				<IconChevronUp size={13} className="chip-caret" />
			</button>
			{open ? (
				<div className="dropdown-menu up right agents">
					<div className="dropdown-group-title no-caps">{heading}</div>
					{runtimes.map((r) => {
						const selected = r.id === runtime;
						return (
							<button
								type="button"
								key={r.id}
								className={`dropdown-item${selected ? " selected" : ""}`}
								disabled={!r.available && !installableAgent(r.id)}
								title={r.available ? (r.executable ?? r.name) : r.reason}
								onClick={() => {
									setOpen(false);
									if (!r.available && installableAgent(r.id)) {
										store.openSettings(settingsPage(r.id), node);
										return;
									}
									if (!selected) onPick(r.id);
								}}
							>
								<span className="workspace-item-text">
									<span className="workspace-item-name">
										<AgentIcon runtime={r.id} size={14} />
										{r.name}
										{r.version ? <span className="mini-tag">{r.version}</span> : null}
										{!r.available && installableAgent(r.id) ? <span className="mini-tag">安装</span> : null}
									</span>
									<span className="muted">{r.available ? agentDescription(r.id) : (r.reason ?? "不可用")}</span>
								</span>
								{selected ? <IconCheck size={15} className="policy-check" /> : null}
							</button>
						);
					})}
					{note ? <div className="dropdown-note">{note}</div> : null}
				</div>
			) : null}
		</div>
	);
}

/** The agents to offer: only when another agent than pi can run, or pi is missing (to install it). */
export function offersAgents(runtimes: readonly AgentRuntimeInfo[]): boolean {
	const pi = runtimes.find((r) => r.id === "pi");
	return pi?.available === false || runtimes.some((r) => r.id !== "pi" && r.available);
}

/**
 * The agent of a session, in its composer (1.81). Picking another one lets that agent take over:
 * a conversation continues in a new session that holds it in that agent's own format (1.87), or
 * with a record of it (`session.handoff`), and a session with nothing in it yet is replaced. The
 * draft goes along as the first message.
 */
export function SessionAgentPicker({
	chat,
	workspaceId,
	draft,
	accountDisabled,
	onSwitched,
}: {
	chat: ChatState;
	workspaceId: string;
	draft: Draft;
	accountDisabled?: boolean;
	/** The switch happened (the draft went to the other session). */
	onSwitched: () => void;
}) {
	const store = useStore();
	const node = useAppState((s) => s.workspaceNodes[workspaceId] ?? LOCAL_NODE);
	const runtimes = useAgentRuntimes(workspaceId);
	const host = useAppState((s) => s.nodes[node]?.hostInfo);
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const sessionId = chat.sessionId;
	// The session menu, the error banner and `/handoff` open this menu.
	const requested = useAppState((s) => s.agentMenu === sessionId);
	useRoutingVersion();
	useEffect(() => {
		if (requested && store.takeAgentMenu(sessionId)) setOpen(true);
	}, [requested, store, sessionId]);

	const session = chat.session;
	if (!session || !runtimes.length) return null;
	const runtime = session.runtime ?? "pi";
	const supported = chat.capabilities?.handoff === true;
	const idle = chat.runState === "idle" || chat.runState === "inactive";
	const empty = chat.loaded && !hasConversation(chat);
	// A session a handoff just made (1.87: also one holding the converted conversation) is replaced.
	const pending = empty || session.pendingHandoff?.mode === "native" ? session.pendingHandoff : undefined;
	const native = runtimes.some((r) => r.id !== runtime && r.capabilities?.nativeHandoff);
	const title = !supported
		? `${agentRuntimeLabel(runtime)}：这台电脑上的 Pier 版本较旧，不能切换 Agent`
		: !idle
			? `${agentRuntimeLabel(runtime)}：Agent 运行中，完成或停止后才能切换`
			: "切换接手这个对话的 Agent";
	const note = pending
		? `选择 ${agentRuntimeLabel(pending.runtime)} 回到原会话；选择其他 Agent 换人接续`
		: empty
			? "这个会话还没有内容：换成所选的 Agent 重新开始"
			: native
				? "所选的 Agent 在新会话中接着做：Pier 把这个会话的对话（回复、工具调用和输出）转换成它自己的会话格式，转换不了时改用交接记录；原会话保持不变"
				: "所选的 Agent 在新会话中接着做，第一条消息会带上这个会话的对话、改动过的文件和工作区状态；原会话保持不变";
	const current = runtimes.find((r) => r.id === runtime);
	const id = session.accountId ?? "host";
	const accounts = current?.accounts;
	const nativeRuntime = isAccountRuntime(runtime) ? runtime : undefined;
	const picker = nativeRuntime && host && hostSpeaksMinor(host, 97) && current && accounts && accounts.length > 1;
	const key = nativeRuntime && host && policyKey(host.hostId, nativeRuntime);
	const policy = key ? readPolicy(key) : undefined;
	return (
		<>
			<AgentDropdown
				runtime={runtime}
				runtimes={runtimes}
				node={node}
				accountName={
					picker ? undefined : (accounts?.find((a) => a.id === session.accountId)?.name ?? session.accountName)
				}
				heading={empty && !pending ? "由哪个 Agent 来做？" : "交给哪个 Agent 继续？"}
				note={note}
				title={title}
				disabled={!supported || !idle || !chat.loaded || !!chat.closed}
				busy={busy}
				open={open}
				setOpen={setOpen}
				onPick={(id) => {
					setBusy(true);
					void store
						.switchAgent(store.findSession(sessionId) ?? session, id, draft)
						.then((switched) => {
							if (switched) onSwitched();
						})
						.finally(() => setBusy(false));
				}}
			/>
			{picker && nativeRuntime && current && accounts ? (
				<Select<string>
					className="chip native-account-picker"
					value={id}
					title={switchReady(chat) ? "切换账号并接续对话，原会话会保留" : "本轮结束或停止后可切换账号"}
					ariaLabel="切换当前对话账号"
					disabled={busy || accountDisabled || !supported || !switchReady(chat)}
					options={[
						{
							label: "订阅账号",
							options: byPriority(accounts, policy)
								.filter((a) => a.id !== "host")
								.map((a) => {
									const paused = !!(
										key &&
										policy?.autoRecover &&
										hostSpeaksMinor(host, 102) &&
										accountPause(key, a.id)
									);
									return {
										value: a.id,
										disabled: paused,
										label: a.name + (paused ? " · 已禁用" : a.id === id && policy?.order.includes(id) ? " · 自动" : ""),
									};
								}),
						},
						{
							label: current.accountApi ? "API · 按量计费" : "终端与 API",
							options: [{ value: "host", label: targetName(current, "host") }],
						},
						{ value: "settings", label: "账号管理与切换策略" },
					]}
					onChange={(next) => {
						if (next === "settings") {
							store.openSettings(nativeAccountSection(nativeRuntime), node);
							return;
						}
						const controller = store.liveChat(sessionId);
						if (!controller || id === next) return;
						setBusy(true);
						void store.accountTransfers
							.manual(controller, current, next, draft)
							.then((changed) => {
								if (changed) onSwitched();
							})
							.finally(() => setBusy(false));
					}}
				/>
			) : null}
		</>
	);
}
