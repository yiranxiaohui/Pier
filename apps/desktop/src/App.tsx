import type { WorkspaceInfo } from "@pier/protocol";
import { type CSSProperties, useEffect } from "react";
import { AgentStudioPage } from "./components/AgentStudio.tsx";
import { DirectoryPicker } from "./components/DirectoryPicker.tsx";
import { Welcome, WorkspaceHome } from "./components/Home.tsx";
import { HostHub } from "./components/HostHub.tsx";
import { HostBanner } from "./components/HostPanels.tsx";
import { IconAlert, IconInfo, IconMessage, IconX } from "./components/Icons.tsx";
import { ImageStudioPage } from "./components/ImageStudio.tsx";
import { AuthDialog } from "./components/ModelsPanel.tsx";
import { NavigationRail } from "./components/NavigationRail.tsx";
import { NewChatView } from "./components/NewChat.tsx";
import { AddPeerDialog, PairingRequestDialog } from "./components/RemotePanel.tsx";
import { ScheduledTasksPage } from "./components/ScheduledTasks.tsx";
import { SessionView } from "./components/SessionView.tsx";
import { SettingsPage } from "./components/Settings.tsx";
import { Sidebar, SidebarToggle } from "./components/Sidebar.tsx";
import { SidebarResizeHandle } from "./components/SidebarResizeHandle.tsx";
import { SidePanel } from "./components/SidePanel.tsx";
import { StatusBar } from "./components/StatusBar.tsx";
import { TitleBar } from "./components/TitleBar.tsx";
import { UsagePage } from "./components/UsagePage.tsx";
import { CloudQuotaContext, useAccountQuota } from "./lib/account-quota.ts";
import { useCanOpenTerminal } from "./lib/remote-terminals.ts";
import { isRightPanelViewShown, LOCAL_NODE, NEW_CHAT_DRAFT, useAppState, useStore } from "./lib/store.tsx";
import { terminals, useTerminals, workspaceTerminals } from "./lib/terminals.ts";

function Toasts() {
	const store = useStore();
	const toasts = useAppState((s) => s.toasts);
	if (!toasts.length) return null;
	return (
		<div className="toasts">
			{toasts.map((toast) => (
				<div key={toast.id} className={`toast ${toast.level}`}>
					<span className="toast-icon">
						{toast.level === "info" ? <IconInfo size={16} /> : <IconAlert size={16} />}
					</span>
					<span className="toast-text">{toast.message}</span>
					<button type="button" className="ghost icon" title="关闭" onClick={() => store.dismissToast(toast.id)}>
						<IconX size={14} />
					</button>
				</div>
			))}
		</div>
	);
}

function Main() {
	const store = useStore();
	const selectedSessionId = useAppState((s) => s.selectedSessionId);
	const selectedWorkspaceId = useAppState((s) => s.selectedWorkspaceId);
	const workspaces = useAppState((s) => s.workspaces);
	const workspacesLoaded = useAppState((s) => s.workspacesLoaded);
	const newChat = useAppState((s) => s.newChat);
	useAppState((s) => s.sessions);
	const session = store.findSession(selectedSessionId);

	if (session) return <SessionView key={session.id} session={session} />;
	if (!workspacesLoaded) {
		return (
			<div className="placeholder center">
				<SidebarToggle floating />
			</div>
		);
	}
	if (newChat) return <NewChatView workspaceId={newChat.workspaceId} />;
	if (!workspaces.length) return <Welcome />;
	if (selectedWorkspaceId) return <WorkspaceHome workspaceId={selectedWorkspaceId} />;
	return (
		<div className="placeholder center">
			<SidebarToggle floating />
			<div className="empty-state">
				<div className="empty-icon">
					<IconMessage size={24} />
				</div>
				<div>选择左侧的工作区或会话</div>
			</div>
		</div>
	);
}

/**
 * The workspace on screen (`PierStore.screenWorkspaceId`, mirroring `Main`). `composerKey` is
 * the draft key of the composer on screen, if any.
 */
function useScreenWorkspace(): { workspace?: WorkspaceInfo; composerKey?: string } {
	const store = useStore();
	const selectedSessionId = useAppState((s) => s.selectedSessionId);
	useAppState((s) => s.selectedWorkspaceId);
	const newChat = useAppState((s) => s.newChat);
	const workspaces = useAppState((s) => s.workspaces);
	useAppState((s) => s.sessions);
	const session = store.findSession(selectedSessionId);
	const workspaceId = store.screenWorkspaceId();
	const composerKey = session ? session.id : newChat ? NEW_CHAT_DRAFT : undefined;
	const workspace = workspaces.find((w) => w.id === workspaceId);
	return { ...(workspace ? { workspace } : {}), ...(composerKey ? { composerKey } : {}) };
}

export function App() {
	const quota = useAccountQuota();
	return (
		<CloudQuotaContext value={quota}>
			<AppWindow />
		</CloudQuotaContext>
	);
}

function AppWindow() {
	const store = useStore();
	const settings = useAppState((s) => s.settings);
	const scheduled = useAppState((s) => s.scheduledTasksOpen);
	const hosts = useAppState((s) => s.hostHubOpen);
	const usage = useAppState((s) => s.usageOpen);
	const studio = useAppState((s) => s.studioOpen);
	const images = useAppState((s) => s.imageStudioOpen);
	const sidebar = useAppState((s) => s.sidebar);
	const sidebarWidth = useAppState((s) => s.sidebarWidth);
	const screen = useScreenWorkspace();
	const screenWorkspace = screen.workspace;
	// Terminals run on the computer of the workspace they were opened for; the right-hand
	// panel's terminal tab shows those of the workspace on screen.
	const hasTerminals = useTerminals((s) => workspaceTerminals(s, screenWorkspace?.id).length > 0);
	const canOpenTerminal = useCanOpenTerminal(screenWorkspace);
	// A subagent's conversation belongs to its session: leave it when another one is shown.
	const subagentSession = useAppState((s) => s.subagentView?.sessionId);
	useEffect(() => {
		if (subagentSession && subagentSession !== screen.composerKey) store.closeSubagent();
	}, [store, subagentSession, screen.composerKey]);
	// The right-hand panel (SidePanel) is the window body's last column, outside this screen.
	const columns = ["auto", "minmax(0, 1fr)"];

	// Ctrl/⌘+Shift+E and Ctrl/⌘+Shift+G open (or hide) the file and source control views, as in editors; Ctrl/⌘+B the sidebar;
	// Ctrl+` the terminal tab (Ctrl on macOS too, as in editors: ⌘+` cycles windows there).
	useEffect(() => {
		if (settings || scheduled || hosts || usage || studio || images) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === "`") {
				// The right-hand panel, and so its terminal tab, belongs to a workspace on screen.
				if (!screenWorkspace || (!hasTerminals && !canOpenTerminal)) return;
				e.preventDefault();
				terminals.toggle({ workspace: screenWorkspace });
				return;
			}
			if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
			const key = e.key.toLowerCase();
			if (e.shiftKey && (key === "e" || key === "g")) {
				e.preventDefault();
				const tab = key === "g" ? "git" : "files";
				if (isRightPanelViewShown(store.getState(), tab)) store.toggleFilesPanel(false);
				else store.showRightPanel(tab);
			} else if (!e.shiftKey && key === "b") {
				e.preventDefault();
				store.toggleSidebar();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [store, settings, scheduled, hosts, usage, studio, images, screenWorkspace, hasTerminals, canOpenTerminal]);

	return (
		<div className="window">
			<TitleBar />
			<div className="window-body">
				<NavigationRail />
				{/* Preserve the draft and any in-flight generation while visiting other pages. */}
				<ImageStudioPage active={images} composerKey={screen.composerKey} footer={<StatusBar />} />
				{images ? null : hosts ? (
					<HostHub footer={<StatusBar />} />
				) : scheduled ? (
					<ScheduledTasksPage footer={<StatusBar />} />
				) : usage ? (
					<UsagePage footer={<StatusBar />} />
				) : studio ? (
					<AgentStudioPage footer={<StatusBar />} />
				) : settings ? (
					<SettingsPage section={settings} footer={<StatusBar />} />
				) : (
					<div
						className={`app with-side-panel${sidebar ? "" : " no-sidebar"}`}
						style={{ gridTemplateColumns: columns.join(" "), "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}
					>
						<div className={`sidebar-shell${sidebar ? "" : " collapsed"}`} inert={!sidebar}>
							<Sidebar open={sidebar} />
							{sidebar ? <SidebarResizeHandle /> : null}
						</div>
						<main className="main">
							<HostBanner scope="node" onShowLogs={() => store.openSettings("logs", LOCAL_NODE)} />
							<div className="main-body">
								<Main />
							</div>
						</main>
						<StatusBar />
					</div>
				)}
				<SidePanel hidden={!!settings || scheduled || hosts || usage || studio || images} {...screen} />
			</div>
			<Toasts />
			<AuthDialog />
			<PairingRequestDialog />
			<AddPeerDialog />
			<DirectoryPicker />
		</div>
	);
}
