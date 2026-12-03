import type { ChatController } from "@pier/chat-state";
import type { AgentRuntimeId, ProgressEntry, ProgressSettings, WorkspaceInfo } from "@pier/protocol";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { clockTime } from "../lib/format.ts";
import { hostSpeaks, LOCAL_NODE, useAppState, useChatView, useStore } from "../lib/store.tsx";
import { IconActivity, IconAlert, IconChevronRight, IconLoader } from "./Icons.tsx";
import { CopyButton, Markdown } from "./Markdown.tsx";
import { PanelHeading } from "./PanelChrome.tsx";

/** Protocol minor version that brought progress updates. */
const PROGRESS_PROTOCOL = 78;

const RUNTIME_NAMES: Partial<Record<AgentRuntimeId, string>> = {
	pi: "pi",
	"claude-code": "Claude Code",
	codex: "Codex",
	opencode: "OpenCode",
	hermes: "Hermes",
};

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** When an update was written: the time today, with the date on other days. */
function writtenAt(iso: string): { label: string; title: string } {
	const time = Date.parse(iso);
	if (!Number.isFinite(time)) return { label: "", title: "" };
	const date = new Date(time);
	const clock = clockTime(time);
	const today = date.toDateString() === new Date().toDateString();
	return {
		label: today ? clock : `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`,
		title: date.toLocaleString(),
	};
}

interface UpdateList {
	sessionId?: string;
	entries: ProgressEntry[];
	loaded: boolean;
	error?: string;
}

/** A session's progress updates, read again whenever the host reports another one (`count`). */
function useUpdates(controller: ChatController | undefined, count: number | undefined): UpdateList {
	const sessionId = controller?.sessionId;
	const [list, setList] = useState<UpdateList>({ entries: [], loaded: false });
	// biome-ignore lint/correctness/useExhaustiveDependencies: read again for every new update.
	useEffect(() => {
		if (!controller) return;
		const id = controller.sessionId;
		let current = true;
		controller.progressUpdates().then(
			(result) => {
				if (current) setList({ sessionId: id, entries: result.entries, loaded: true });
			},
			(error: unknown) => {
				if (current) setList((previous) => ({ ...previous, sessionId: id, loaded: true, error: message(error) }));
			},
		);
		return () => {
			current = false;
		};
	}, [controller, sessionId, count]);
	return list.sessionId === sessionId ? list : { entries: [], loaded: false };
}

function Update({ entry, latest }: { entry: ProgressEntry; latest: boolean }) {
	const [open, setOpen] = useState(true);
	const when = writtenAt(entry.createdAt);
	return (
		<li className={`progress-item${latest ? " latest" : ""}`}>
			<span className="progress-dot" aria-hidden="true" />
			<article className="progress-card">
				<header className="progress-card-head">
					<button
						type="button"
						className="progress-toggle"
						aria-expanded={open}
						title={open ? "收起" : "展开"}
						onClick={() => setOpen(!open)}
					>
						<IconChevronRight size={13} className={`progress-chevron${open ? " open" : ""}`} />
						<span className="progress-title">{entry.title}</span>
					</button>
					{latest ? <span className="progress-latest">最新</span> : null}
					<time className="progress-time" dateTime={entry.createdAt} title={when.title}>
						{when.label}
					</time>
					<CopyButton text={`${entry.title}\n\n${entry.body}`.trim()} label="复制这条进展" iconOnly />
				</header>
				{open && entry.body ? (
					<div className="progress-body">
						<Markdown text={entry.body} />
					</div>
				) : null}
			</article>
		</li>
	);
}

/**
 * The right-hand panel's progress view (protocol 1.78): the updates a model writes about the
 * session on screen every few agent steps, oldest first, with the newest at the bottom.
 */
export function ProgressPanel({
	workspace,
	composerKey,
}: {
	workspace: WorkspaceInfo;
	composerKey?: string | undefined;
}) {
	const store = useStore();
	useAppState((s) => s.sessions);
	const node = useAppState((s) => s.workspaceNodes[workspace.id] ?? s.node);
	const hostInfo = useAppState((s) => s.nodes[node]?.hostInfo);
	const supported = hostSpeaks(hostInfo, PROGRESS_PROTOCOL);
	const session = store.findSession(composerKey);
	const controller = session && supported ? store.chat(session) : undefined;
	const chat = useChatView(controller)?.chat;
	const progress = chat?.progress;
	const list = useUpdates(controller, progress?.count);
	const runtime = chat?.session?.runtime ?? session?.runtime;
	const runtimeSupports = chat?.capabilities ? chat.capabilities.progress === true : true;

	const [settings, setSettings] = useState<ProgressSettings>();
	const [settingsError, setSettingsError] = useState<string>();
	const [saving, setSaving] = useState(false);
	useEffect(() => {
		setSettings(undefined);
		setSettingsError(undefined);
		if (!supported) return;
		let current = true;
		store.getProgressSettings(workspace.id).then(
			(value) => {
				if (current) setSettings(value);
			},
			(error: unknown) => {
				if (current) setSettingsError(message(error));
			},
		);
		return () => {
			current = false;
		};
	}, [store, workspace.id, supported]);

	async function enable() {
		setSaving(true);
		setSettingsError(undefined);
		try {
			setSettings(await store.setProgressSettings({ enabled: true }, workspace.id));
		} catch (error) {
			setSettingsError(message(error));
		} finally {
			setSaving(false);
		}
	}

	// Keep the newest update in view while the list grows, unless the user scrolled up to read.
	const scroller = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a session of its own starts at its newest update.
	useEffect(() => {
		stick.current = true;
	}, [session?.id]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: follow new updates and the writing line.
	useLayoutEffect(() => {
		const el = scroller.current;
		if (el && stick.current) el.scrollTop = el.scrollHeight;
	}, [list.entries.length, progress?.writing, progress?.error]);

	const where = node === LOCAL_NODE ? "这台电脑" : store.nodeName(node);
	const entries = list.entries;
	const enableButton = (
		<button type="button" className="primary small" disabled={saving || !settings} onClick={() => void enable()}>
			{saving ? "正在开启…" : "开启进展更新"}
		</button>
	);

	let body: ReactNode;
	if (!supported) {
		body = <div className="placeholder center">{`${where} 上的 Pier 版本过旧，更新后才能使用进展更新。`}</div>;
	} else if (!session) {
		body = <div className="placeholder center">开始对话后，Agent 的进展会显示在这里。</div>;
	} else if (!runtimeSupports && entries.length === 0) {
		body = (
			<div className="placeholder center">{`${(runtime && RUNTIME_NAMES[runtime]) || "这个 Agent"} 的会话暂不支持进展更新。`}</div>
		);
	} else if (entries.length === 0 && !progress?.writing && !progress?.error) {
		body = (
			<div className="progress-empty">
				<IconActivity size={22} />
				{!list.loaded || (!settings && !settingsError) ? (
					<p>正在读取…</p>
				) : settings?.enabled ? (
					<p>{`Agent 每走 ${settings.everySteps} 步，这里会自动写一条进展：做了什么、发现了什么、下一步做什么。`}</p>
				) : (
					<>
						<p className="progress-empty-title">进展更新未开启</p>
						<p>
							开启后，Agent 每走几步，Pier 会用这个会话的 Agent
							自动总结一次进展，不用翻完整对话也能知道做到哪了。每条总结是一次额外的模型请求。
						</p>
						{enableButton}
					</>
				)}
				{list.error ? <p className="progress-error-text">{`读取进展失败：${list.error}`}</p> : null}
				{settingsError ? <p className="progress-error-text">{settingsError}</p> : null}
			</div>
		);
	} else {
		body = (
			<div
				className="progress-scroll"
				ref={scroller}
				onScroll={(e) => {
					const el = e.currentTarget;
					stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
				}}
			>
				<ol className="progress-timeline">
					{entries.map((entry, index) => (
						<Update key={entry.id} entry={entry} latest={index === entries.length - 1} />
					))}
				</ol>
				{progress?.writing ? (
					<div className="progress-status">
						<IconLoader size={13} className="spin" />
						正在总结最新进展…
					</div>
				) : progress?.error ? (
					<div className="progress-status error" title={progress.error}>
						<IconAlert size={13} />
						<span>{`上次总结没有成功：${progress.error}`}</span>
					</div>
				) : null}
				{list.error ? <div className="progress-status error">{`读取进展失败：${list.error}`}</div> : null}
			</div>
		);
	}

	const showFooter = supported && session && (entries.length > 0 || progress?.writing || progress?.error);
	return (
		<aside className="files-panel progress-panel" aria-label="进展更新">
			<header className="files-header">
				<PanelHeading name={workspace.name} title={workspace.path} />
				{entries.length ? <span className="progress-count">{`共 ${entries.length} 条`}</span> : null}
			</header>
			{body}
			{showFooter ? (
				<footer className="progress-foot">
					{settings && !settings.enabled ? (
						<>
							<span>进展更新已关闭</span>
							{enableButton}
						</>
					) : (
						<span>
							{settings ? `每 ${settings.everySteps} 步自动总结一次，` : ""}
							由模型根据对话写成，可能有遗漏
						</span>
					)}
				</footer>
			) : null}
		</aside>
	);
}
