import { agentRuntimeLabel } from "@pier/chat-state";
import type { ApprovalPolicy, PeerInfo, SessionSummary, WorkspaceInfo } from "@pier/protocol";
import { DEFAULT_AGENT_RUNTIME } from "@pier/protocol";
import { type DragEvent, useEffect, useMemo, useRef, useState } from "react";
import { sessionActivity } from "../lib/agent-activity.ts";
import { POLICY_DESCRIPTION, POLICY_LABEL, relativeTime, sessionTitle } from "../lib/format.ts";
import {
	SESSION_PAGE,
	SESSION_PREVIEW,
	sessionListTime,
	sessionWindow,
	sortSessions,
	sortWorkspacesByActivity,
} from "../lib/session-list.ts";
import {
	type ComputerInfo,
	LOCAL_NODE,
	useAppState,
	useCanArchiveSessions,
	useCanManageWorkspace,
	useComputers,
	useStore,
} from "../lib/store.tsx";
import { AgentIcon } from "./AgentIcons.tsx";
import { AnchoredMenu } from "./AnchoredMenu.tsx";
import { useHostStatus } from "./HostPanels.tsx";
import {
	IconArchive,
	IconArchiveRestore,
	IconBroom,
	IconChevronRight,
	IconFolder,
	IconFolderPlus,
	IconMonitor,
	IconMore,
	IconPanelLeft,
	IconPlus,
	IconSettings,
	IconSquarePen,
	IconTrash,
	PierWordmark,
} from "./Icons.tsx";
import { Modal } from "./Modal.tsx";
import { platformName } from "./RemotePanel.tsx";
import { SessionCleanupDialog } from "./SessionCleanup.tsx";

export const SIDEBAR_SHORTCUT = "Ctrl/⌘+B";

/**
 * Header button that brings a collapsed sidebar back. Renders nothing while the sidebar is
 * shown (it has its own collapse button then).
 */
export function SidebarToggle({ floating = false }: { floating?: boolean }) {
	const store = useStore();
	const open = useAppState((s) => s.sidebar);
	if (open) return null;
	const button = (
		<button
			type="button"
			className="chip icon-chip sidebar-open-button"
			title={`显示侧边栏（${SIDEBAR_SHORTCUT}）`}
			aria-label="显示侧边栏"
			onClick={() => store.toggleSidebar(true)}
		>
			<IconPanelLeft size={15} />
		</button>
	);
	return floating ? <div className="home-toolbar left">{button}</div> : button;
}

/**
 * Pick a directory and add it as a workspace on a computer (this one by default, browsing a
 * paired computer's directories when needed).
 */
export function useAddWorkspace(node = LOCAL_NODE): () => Promise<void> {
	const store = useStore();
	return () => store.pickAndAddWorkspace(node);
}

/** Why workspaces cannot be added on a computer right now, if they cannot. */
export function addWorkspaceBlocker(computer: ComputerInfo): string | undefined {
	if (computer.state.revoked) return "已移除这台电脑，需要重新配对";
	if (!computer.online) return computer.local ? "Pier Host 未连接" : "未连接";
	if (!computer.canManage) return "Pier 版本较旧，请在那台电脑上添加";
	return undefined;
}

/** Status line of a computer in menus: platform / address for paired ones, and why it is unusable. */
function computerDetail(computer: ComputerInfo, peers: PeerInfo[]): string {
	const blocker = addWorkspaceBlocker(computer);
	if (computer.local) return blocker ?? "本机";
	const peer = peers.find((p) => p.id === computer.id);
	return (
		blocker ?? [peer?.platform ? platformName(peer.platform) : "", peer?.addresses[0] ?? ""].filter(Boolean).join(" · ")
	);
}

/**
 * Menu entries that add a workspace on one of the computers (this one, or a paired one), plus
 * pairing another computer. `onDone` closes the surrounding menu.
 */
export function AddWorkspaceItems({ onDone }: { onDone: () => void }) {
	const store = useStore();
	const computers = useComputers();
	const peers = useAppState((s) => s.peers);
	return (
		<>
			<div className="dropdown-group-title no-caps">在哪台电脑上添加工作区？</div>
			{computers.map((computer) => {
				const blocked = addWorkspaceBlocker(computer) !== undefined;
				return (
					<button
						type="button"
						key={computer.id}
						className="dropdown-item"
						role="menuitem"
						disabled={blocked}
						onClick={() => {
							onDone();
							void store.pickAndAddWorkspace(computer.id);
						}}
					>
						<span className="node-item-text">
							<span className="node-item-name">
								<IconMonitor size={14} />
								{computer.name}
							</span>
							<span className="muted">{computerDetail(computer, peers)}</span>
						</span>
					</button>
				);
			})}
			<div className="dropdown-separator" />
			<button
				type="button"
				className="dropdown-item"
				role="menuitem"
				onClick={() => {
					onDone();
					store.openAddPeer();
				}}
			>
				<span className="menu-label">
					<IconPlus size={14} />
					添加电脑…
				</span>
			</button>
		</>
	);
}

/**
 * The "add workspace" button of the sidebar: straight to the directory dialog while this is
 * the only computer, else a menu of the computers to add it on.
 */
function AddWorkspaceButton() {
	const store = useStore();
	const hasPeers = useAppState((s) => s.peers.length > 0);
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	return (
		<div className="dropdown">
			<button
				ref={triggerRef}
				type="button"
				className="ghost icon"
				title="添加工作区"
				onClick={() => (hasPeers ? setOpen(!open) : void store.pickAndAddWorkspace())}
			>
				<IconPlus size={14} />
			</button>
			{open ? (
				<AnchoredMenu
					anchor={triggerRef}
					onClose={() => setOpen(false)}
					className="node-menu add-workspace-menu"
					label="添加工作区"
				>
					<AddWorkspaceItems onDone={() => setOpen(false)} />
				</AnchoredMenu>
			) : null}
		</div>
	);
}

interface RunningAgent {
	session: SessionSummary;
	workspace: WorkspaceInfo;
	node: string;
	pending: number;
}

/** Whether two lists show the same agents alike; the store replaces a session when it changes. */
function sameAgents(a: readonly RunningAgent[], b: readonly RunningAgent[]): boolean {
	return (
		a.length === b.length &&
		a.every((x, i) => {
			const y = b[i];
			return (
				y !== undefined &&
				x.session === y.session &&
				x.workspace === y.workspace &&
				x.node === y.node &&
				x.pending === y.pending
			);
		})
	);
}

function RunningAgents() {
	const store = useStore();
	const workspaces = useAppState((s) => s.workspaces);
	const sessions = useAppState((s) => s.sessions);
	const nodes = useAppState((s) => s.nodes);
	const workspaceNodes = useAppState((s) => s.workspaceNodes);
	const selectedSessionId = useAppState((s) => s.selectedSessionId);
	useAppState((s) => s.chatsVersion);
	const expanded = useAppState((s) => s.runningAgentsExpanded);
	const agents = workspaces.flatMap((workspace): RunningAgent[] => {
		const node = workspaceNodes[workspace.id] ?? LOCAL_NODE;
		if (nodes[node]?.connection !== "open") return [];
		return (sessions[workspace.id] ?? []).flatMap((session) => {
			const activity = sessionActivity(store, session);
			return activity.active ? [{ session, workspace, node, pending: activity.pending }] : [];
		});
	});
	// Shown only while something runs (workspace rows carry their own running counts). It eases
	// open and shut; shutting keeps the last agents listed, so the height falls in one smooth step.
	// The last list is state, set again while rendering whenever it changes.
	const [last, setLast] = useState(agents);
	if (agents.length && !sameAgents(agents, last)) setLast(agents);
	const open = agents.length > 0;
	const shown = open ? agents : last;
	const pendingRequests = shown.reduce((total, agent) => total + agent.pending, 0);
	const list = useRef<HTMLDivElement>(null);
	const selectedIndex = agents.findIndex(({ session }) => session.id === selectedSessionId);
	useEffect(() => {
		if (expanded && selectedIndex >= 0) list.current?.children[selectedIndex]?.scrollIntoView({ block: "nearest" });
	}, [expanded, selectedIndex]);
	if (!workspaces.length) return null;
	return (
		<section className={`running-agents${open ? " open" : ""}`} aria-label="运行中的 Agent" inert={!open}>
			<div className="running-agents-body">
				<button
					type="button"
					className={`running-agents-toggle${expanded ? " open" : ""}`}
					onClick={() => store.toggleRunningAgents()}
					aria-expanded={expanded}
					aria-controls="running-agent-list"
				>
					<IconChevronRight size={13} className="running-agents-chevron" />
					<span className="running-agents-label">运行中的 Agent</span>
					{pendingRequests > 0 && !expanded ? (
						<span className="session-waiting">{pendingRequests} 项待处理</span>
					) : null}
					<span className="running-count">
						<span className="badge-dot running" aria-hidden="true" />
						{shown.length}
					</span>
				</button>
				<div ref={list} id="running-agent-list" className="running-agent-list" hidden={!expanded}>
					{shown.map(({ session, workspace, node, pending }) => {
						const runtime = session.runtime ?? DEFAULT_AGENT_RUNTIME;
						const location = node === LOCAL_NODE ? workspace.name : `${workspace.name} · ${store.nodeName(node)}`;
						const details = `${agentRuntimeLabel(runtime)} · ${location}${pending ? ` · ${pending} 个待处理请求` : ""}`;
						const selected = session.id === selectedSessionId;
						return (
							<button
								type="button"
								key={session.id}
								className="running-agent-row"
								aria-current={selected ? "page" : undefined}
								aria-description={details}
								onClick={() => store.selectSession(session)}
								title={`${sessionTitle(session, { full: true })}\n${details}`}
							>
								<span className="running-agent-text">
									<span className="running-agent-title">{sessionTitle(session)}</span>
									<span className="running-agent-location">{location}</span>
								</span>
								{pending > 0 ? <span className="session-waiting">待处理</span> : null}
								<AgentIcon runtime={runtime} size={15} />
							</button>
						);
					})}
				</div>
			</div>
		</section>
	);
}

function SessionItem({
	session,
	selected,
	canArchive,
	online,
}: {
	session: SessionSummary;
	selected: boolean;
	canArchive: boolean;
	online: boolean;
}) {
	const store = useStore();
	useAppState((s) => s.chatsVersion);
	const [confirm, setConfirm] = useState(false);
	const [busy, setBusy] = useState(false);
	const { active, pending } = sessionActivity(store, session);
	const live = online && active;
	const archived = !!session.archived;
	const externalWriter = (store.liveChat(session.id)?.chat.session ?? session).externalWriter;
	const row = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (selected && archived) row.current?.scrollIntoView({ block: "nearest" });
	}, [selected, archived]);
	const runtime = session.runtime ?? DEFAULT_AGENT_RUNTIME;
	const byActivity = useAppState((s) => s.sortSessionsByActivity);
	const time = Date.parse(sessionListTime(session, byActivity));
	const title = sessionTitle(session, { full: true });
	const details = [
		agentRuntimeLabel(runtime),
		!online ? "主机未连接" : pending ? `${pending} 个待处理请求` : active ? "运行中" : "",
		Number.isFinite(time)
			? `${byActivity ? "最近活动" : "创建于"} ${new Date(time).toLocaleString()}（${relativeTime(time)}）`
			: "",
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<div className={`session-item${confirm ? " confirming" : ""}${archived ? " archived" : ""}`}>
			<button
				ref={row}
				type="button"
				className={`session-row${selected ? " selected" : ""}`}
				aria-current={selected ? "page" : undefined}
				aria-description={details}
				title={`${title}\n${details}`}
				onClick={() => store.selectSession(session)}
			>
				<span className={`session-row-agent${live ? " live" : ""}`} aria-hidden="true">
					<AgentIcon runtime={runtime} size={13} />
					{live ? <span className={`badge-dot ${pending ? "attention" : "running"}`} /> : null}
				</span>
				<span className="session-row-title">{title}</span>
				{live && pending > 0 ? <span className="session-waiting">待处理</span> : null}
			</button>
			<span className="session-actions">
				{canArchive && !confirm ? (
					<button
						type="button"
						className="session-action"
						disabled={busy || externalWriter || (runtime === "codex" && live)}
						title={archived ? "取消归档" : "归档会话"}
						aria-label={archived ? "取消归档" : "归档会话"}
						onClick={async () => {
							setBusy(true);
							await store.archiveSession(session, !archived);
							setBusy(false);
						}}
					>
						{archived ? <IconArchiveRestore size={13} /> : <IconArchive size={13} />}
					</button>
				) : null}
				<button
					type="button"
					className={`session-action delete${confirm ? " confirm" : ""}`}
					disabled={busy || externalWriter || (runtime === "codex" && archived)}
					title={confirm ? undefined : runtime === "codex" ? "删除会将会话移到 Codex 归档" : "删除会话"}
					aria-label={confirm ? "确认删除会话" : "删除会话"}
					onBlur={() => setConfirm(false)}
					onMouseLeave={() => setConfirm(false)}
					onClick={async () => {
						if (!confirm) {
							setConfirm(true);
							return;
						}
						setBusy(true);
						const deleted = await store.deleteSession(session, active);
						if (!deleted) {
							setBusy(false);
							setConfirm(false);
						}
					}}
				>
					{confirm ? active ? "中止并删除" : "删除" : <IconTrash size={13} />}
				</button>
			</span>
		</div>
	);
}

type WorkspaceDropPosition = "before" | "after";

interface WorkspaceDrag {
	workspaceId?: string;
	target?: { id: string; position: WorkspaceDropPosition };
	start: (event: DragEvent<HTMLButtonElement>, workspaceId: string) => void;
	over: (event: DragEvent<HTMLDivElement>, workspaceId: string) => void;
	drop: (event: DragEvent<HTMLDivElement>, workspaceId: string) => void;
	end: () => void;
}

/** The header's midpoint chooses the insertion side; expanded sessions move with it. */
function workspaceDropPosition(event: DragEvent<HTMLDivElement>): WorkspaceDropPosition {
	const row = event.currentTarget.firstElementChild?.getBoundingClientRect();
	return row && event.clientY < row.top + row.height / 2 ? "before" : "after";
}

function WorkspaceGroup({
	workspace,
	onSettings,
	drag,
	menuOpen,
	setMenuOpen,
}: {
	workspace: WorkspaceInfo;
	onSettings: () => void;
	drag: WorkspaceDrag;
	menuOpen: boolean;
	setMenuOpen: (open: boolean) => void;
}) {
	const store = useStore();
	// Workspaces of every computer are listed together; paired computers' ones show its name.
	const node = useAppState((s) => s.workspaceNodes[workspace.id] ?? LOCAL_NODE);
	const online = useAppState((s) => s.nodes[node]?.connection === "open");
	const revoked = useAppState((s) => !!s.nodes[node]?.revoked);
	useAppState((s) => s.peers);
	const canManage = useCanManageWorkspace(workspace.id);
	const local = node === LOCAL_NODE;
	const nodeName = store.nodeName(node);
	const expanded = useAppState((s) => !!s.expanded[workspace.id]);
	const sessions = useAppState((s) => s.sessions[workspace.id]);
	const byActivity = useAppState((s) => s.sortSessionsByActivity);
	const sorted = useMemo(() => sessions && sortSessions(sessions, byActivity), [sessions, byActivity]);
	useAppState((s) => s.chatsVersion);
	const activeAgents =
		online && !expanded ? sessions?.map((s) => sessionActivity(store, s)).filter((a) => a.active) : undefined;
	const waiting = activeAgents?.some((agent) => agent.pending > 0);
	const activityLabel = activeAgents?.length
		? `${activeAgents.length} 个活跃会话${waiting ? "，有待处理请求" : ""}`
		: "";
	const selectedSessionId = useAppState((s) => s.selectedSessionId);
	const selectedWorkspaceId = useAppState((s) => s.selectedWorkspaceId);
	const newChat = useAppState((s) => !!s.newChat);
	const canArchive = useCanArchiveSessions(workspace.id);
	const [limit, setLimit] = useState(SESSION_PREVIEW);
	const [archivedLimit, setArchivedLimit] = useState(SESSION_PAGE);
	const [showArchived, setShowArchived] = useState(false);
	const [cleanup, setCleanup] = useState(false);
	const menuButton = useRef<HTMLButtonElement>(null);
	const archiveButton = useRef<HTMLButtonElement>(null);
	const selected = selectedWorkspaceId === workspace.id && !selectedSessionId && !newChat;
	const current = sorted?.filter((s) => !s.archived);
	const selectedIndex = current?.findIndex((s) => s.id === selectedSessionId) ?? -1;
	const list = sessionWindow(current?.length ?? 0, limit, selectedIndex);
	const archived = sorted?.filter((s) => s.archived) ?? [];
	const archivedIndex = archived.findIndex((s) => s.id === selectedSessionId);
	const selectedArchive = archived[archivedIndex]?.id;
	const archivedList = sessionWindow(archived.length, archivedLimit, archivedIndex);
	// A separate Codex Desktop process cannot broadcast Pier list changes.
	const refreshOnFocus = online && expanded && sessions?.some((s) => s.runtime === "codex");
	useEffect(() => {
		if (!refreshOnFocus) return;
		const refresh = () => void store.refreshSessions(workspace.id);
		window.addEventListener("focus", refresh);
		return () => window.removeEventListener("focus", refresh);
	}, [store, workspace.id, refreshOnFocus]);
	useEffect(() => {
		setShowArchived(!!selectedArchive);
	}, [selectedArchive]);
	const canClean = online && canArchive && !!sessions?.length;
	const hasMenu = archived.length > 0 || (online && canManage) || canClean;
	const nodeStatus = online ? "" : revoked ? "已移除配对" : "未连接";
	const location = local ? workspace.path : `${nodeName}${nodeStatus ? `（${nodeStatus}）` : ""} · ${workspace.path}`;
	function openArchive() {
		setMenuOpen(false);
		if (!expanded) store.toggleExpanded(workspace.id);
		setShowArchived(true);
		requestAnimationFrame(() => archiveButton.current?.focus());
	}
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: Drop target for the group; its name button also supports Alt+ArrowUp/Down.
		<div
			className={`workspace-group${drag.workspaceId === workspace.id ? " dragging" : ""}`}
			data-drop-position={drag.target?.id === workspace.id ? drag.target.position : undefined}
			onDragOver={(event) => drag.over(event, workspace.id)}
			onDrop={(event) => drag.drop(event, workspace.id)}
		>
			<div className={`workspace-row${selected ? " selected" : ""}${online ? "" : " offline"}`}>
				<button
					type="button"
					className={`chevron-button${expanded ? " open" : ""}`}
					onClick={() => store.toggleExpanded(workspace.id)}
					title={expanded ? "收起" : "展开"}
					aria-label={`${expanded ? "收起" : "展开"}「${workspace.name}」`}
					aria-expanded={expanded}
				>
					<IconChevronRight size={14} />
				</button>
				<button
					type="button"
					className="workspace-name"
					aria-current={selected ? "page" : undefined}
					title={`${workspace.name}\n${location}\n${activityLabel ? `${activityLabel}\n` : ""}工具审批：${POLICY_LABEL[workspace.policy]}\n${
						byActivity ? "按最近活动排序（设置 → 常规 → 侧边栏排序）" : "拖动调整顺序 · Alt+↑/↓"
					}`}
					// Sorted by activity, the order is not the user's to change (theirs comes back when it is off).
					draggable={!byActivity}
					onDragStart={(event) => drag.start(event, workspace.id)}
					onDragEnd={drag.end}
					aria-keyshortcuts={byActivity ? undefined : "Alt+ArrowUp Alt+ArrowDown"}
					onKeyDown={(event) => {
						if (byActivity || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
						event.preventDefault();
						const workspaces = store.getState().workspaces;
						const up = event.key === "ArrowUp";
						const target = workspaces[workspaces.findIndex((w) => w.id === workspace.id) + (up ? -1 : 1)];
						if (target) store.moveWorkspace(workspace.id, target.id, up ? "before" : "after");
					}}
					onClick={() => store.selectWorkspace(workspace.id)}
				>
					<IconFolder size={15} className="workspace-icon" />
					<span className="workspace-label">{workspace.name}</span>
					{local ? null : (
						<span className="workspace-node">
							<IconMonitor size={11} />
							<span className="workspace-node-name">{nodeName}</span>
							{nodeStatus ? <span className="workspace-node-status">{nodeStatus}</span> : null}
						</span>
					)}
				</button>
				{activeAgents?.length ? (
					<span className="running-count workspace-running-count" role="img" aria-label={activityLabel}>
						<span className={`badge-dot ${waiting ? "attention" : "running"}`} aria-hidden="true" />
						{activeAgents.length}
					</span>
				) : null}
				<button
					type="button"
					className="ghost icon workspace-new-chat"
					title={`在「${workspace.name}」中新建会话`}
					aria-label={`在「${workspace.name}」中新建会话`}
					onClick={() => store.startNewChat(workspace.id)}
				>
					<IconPlus size={15} />
				</button>
				{hasMenu ? (
					<button
						ref={menuButton}
						type="button"
						className="ghost icon workspace-more"
						title="工作区菜单"
						aria-label={`「${workspace.name}」工作区菜单`}
						aria-haspopup="menu"
						aria-expanded={menuOpen}
						onClick={() => setMenuOpen(!menuOpen)}
					>
						<IconMore size={15} />
					</button>
				) : null}
				{hasMenu && menuOpen ? (
					<AnchoredMenu anchor={menuButton} label={`${workspace.name} 工作区菜单`} onClose={() => setMenuOpen(false)}>
						{archived.length > 0 ? (
							<button type="button" className="dropdown-item" role="menuitem" onClick={openArchive}>
								<span className="menu-label">
									<IconArchive size={14} />
									已归档会话
								</span>
								<span className="muted">{archived.length}</span>
							</button>
						) : null}
						{online && canManage ? (
							<button
								type="button"
								className="dropdown-item"
								role="menuitem"
								onClick={() => {
									setMenuOpen(false);
									onSettings();
								}}
							>
								<span className="menu-label">
									<IconSettings size={14} />
									工作区设置
								</span>
								<span className="muted">{POLICY_LABEL[workspace.policy]}</span>
							</button>
						) : null}
						{canClean ? (
							<button
								type="button"
								className="dropdown-item"
								role="menuitem"
								onClick={() => {
									setMenuOpen(false);
									setCleanup(true);
								}}
							>
								<span className="menu-label">
									<IconBroom size={14} />
									清理会话…
								</span>
							</button>
						) : null}
					</AnchoredMenu>
				) : null}
			</div>
			{expanded ? (
				<div className="session-list">
					{!sessions ? (
						<div className="session-empty">{online || local ? "加载中…" : `${nodeName} 未连接，连接后显示会话`}</div>
					) : null}
					{sessions && !sessions.length ? <div className="session-empty">还没有会话</div> : null}
					{current?.slice(0, list.shown).map((session) => (
						<SessionItem
							key={session.id}
							session={session}
							selected={session.id === selectedSessionId}
							canArchive={canArchive}
							online={online}
						/>
					))}
					{list.more ? (
						<button type="button" className="session-more" onClick={() => setLimit(list.shown + SESSION_PAGE)}>
							显示更多（还有 {list.more} 个）
						</button>
					) : null}
					{list.collapsible ? (
						<button type="button" className="session-more" onClick={() => setLimit(SESSION_PREVIEW)}>
							收起
						</button>
					) : null}
					{archived.length > 0 && (showArchived || !current?.length) ? (
						<>
							<button
								ref={archiveButton}
								type="button"
								className={`session-archived-toggle${showArchived ? " open" : ""}`}
								onClick={() => {
									if (showArchived && current?.length) menuButton.current?.focus();
									setShowArchived(!showArchived);
								}}
								aria-expanded={showArchived}
							>
								<IconChevronRight size={12} />
								<span>已归档会话 · {archived.length}</span>
							</button>
							{showArchived ? (
								<div className="session-archived-list">
									{archived.slice(0, archivedList.shown).map((session) => (
										<SessionItem
											key={session.id}
											session={session}
											selected={session.id === selectedSessionId}
											canArchive={canArchive}
											online={online}
										/>
									))}
									{archivedList.more ? (
										<button
											type="button"
											className="session-more"
											onClick={() => setArchivedLimit(archivedList.shown + SESSION_PAGE)}
										>
											显示更多（还有 {archivedList.more} 个）
										</button>
									) : null}
								</div>
							) : null}
						</>
					) : null}
				</div>
			) : null}
			{cleanup ? <SessionCleanupDialog workspace={workspace} onClose={() => setCleanup(false)} /> : null}
		</div>
	);
}

export function WorkspaceSettings({ workspace, onClose }: { workspace: WorkspaceInfo; onClose: () => void }) {
	const store = useStore();
	const [confirmRemove, setConfirmRemove] = useState(false);
	const node = useAppState((s) => s.workspaceNodes[workspace.id] ?? LOCAL_NODE);
	return (
		<Modal title={`工作区设置 · ${workspace.name}`} onClose={onClose}>
			<div className="field">
				<div className="field-label">目录</div>
				<code className="path">{workspace.path}</code>
				{node === LOCAL_NODE ? null : (
					<div className="muted small">在 {store.nodeName(node)} 上，Agent 在那台电脑上运行</div>
				)}
			</div>
			<div className="field">
				<div className="field-label">工具审批策略</div>
				{(["ask", "smart", "auto"] as ApprovalPolicy[]).map((policy) => (
					<label key={policy} className={`policy-option${workspace.policy === policy ? " selected" : ""}`}>
						<input
							type="radio"
							name="policy"
							checked={workspace.policy === policy}
							onChange={() => void store.setPolicy(workspace.id, policy)}
						/>
						<div>
							<div className="policy-title">
								{POLICY_LABEL[policy]}
								{policy === "smart" ? <span className="muted">（默认）</span> : null}
							</div>
							<div className={`muted${policy === "auto" ? " warning-text" : ""}`}>{POLICY_DESCRIPTION[policy]}</div>
						</div>
					</label>
				))}
				<p className="muted small">
					危险命令（rm -r、sudo、git push --force 等）在“逐项审批”和“智能”策略下总是需要批准。
				</p>
			</div>
			<div className="modal-actions spread">
				<button
					type="button"
					className="danger"
					onClick={() => {
						if (!confirmRemove) {
							setConfirmRemove(true);
							return;
						}
						onClose();
						void store.removeWorkspace(workspace.id);
					}}
				>
					{confirmRemove ? "再次点击确认移除（不会删除任何文件）" : "从 Pier 移除工作区"}
				</button>
				<button type="button" className="primary" onClick={onClose}>
					完成
				</button>
			</div>
		</Modal>
	);
}

export function Sidebar({ open = true }: { open?: boolean }) {
	const store = useStore();
	const workspaces = useAppState((s) => s.workspaces);
	const addWorkspace = useAddWorkspace();
	const [settingsFor, setSettingsFor] = useState<string | undefined>();
	const [menuFor, setMenuFor] = useState<string>();
	const [draggingWorkspace, setDraggingWorkspace] = useState<string>();
	const [dropTarget, setDropTarget] = useState<WorkspaceDrag["target"]>();
	const endDrag = () => {
		setDraggingWorkspace(undefined);
		setDropTarget(undefined);
	};
	const drag: WorkspaceDrag = {
		workspaceId: draggingWorkspace,
		target: dropTarget,
		start: (event, workspaceId) => {
			event.dataTransfer.effectAllowed = "move";
			event.dataTransfer.setData("application/x-pier-workspace", workspaceId);
			setDraggingWorkspace(workspaceId);
		},
		over: (event, id) => {
			if (!draggingWorkspace) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "move";
			const position = workspaceDropPosition(event);
			setDropTarget((target) =>
				id === draggingWorkspace
					? undefined
					: target?.id === id && target.position === position
						? target
						: { id, position },
			);
		},
		drop: (event, id) => {
			if (!draggingWorkspace) return;
			event.preventDefault();
			store.moveWorkspace(draggingWorkspace, id, workspaceDropPosition(event));
			endDrag();
		},
		end: endDrag,
	};
	// The source can disappear when another device removes a workspace during the drag.
	useEffect(() => {
		if (draggingWorkspace && !workspaces.some((workspace) => workspace.id === draggingWorkspace)) {
			setDraggingWorkspace(undefined);
			setDropTarget(undefined);
		}
	}, [draggingWorkspace, workspaces]);
	const settingsWorkspace = workspaces.find((w) => w.id === settingsFor);
	// Sorted by activity, workspaces follow their sessions (read only then, as they change often).
	const activitySessions = useAppState((s) => (s.sortSessionsByActivity ? s.sessions : undefined));
	const listed = useMemo(
		() => (activitySessions ? sortWorkspacesByActivity(workspaces, activitySessions) : workspaces),
		[workspaces, activitySessions],
	);
	// Collapsing the sidebar dismisses its workspace-settings dialog instead of hiding it.
	useEffect(() => {
		if (!open) {
			setSettingsFor(undefined);
			setMenuFor(undefined);
			setDraggingWorkspace(undefined);
			setDropTarget(undefined);
		}
	}, [open]);
	const newChat = useAppState((s) => !!s.newChat);
	const status = useHostStatus();
	const online = status.online;

	return (
		<aside id="workspace-sidebar" className="sidebar">
			<div className="brand">
				<PierWordmark height={26} className="brand-name" />
				<button
					type="button"
					className="ghost icon sidebar-collapse"
					title={`收起侧边栏（${SIDEBAR_SHORTCUT}）`}
					aria-label="收起侧边栏"
					onClick={() => store.toggleSidebar(false)}
				>
					<IconPanelLeft size={16} />
				</button>
			</div>
			<div className="sidebar-actions">
				<button
					type="button"
					className={`new-session-button${newChat ? " selected" : ""}`}
					disabled={!online}
					title="新建会话：选择工作区后发送第一条消息"
					onClick={() => store.startNewChat()}
				>
					<IconSquarePen size={17} />
					<span>新建会话</span>
				</button>
			</div>
			<RunningAgents />
			<div className="sidebar-section-title">
				<span>工作区</span>
				{online ? <AddWorkspaceButton /> : null}
			</div>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: Drag-leave only clears the visual insertion marker. */}
			<div
				className="workspace-list"
				onDragLeave={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(undefined);
				}}
			>
				{listed.map((workspace) => (
					<WorkspaceGroup
						key={workspace.id}
						workspace={workspace}
						onSettings={() => setSettingsFor(workspace.id)}
						menuOpen={open && menuFor === workspace.id}
						setMenuOpen={(show) => setMenuFor(show ? workspace.id : undefined)}
						drag={drag}
					/>
				))}
				{online && !workspaces.length ? (
					<button type="button" className="add-first" onClick={() => void addWorkspace()}>
						<IconFolderPlus size={16} />
						添加第一个工作区
					</button>
				) : null}
			</div>
			{settingsWorkspace ? (
				<WorkspaceSettings workspace={settingsWorkspace} onClose={() => setSettingsFor(undefined)} />
			) : null}
		</aside>
	);
}
