import type { ChatController } from "@pier/chat-state";
import {
	type AssistantMessage,
	agentRuntimeLabel,
	type ChatState,
	type ContextBudget,
	contextBudget,
	sessionUsage,
	userText,
} from "@pier/chat-state";
import { handoffDisplayText, type SessionContextInfo, type SessionSummary } from "@pier/protocol";
import { type ReactNode, useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import { autoSession, isAccountRuntime, policyKey, readPolicy } from "../lib/account-routing.ts";
import { formatCost, formatPercent, formatTokens, RUN_STATE_LABEL, sessionTitle } from "../lib/format.ts";
import {
	estimatedOutput,
	hasStreamingOutput,
	OUTPUT_SAMPLE_MS,
	OutputRateWindow,
	outputRateFallback,
} from "../lib/output-rate.ts";
import { nativeAccountSection } from "../lib/settings-target.ts";
import { LOCAL_NODE, useAppState, useChatView, useStore } from "../lib/store.tsx";
import { ActiveAccount } from "./ActiveAccount.tsx";
import { BrowserButton } from "./BrowserPanel.tsx";
import { Composer } from "./Composer.tsx";
import { ContextLimitControl } from "./ContextLimit.tsx";
import { FileRefText } from "./FileRefText.tsx";
import { FilesPanelToggle } from "./FilesPanel.tsx";
import {
	IconActivity,
	IconAlert,
	IconArrowDown,
	IconArrowUp,
	IconDatabaseZap,
	IconFolder,
	IconInfo,
	IconLoader,
	IconRefresh,
	IconX,
} from "./Icons.tsx";
import { useAgentRuntimes } from "./NewChatSlashMenu.ts";
import { PendingRequests } from "./PendingRequests.tsx";
import { SessionMenu } from "./SessionControls.tsx";
import { SidebarToggle } from "./Sidebar.tsx";
import { TerminalToggle } from "./TerminalPanel.tsx";
import { type EditMessage, Transcript } from "./Transcript.tsx";

function firstUserText(chat: ChatState): string {
	// Without the start of a long transcript (1.85), the first message held is not the session's first.
	const first = chat.omittedMessages ? undefined : chat.messages.find((m) => m.role === "user");
	return first ? handoffDisplayText(userText((first as { content: unknown }).content)) : "";
}

function Title({ chat, fallback }: { chat: ChatState; fallback: SessionSummary }) {
	const store = useStore();
	const session = chat.session ?? fallback;
	const [editing, setEditing] = useState(false);
	const [value, setValue] = useState("");
	if (editing) {
		return (
			<form
				className="title-form"
				onSubmit={(e) => {
					e.preventDefault();
					setEditing(false);
					const name = value.trim();
					if (name && name !== session.name) void store.renameSession(session, name);
				}}
			>
				<input
					// biome-ignore lint/a11y/noAutofocus: entering rename mode.
					autoFocus
					value={value}
					maxLength={200}
					onChange={(e) => setValue(e.target.value)}
					onBlur={() => setEditing(false)}
					onKeyDown={(e) => {
						if (e.key === "Escape") setEditing(false);
					}}
				/>
			</form>
		);
	}
	const titleSource = {
		name: session.name ?? fallback.name,
		firstMessage: session.firstMessage || firstUserText(chat) || fallback.firstMessage,
	};
	if (session.externalWriter || (fallback.runtime === "codex" && fallback.archived))
		return <span className="session-title">{sessionTitle(titleSource)}</span>;
	return (
		<button
			type="button"
			className="session-title"
			title={`${sessionTitle(titleSource, { full: true })}\n点击重命名`}
			onClick={() => {
				setValue(session.name ?? "");
				setEditing(true);
			}}
		>
			{sessionTitle(titleSource)}
		</button>
	);
}

/** A paid fallback remains visible after the initial switch notification disappears. */
function ApiFallbackNotice({ session }: { session: SessionSummary }) {
	const store = useStore();
	const node = store.nodeOf(session.workspaceId);
	const hostId = useAppState((s) => s.nodes[node]?.hostInfo?.hostId);
	const runtime = session.runtime;
	const key = hostId && isAccountRuntime(runtime) ? policyKey(hostId, runtime) : undefined;
	const api = useMemo(() => (key ? autoSession(key, session.id)?.api : undefined), [key, session.id]);
	if (!key || !api || !isAccountRuntime(runtime)) return null;
	const policy = readPolicy(key);
	return (
		<div className="banner info">
			<IconInfo size={15} />
			<span>
				{policy?.api === api
					? "已自动切换至备用 API，按量计费。可在输入框旁切回订阅账号。"
					: "此会话的备用 API 已停用，请切换账号或重新确认策略。"}
			</span>
			<div className="banner-actions">
				<button type="button" onClick={() => store.openSettings(nativeAccountSection(runtime), node)}>
					账号管理
				</button>
			</div>
		</div>
	);
}

function Banners({ chat }: { chat: ChatState }) {
	const store = useStore();
	const session = chat.session;
	// The sidebar list is refreshed after `session.rewind`, which may bring the record back (1.81).
	const pendingHandoff = useAppState((s) =>
		session
			? (s.sessions[session.workspaceId]?.find((x) => x.id === session.id)?.pendingHandoff ?? session.pendingHandoff)
			: undefined,
	);
	const canHandOff = chat.capabilities?.handoff === true && !!session && chat.runState === "idle";
	return (
		<>
			{session && !session.accountId && isAccountRuntime(session.runtime) ? (
				<ApiFallbackNotice session={session} />
			) : null}
			{pendingHandoff &&
			pendingHandoff.mode !== "native" &&
			!chat.omittedMessages &&
			!chat.messages.some((m) => m.role === "user") ? (
				<div className="banner info">
					<IconRefresh size={15} />
					<span>
						接续 {agentRuntimeLabel(pendingHandoff.runtime)} 的会话「{pendingHandoff.title || "未命名会话"}
						」：发送的第一条消息会带上它的交接记录。
					</span>
					{session && pendingHandoff.sessionId ? (
						<div className="banner-actions">
							<button
								type="button"
								title="不切换了：回到原会话，删除这个还没有内容的会话"
								onClick={() =>
									void store.switchAgent(
										store.findSession(session.id) ?? session,
										pendingHandoff.runtime,
										store.draft(session.id),
									)
								}
							>
								返回原会话
							</button>
						</div>
					) : null}
				</div>
			) : null}
			{chat.retry ? (
				<div className="banner warning">
					<IconLoader size={15} className="spin" />
					正在重试（{chat.retry.attempt}/{chat.retry.maxAttempts}）：{chat.retry.errorMessage}
				</div>
			) : null}
			{chat.compacting ? (
				<div className="banner info">
					<IconLoader size={15} className="spin" />
					正在压缩上下文…
				</div>
			) : null}
			{chat.errorMessage && chat.runState === "idle" ? (
				<div className="banner error">
					<IconAlert size={15} />
					<span>上一次运行出错：{chat.errorMessage}</span>
					{canHandOff && session ? (
						<div className="banner-actions">
							<button
								type="button"
								title="把这个会话的记录交给另一个 Agent，在新会话中继续"
								onClick={() => store.openAgentMenu(session.id)}
							>
								用其他 Agent 继续
							</button>
						</div>
					) : null}
				</div>
			) : null}
			{chat.closed ? (
				<div className="banner warning">
					<IconInfo size={15} />
					{chat.closed === "host_shutdown"
						? "Pier Host 已停止，会话已关闭。"
						: chat.closed === "deleted"
							? "会话已被删除。"
							: "会话已关闭。"}
				</div>
			) : null}
		</>
	);
}

function Notices({ chat, controller }: { chat: ChatState; controller: ChatController }) {
	if (!chat.notices.length) return null;
	return (
		<div className="notices">
			{chat.notices.slice(-3).map((notice) => (
				<div key={notice.id} className={`notice ${notice.level}`}>
					{notice.level === "info" ? <IconInfo size={14} /> : <IconAlert size={14} />}
					<span>
						{notice.kind === "extension"
							? `扩展出错（${notice.source ?? "未知"}）：`
							: notice.kind === "compaction"
								? "压缩失败："
								: ""}
						{notice.message}
					</span>
					<button type="button" className="ghost icon" title="关闭" onClick={() => controller.dismissNotice(notice.id)}>
						<IconX size={13} />
					</button>
				</div>
			))}
		</div>
	);
}

function Widgets({ chat, placement }: { chat: ChatState; placement: "aboveEditor" | "belowEditor" }) {
	const widgets = Object.entries(chat.widgets).filter(([, w]) => (w.placement ?? "aboveEditor") === placement);
	if (!widgets.length) return null;
	return (
		<div className="widgets">
			{widgets.map(([key, widget]) => (
				<pre key={key} className="widget">
					{widget.lines.join("\n")}
				</pre>
			))}
		</div>
	);
}

function Queue({ chat, workspaceId }: { chat: ChatState; workspaceId: string }) {
	const { steering, followUp } = chat.queue;
	if (!steering.length && !followUp.length) return null;
	return (
		<div className="queue">
			{steering.map((text, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: queue entries are positional.
				<div key={`s${i}`} className="queue-item">
					<span className="badge">引导</span>
					<FileRefText text={text} workspaceId={workspaceId} />
				</div>
			))}
			{followUp.map((text, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: queue entries are positional.
				<div key={`f${i}`} className="queue-item">
					<span className="badge">排队</span>
					<FileRefText text={text} workspaceId={workspaceId} />
				</div>
			))}
		</div>
	);
}

function contextUsageTitle(info: SessionContextInfo | undefined, context: ContextBudget): string {
	const { share } = context;
	const used = share === undefined ? "" : share < 0.01 ? "，已用不到 1%" : `，已用 ${Math.round(share * 100)}%`;
	const lines = [context.used ? `最近一次请求的上下文大小${used}` : "还没有回复，回复后显示上下文大小"];
	if (info?.requestedContextWindow !== undefined)
		lines.push(`请求的模型窗口：${formatTokens(info.requestedContextWindow)}`);
	if (context.limit !== undefined) lines.push(`上下文上限：${formatTokens(context.limit)}（本会话设置）`);
	lines.push(context.window ? `模型窗口：${formatTokens(context.window)}` : "模型窗口：运行时未报告");
	if (!info) {
		lines.push("自动压缩：运行时未报告阈值");
	} else if (info.autoCompaction === "disabled") {
		lines.push("自动压缩：已关闭");
	} else if (info.autoCompaction === "runtime") {
		lines.push("自动压缩：由运行时决定");
	} else if (info.compactionThreshold !== undefined) {
		lines.push(`自动压缩：达到 ${formatTokens(info.compactionThreshold)} 时触发`);
	}
	if (info?.reserveTokens !== undefined) lines.push(`回复预留：${formatTokens(info.reserveTokens)}`);
	if (info?.keepRecentTokens !== undefined) lines.push(`压缩后保留最近内容：${formatTokens(info.keepRecentTokens)}`);
	return lines.join("\n");
}

/** The least of the ring a used context fills, so the first tokens of a large window show. */
const CONTEXT_RING_MIN = 0.06;

/**
 * How full the context window is: a ring that fills clockwise from the top, an empty track while the
 * share is unknown. It fills by the square root of the share, so every reply moves it on even in a
 * window of a million tokens; amber past half and red past 80% of the real share.
 */
function ContextRing({ share }: { share: number | undefined }) {
	const circumference = 2 * Math.PI * 5;
	const real = Math.min(1, share ?? 0);
	const level = real >= 0.8 ? " high" : real >= 0.5 ? " mid" : "";
	const fill = real > 0 ? Math.max(CONTEXT_RING_MIN, Math.sqrt(real)) : 0;
	return (
		<svg className={`context-ring${level}`} width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
			<circle cx="7" cy="7" r="5" />
			{fill ? (
				<circle
					cx="7"
					cy="7"
					r="5"
					strokeDasharray={`${fill * circumference} ${circumference}`}
					transform="rotate(-90 7 7)"
				/>
			) : null}
		</svg>
	);
}

/** Sample only new content while this reply is on screen, even when joining a remote session mid-stream. */
function StreamingRate({ message, fallback }: { message: AssistantMessage; fallback: ReactNode }) {
	const sample = useEffectEvent(() => estimatedOutput(message));
	const [label, setLabel] = useState<string>();
	useEffect(() => {
		const rate = new OutputRateWindow();
		rate.sample(sample(), performance.now());
		const timer = setInterval(() => {
			setLabel(rate.sample(sample(), performance.now()));
		}, OUTPUT_SAMPLE_MS);
		return () => clearInterval(timer);
	}, []);
	if (!label) return fallback;
	return (
		<span title="根据最近 3 秒收到的正文、思考和工具参数估算生成速度">
			<IconActivity size={11} />
			{label}
		</span>
	);
}

function OutputRate({ chat }: { chat: ChatState }) {
	const rate = outputRateFallback(chat);
	const fallback = rate ? (
		<span title={rate.title}>
			<IconActivity size={11} />
			{rate.label}
		</span>
	) : null;
	if (!chat.streaming || chat.runState !== "streaming" || !hasStreamingOutput(chat.streaming)) return fallback;
	return (
		<StreamingRate key={`${chat.sessionId}:${chat.streaming.timestamp}`} message={chat.streaming} fallback={fallback} />
	);
}

function StatusBar({ chat, controller }: { chat: ChatState; controller: ChatController }) {
	const usage = sessionUsage(chat);
	const context = contextBudget(chat, usage);
	return (
		<div className="status-bar">
			<span className={`run-state ${chat.runState}`}>
				<span className="run-dot" />
				{chat.session?.externalWriter ? "只读" : RUN_STATE_LABEL[chat.runState]}
			</span>
			{Object.entries(chat.statuses).map(([key, text]) => (
				<span key={key} className="ext-status">
					{text}
				</span>
			))}
			<span className="spacer" />
			<span className="status-usage">
				{/* Always there, so it does not come and go: before the first reply, or when the runtime
				    reports no window (Claude Code models without [1m]), the ring stays empty. */}
				<ContextLimitControl chat={chat} controller={controller} title={contextUsageTitle(chat.contextInfo, context)}>
					<ContextRing share={context.share} />
					{context.used ? formatTokens(context.used) : "—"}
					{context.budget ? ` / ${formatTokens(context.budget)}` : ""}
				</ContextLimitControl>
				{usage.input || usage.output ? (
					<span
						className="usage-tokens"
						title={`本会话累计：输入 ${formatTokens(usage.input)}，输出 ${formatTokens(usage.output)}${usage.cost ? `，费用 ${formatCost(usage.cost)}` : ""}`}
					>
						<span>
							<IconArrowUp size={11} />
							{formatTokens(usage.input)}
						</span>
						<span>
							<IconArrowDown size={11} />
							{formatTokens(usage.output)}
						</span>
						{usage.cost ? <span>{formatCost(usage.cost)}</span> : null}
					</span>
				) : null}
				<OutputRate chat={chat} />
				{usage.cacheHitRate !== undefined ? (
					<span
						title={`缓存命中率\n本会话累计：缓存读取 ${formatTokens(usage.cacheRead)}，缓存写入 ${formatTokens(usage.cacheWrite)}，输入合计 ${formatTokens(usage.input)}`}
					>
						<IconDatabaseZap size={11} />
						{formatPercent(usage.cacheHitRate)}
					</span>
				) : null}
			</span>
		</div>
	);
}

function CodexReaderNotice({ controller, online }: { controller: ChatController; online: boolean }) {
	const store = useStore();
	const [retrying, setRetrying] = useState(false);
	const retry = async () => {
		setRetrying(true);
		try {
			if ((await controller.reload()) && controller.chat.session?.externalWriter)
				store.toast("info", "已刷新记录，其他 Codex 客户端仍在使用此会话。");
		} finally {
			setRetrying(false);
		}
	};
	return (
		<div className="banner info">
			<IconInfo size={15} />
			<span>只读查看中，已保存的消息会自动更新。要继续对话，请先在其他 Codex 客户端关闭此会话。</span>
			<div className="banner-actions">
				<button type="button" disabled={!online || retrying} onClick={() => void retry()}>
					{retrying ? "正在重试…" : "重试"}
				</button>
			</div>
		</div>
	);
}

export function SessionView({ session }: { session: SessionSummary }) {
	const store = useStore();
	useAppState((s) => s.connection);
	const controller = store.chat(session);
	const view = useChatView(controller);
	const runtimes = useAgentRuntimes(session.workspaceId);
	const scope = useMemo(
		() => ({
			sessionId: session.id,
			controller,
			openSubagent: (subagentId: string) => store.openSubagent(session.id, subagentId),
		}),
		[session.id, controller, store],
	);
	const workspace = useAppState((s) => s.workspaces).find((w) => w.id === session.workspaceId);
	const node = useAppState((s) => s.workspaceNodes[session.workspaceId] ?? LOCAL_NODE);
	const nodeOnline = useAppState((s) => s.nodes[node]?.connection === "open");
	useAppState((s) => s.peers);
	const editMessage = useCallback<EditMessage>(
		(item, fromEnd, edit) => store.resendEdited(session, item, fromEnd, edit),
		[store, session],
	);
	const loadEarlier = useCallback(() => controller?.loadEarlier() ?? Promise.resolve(false), [controller]);

	if (!controller || !view) {
		return (
			<div className="placeholder center">
				{node === LOCAL_NODE
					? "正在连接 Pier Host…"
					: nodeOnline
						? "正在打开会话…"
						: `正在连接 ${store.nodeName(node)}…`}
			</div>
		);
	}
	const { chat, error } = view;
	const archivedCodex = session.runtime === "codex" && session.archived;
	const externalWriter = chat.session?.externalWriter;
	// Editing goes back in the session (`rewind`, 1.72), or forks it on older hosts; offered while
	// the session is idle, so the conversation it changes has settled.
	const editInPlace = chat.capabilities?.rewind === true;
	const canEdit =
		(editInPlace || chat.capabilities?.fork !== false) && (chat.runState === "idle" || chat.runState === "inactive");
	return (
		<div className="session-view">
			<header className="session-header">
				<SidebarToggle />
				<div className="session-heading">
					<Title chat={chat} fallback={session} />
					{workspace ? (
						<span className="session-crumb" title={workspace.path}>
							<IconFolder size={12} />
							{workspace.name}
							{node === LOCAL_NODE ? null : <span className="session-crumb-node"> · {store.nodeName(node)}</span>}
						</span>
					) : null}
				</div>
				<ActiveAccount
					node={node}
					runtimes={runtimes}
					session={chat.session ?? session}
					provider={chat.model?.provider}
					running={chat.runState !== "idle" && chat.runState !== "inactive"}
				/>
				<div className="session-tools">
					<SessionMenu chat={chat} controller={controller} />
					<BrowserButton workspace={workspace} />
					<TerminalToggle workspace={workspace} />
					<FilesPanelToggle />
				</div>
			</header>
			{error ? <div className="banner error">无法打开会话：{error}</div> : null}
			<Transcript
				chat={chat}
				preview={view.preview}
				loadFailed={!!error}
				workspaceId={session.workspaceId}
				scope={scope}
				onEdit={chat.loaded && canEdit && !archivedCodex && !externalWriter ? editMessage : undefined}
				editInPlace={editInPlace}
				onLoadEarlier={loadEarlier}
				loadingEarlier={view.loadingEarlier === true}
			/>
			<div className="session-bottom">
				<Banners chat={chat} />
				<Notices chat={chat} controller={controller} />
				<PendingRequests requests={chat.pendingUi} respond={(id, r) => void controller.respond(id, r)} />
				<Widgets chat={chat} placement="aboveEditor" />
				<Queue chat={chat} workspaceId={session.workspaceId} />
				{externalWriter ? (
					<CodexReaderNotice controller={controller} online={nodeOnline} />
				) : archivedCodex ? (
					<div className="banner info">
						<span>此会话已在 Codex 中归档。取消归档后可继续对话。</span>
						<div className="banner-actions">
							<button type="button" disabled={!nodeOnline} onClick={() => void store.archiveSession(session, false)}>
								取消归档
							</button>
						</div>
					</div>
				) : (
					<Composer
						key={chat.sessionId}
						chat={chat}
						controller={controller}
						workspace={workspace}
						runtimes={runtimes}
					/>
				)}
				<Widgets chat={chat} placement="belowEditor" />
				<StatusBar chat={chat} controller={controller} />
			</div>
		</div>
	);
}
