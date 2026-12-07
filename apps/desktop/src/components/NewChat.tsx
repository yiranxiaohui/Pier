import { agentRuntimeLabel, appendDictation, parseSlash } from "@pier/chat-state";
import type { AgentRuntimeInfo, HandoffSource, WorkspaceInfo } from "@pier/protocol";
import { useEffect, useRef, useState } from "react";
import { draftToPrompt } from "../lib/composer-text.ts";
import {
	type Draft,
	HANDOFF_DRAFT,
	LOCAL_NODE,
	NEW_CHAT_DRAFT,
	useAppState,
	useComputers,
	useStore,
} from "../lib/store.tsx";
import { useVoiceInput } from "../lib/use-voice-input.ts";
import { AgentIcon } from "./AgentIcons.tsx";
import { composerDropTarget, DraftAttachments, readImages, useComposerInsert } from "./Composer.tsx";
import { ComposerInput, type ComposerInputHandle } from "./ComposerInput.tsx";
import { useNodeStatus } from "./HostPanels.tsx";
import {
	IconArrowUp,
	IconBraces,
	IconCheck,
	IconChevronUp,
	IconFolder,
	IconFolderPlus,
	IconImage,
	IconLoader,
	IconMonitor,
	IconRefresh,
	IconSearch,
	IconWrench,
	PierWordmark,
} from "./Icons.tsx";
import { NewChatModelPicker } from "./ModelPicker.tsx";
import { NoModelsBanner } from "./ModelsPanel.tsx";
import { useNewChatRuntimes, useNewChatSlashMenu } from "./NewChatSlashMenu.ts";
import { PolicyPicker, useOutsideClick } from "./SessionControls.tsx";
import { AddWorkspaceItems, useAddWorkspace } from "./Sidebar.tsx";
import { SlashMenu, type SlashMenuEntry } from "./SlashMenu.tsx";
import { VoiceControls } from "./VoiceControls.tsx";
import { WorkbenchHeader } from "./WorkbenchHeader.tsx";

const STARTERS = [
	{
		icon: IconBraces,
		title: "了解这个项目",
		description: "梳理结构与关键模块",
		prompt: "帮我梳理这个项目的目录结构、技术栈和关键模块，介绍从哪里开始阅读代码。",
	},
	{
		icon: IconWrench,
		title: "排查一个问题",
		description: "定位原因，找到解决方案",
		prompt: "帮我排查一个问题，请先了解项目并询问具体的错误现象，再一起定位原因。",
	},
	{
		icon: IconSearch,
		title: "审查代码",
		description: "发现风险与改进机会",
		prompt: "请审查当前工作区的代码更改，重点关注潜在缺陷、边界情况和测试覆盖，并给出具体建议。",
	},
];

/** Chip that picks the workspace (on any computer) the new chat will be created in. */
function WorkspacePicker({ workspace, disabled }: { workspace?: WorkspaceInfo; disabled?: boolean }) {
	const store = useStore();
	const computers = useComputers();
	const hasPeers = computers.length > 1;
	const workspaceNode = useAppState((s) => (workspace ? s.workspaceNodes[workspace.id] : undefined));
	const workspaceCount = useAppState((s) => s.workspaces.length);
	const addWorkspace = useAddWorkspace();
	const [open, setOpen] = useState(false);
	const [adding, setAdding] = useState(false);
	const ref = useOutsideClick(open, () => setOpen(false));
	const close = () => {
		setOpen(false);
		setAdding(false);
	};
	const item = (w: WorkspaceInfo) => {
		const selected = w.id === workspace?.id;
		return (
			<button
				type="button"
				key={w.id}
				className={`dropdown-item${selected ? " selected" : ""}`}
				title={w.path}
				onClick={() => {
					close();
					store.setNewChatWorkspace(w.id);
				}}
			>
				<span className="workspace-item-text">
					<span className="workspace-item-name">
						<IconFolder size={14} />
						{w.name}
					</span>
					<span className="muted">{w.path}</span>
				</span>
				{selected ? <IconCheck size={15} className="policy-check" /> : null}
			</button>
		);
	};
	const nodeLabel =
		workspace && workspaceNode && workspaceNode !== LOCAL_NODE ? store.nodeName(workspaceNode) : undefined;
	return (
		<div className="dropdown" ref={ref}>
			<button
				type="button"
				className={`chip workspace-chip${workspace ? "" : " empty"}`}
				disabled={disabled}
				onClick={() => (open ? close() : setOpen(true))}
				title={
					workspace
						? `在「${nodeLabel ? `${nodeLabel}：` : ""}${workspace.path}」中对话，点击更换工作区`
						: "选择这个对话所在的工作区"
				}
			>
				<IconFolder size={14} />
				<span className="workspace-chip-name">{workspace ? workspace.name : "选择工作区"}</span>
				{nodeLabel ? <span className="workspace-chip-node">{nodeLabel}</span> : null}
				<IconChevronUp size={13} className="chip-caret" />
			</button>
			{open ? (
				<div className="dropdown-menu up workspaces">
					{adding ? (
						<AddWorkspaceItems onDone={close} />
					) : (
						<>
							<div className="dropdown-group-title no-caps">在哪个工作区中对话？</div>
							{hasPeers
								? computers.map((computer) =>
										computer.state.workspaces.length ? (
											<div key={computer.id} className="workspace-picker-group">
												<div className="dropdown-group-title no-caps workspace-picker-node">
													<IconMonitor size={12} />
													{computer.name}
													{computer.local ? <span className="muted">本机</span> : null}
													{computer.online ? null : <span className="muted">未连接</span>}
												</div>
												{computer.state.workspaces.map(item)}
											</div>
										) : null,
									)
								: computers[0]?.state.workspaces.map(item)}
							{workspaceCount ? <div className="dropdown-separator" /> : null}
							<button
								type="button"
								className="dropdown-item"
								onClick={() => {
									if (hasPeers) {
										setAdding(true);
										return;
									}
									close();
									void addWorkspace();
								}}
							>
								<span className="menu-label">
									<IconFolderPlus size={14} />
									添加工作区…
								</span>
							</button>
						</>
					)}
				</div>
			) : null}
		</div>
	);
}

/**
 * Chip that picks the agent (pi, Claude Code, Codex) the new chat runs on. Shown when the
 * workspace's computer can run another agent than pi.
 */
function AgentPicker({
	workspace,
	disabled,
	runtimes,
	handoff,
}: {
	workspace: WorkspaceInfo;
	disabled?: boolean;
	runtimes: AgentRuntimeInfo[];
	/** The session another agent continues: the picker opens on another agent than its own. */
	handoff?: HandoffSource | undefined;
}) {
	const store = useStore();
	const node = useAppState((s) => s.workspaceNodes[workspace.id] ?? LOCAL_NODE);
	const runtime = useAppState((s) => s.newChatRuntime[node] ?? "pi");
	const [open, setOpen] = useState(false);
	const ref = useOutsideClick(open, () => setOpen(false));

	const current = runtimes.find((r) => r.id === runtime);
	const pi = runtimes.find((r) => r.id === "pi");
	// A runtime that went away (CLI uninstalled, older host) falls back to pi, or to another agent
	// when pi is not installed either.
	useEffect(() => {
		if (!runtimes.length || current?.available) return;
		const fallback = pi?.available ? "pi" : runtimes.find((r) => r.available)?.id;
		if (fallback && fallback !== runtime) store.setNewChatRuntime(workspace.id, fallback);
	}, [runtime, runtimes, current, pi, store, workspace.id]);

	// Continuing a session starts on another agent than the session's own, when there is one.
	const handoffFrom = handoff?.sessionId;
	const handoffRuntime = handoff?.runtime;
	const picked = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!handoffFrom || !handoffRuntime || picked.current === handoffFrom || !runtimes.length) return;
		picked.current = handoffFrom;
		if (runtime !== handoffRuntime) return;
		const other = runtimes.find((r) => r.available && r.id !== handoffRuntime);
		if (other) store.setNewChatRuntime(workspace.id, other.id);
	}, [handoffFrom, handoffRuntime, runtime, runtimes, store, workspace.id]);

	// Only pi: nothing to choose. Without pi the chip stays, to offer installing it.
	if (pi?.available !== false && !runtimes.some((r) => r.id !== "pi" && r.available)) return null;
	return (
		<div className="dropdown" ref={ref}>
			<button
				type="button"
				className="chip agent-chip"
				disabled={disabled}
				onClick={() => setOpen(!open)}
				title="选择运行这个对话的 Agent"
			>
				<AgentIcon runtime={runtime} size={14} />
				<span>{agentRuntimeLabel(runtime)}</span>
				<IconChevronUp size={13} className="chip-caret" />
			</button>
			{open ? (
				<div className="dropdown-menu up agents">
					<div className="dropdown-group-title no-caps">
						{handoff ? "交给哪个 Agent 继续？" : "由哪个 Agent 来做？"}
					</div>
					{runtimes.map((r) => {
						const selected = r.id === runtime;
						return (
							<button
								type="button"
								key={r.id}
								className={`dropdown-item${selected ? " selected" : ""}`}
								disabled={!r.available && !installable(r.id)}
								title={r.available ? (r.executable ?? r.name) : r.reason}
								onClick={() => {
									setOpen(false);
									if (!r.available && installable(r.id)) {
										store.openSettings(
											r.id === "codex" ? "codex" : r.id === "pi" ? "pi" : r.id === "opencode" ? "opencode" : "claude",
											node,
										);
										return;
									}
									store.setNewChatRuntime(workspace.id, r.id);
								}}
							>
								<span className="workspace-item-text">
									<span className="workspace-item-name">
										<AgentIcon runtime={r.id} size={14} />
										{r.name}
										{r.version ? <span className="mini-tag">{r.version}</span> : null}
										{handoff && r.id === handoff.runtime ? <span className="mini-tag">原会话</span> : null}
										{!r.available && installable(r.id) ? <span className="mini-tag">安装</span> : null}
									</span>
									<span className="muted">{r.available ? agentDescription(r.id) : (r.reason ?? "不可用")}</span>
								</span>
								{selected ? <IconCheck size={15} className="policy-check" /> : null}
							</button>
						);
					})}
				</div>
			) : null}
		</div>
	);
}

/** Agents Pier can install from the settings page (OpenCode since Host 1.65; older Hosts explain how). */
function installable(id: string): boolean {
	return id === "claude-code" || id === "codex" || id === "pi" || id === "opencode";
}

function agentDescription(id: string): string {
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

/** What the "continue with another agent" screen says about the session it continues (1.81). */
function HandoffBanner({ handoff }: { handoff: HandoffSource }) {
	const store = useStore();
	return (
		<div className="handoff-banner">
			<IconRefresh size={15} />
			<span className="handoff-banner-text">
				接续 {agentRuntimeLabel(handoff.runtime)} 的会话
				<strong>「{handoff.title || "未命名会话"}」</strong>
				。发送后，Pier 会把它的对话、改动过的文件和工作区的 Git 状态整理成交接记录，放在第一条消息前面交给所选的 Agent。
			</span>
			<button type="button" className="ghost" onClick={() => store.cancelHandoff()}>
				取消
			</button>
		</div>
	);
}

/**
 * The blank screen opened by "新建会话": pick a workspace, write the first message, and send it.
 * Only then is the session created, after which the view switches to that session. With
 * `handoff` it continues that session with another agent (`session.handoff`, 1.81).
 */
export function NewChatView({ workspaceId, handoff }: { workspaceId?: string; handoff?: HandoffSource | undefined }) {
	const store = useStore();
	const workspaces = useAppState((s) => s.workspaces);
	const workspace = workspaces.find((w) => w.id === workspaceId);
	const node = useAppState((s) => (workspaceId ? s.workspaceNodes[workspaceId] : undefined));
	const online = useNodeStatus().online;
	const draftKey = handoff ? HANDOFF_DRAFT : NEW_CHAT_DRAFT;
	const [draft, setDraft] = useState<Draft>(() => store.draft(draftKey));
	const [sending, setSending] = useState(false);
	const [dragging, setDragging] = useState(false);
	const voice = useVoiceInput(
		workspaceId ?? "new-chat",
		(text) => setDraft((draft) => ({ ...draft, text: appendDictation(draft.text, text) })),
		sending,
	);
	const input = useRef<ComposerInputHandle>(null);
	const fileInput = useRef<HTMLInputElement>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: refocus whenever the target changes.
	useEffect(() => {
		input.current?.focus();
	}, [workspaceId]);

	useEffect(() => {
		store.saveDraft(draftKey, draft);
	}, [store, draftKey, draft]);

	useComposerInsert(NEW_CHAT_DRAFT, input, setDraft);

	const prompt = draftToPrompt(draft.text);
	const runtimes = useNewChatRuntimes(workspaceId);
	const menu = useNewChatSlashMenu(workspaceId, prompt, runtimes);
	const hasContent = prompt.trim().length > 0 || draft.images.length > 0 || (draft.contexts?.length ?? 0) > 0;
	const canSend = !voice.busy && online && !!workspace && !sending && hasContent;

	async function send(override?: string) {
		if (!canSend) return;
		const text = (override ?? draft.text).trim();
		const command = parseSlash(draftToPrompt(text));
		if (
			command &&
			(command.name === "new" || command.name === "clear") &&
			menu.list.commands.some((entry) => entry.name === command.name && entry.source === "builtin")
		) {
			// Already on the new-chat screen: clear the text without leaving an empty session.
			setDraft((d) => ({ ...d, text: "" }));
			input.current?.focus();
			return;
		}
		setSending(true);
		const created = await store.sendNewChat({ ...draft, text });
		// On success this view unmounts (the new session opens and sends the draft itself).
		if (!created) {
			setSending(false);
			input.current?.focus();
		}
	}

	function pick(entry: SlashMenuEntry, tab = false) {
		const next = entry.pick(tab);
		if (next.run) void send(next.text);
		else setDraft((d) => ({ ...d, text: next.text }));
		input.current?.focus();
	}

	async function addFiles(files: Iterable<File>) {
		const images = await readImages(files, (m) => store.toast("warning", m));
		if (images.length) setDraft((d) => ({ ...d, images: [...d.images, ...images].slice(0, 16) }));
	}

	return (
		<div className="workbench-page-shell">
			<WorkbenchHeader workspace={workspace} title={handoff ? "用其他 Agent 继续" : "新建会话"} />
			<div className="new-chat">
				<div className="new-chat-hero">
					<PierWordmark height={48} className="new-chat-symbol" />
					{handoff ? (
						<h1>
							换一个 Agent，<span className="new-chat-title-secondary">接着做下去。</span>
						</h1>
					) : workspace ? (
						<h1>
							让想法，<span className="new-chat-title-secondary">从这里开始。</span>
						</h1>
					) : (
						<h1>
							选一个工作区，<span className="new-chat-title-secondary">开始新的构建。</span>
						</h1>
					)}
					<p className="muted">
						{handoff
							? "选择接手的 Agent 和模型，告诉它接下来做什么。原会话保持不变。"
							: workspace
								? node && node !== LOCAL_NODE
									? `在 ${store.nodeName(node)} 的 ${workspace.name} 中，与 Agent 一起推进工作。`
									: `在 ${workspace.name} 中，把想法交给 Agent，一起推进工作。`
								: workspaces.length
									? "在输入框下方选择对话所在的工作区。"
									: "先添加一个项目目录作为工作区。"}
					</p>
					<div className="new-chat-banner">
						{handoff ? <HandoffBanner handoff={handoff} /> : null}
						<NoModelsBanner />
					</div>
				</div>
				<div className="session-bottom new-chat-bottom">
					<div
						className={`composer${dragging ? " dragging" : ""}`}
						{...composerDropTarget(input, setDragging, addFiles)}
					>
						<DraftAttachments draft={draft} setDraft={setDraft} />
						<SlashMenu menu={menu} onPick={(entry) => pick(entry)} />
						<ComposerInput
							ref={input}
							value={draft.text}
							disabled={sending}
							placeholder={
								handoff
									? "告诉接手的 Agent 接下来做什么…"
									: workspace
										? "描述你的任务，也可以粘贴图片或输入 / 使用命令…"
										: "先选择工作区，再描述你的任务…"
							}
							onChange={(text) => setDraft((d) => ({ ...d, text }))}
							onOpenFile={(path) => {
								if (workspace) store.openFilePreview(workspace.id, path);
							}}
							onPaste={(e) => {
								const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
								if (files.length) {
									e.preventDefault();
									void addFiles(files);
								}
							}}
							onKeyDown={(e) => {
								if (e.nativeEvent.isComposing || e.keyCode === 229) return;
								if (menu.open) {
									const entry = menu.entries[menu.active];
									if (e.key === "ArrowDown" || e.key === "ArrowUp") {
										if (menu.entries.length) {
											e.preventDefault();
											menu.move(e.key === "ArrowDown" ? 1 : -1);
										}
										return;
									}
									if (e.key === "Escape") {
										e.preventDefault();
										menu.dismiss();
										return;
									}
									if (entry && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.altKey))) {
										e.preventDefault();
										pick(entry, e.key === "Tab");
										return;
									}
								}
								if (e.key === "Enter" && !e.shiftKey) {
									e.preventDefault();
									void send();
								}
							}}
						/>
						<div className="composer-toolbar">
							<div className="composer-toolbar-left">
								<VoiceControls voice={voice} disabled={sending} />
								<button
									type="button"
									className="ghost icon composer-attach"
									title="添加图片（也可以粘贴或拖入）"
									disabled={sending}
									onClick={() => fileInput.current?.click()}
								>
									<IconImage size={16} />
								</button>
								<input
									ref={fileInput}
									type="file"
									accept="image/*"
									multiple
									hidden
									onChange={(e) => {
										const files = [...(e.target.files ?? [])];
										e.target.value = "";
										void addFiles(files);
									}}
								/>
								<WorkspacePicker workspace={workspace} disabled={sending || !!handoff} />
								{workspace ? (
									<AgentPicker
										workspace={workspace}
										disabled={sending || !online}
										runtimes={runtimes}
										handoff={handoff}
									/>
								) : null}
								{workspace ? <PolicyPicker workspace={workspace} /> : null}
							</div>
							<div className="composer-actions">
								{workspace ? (
									<NewChatModelPicker workspace={workspace} runtimes={runtimes} disabled={sending || !online} />
								) : null}
								<button
									type="button"
									className="round-button send"
									disabled={!canSend}
									onClick={() => void send()}
									title={
										handoff
											? "交给所选的 Agent 继续（Enter）"
											: workspace
												? "发送并创建会话（Enter）"
												: "请先选择工作区"
									}
								>
									{sending ? <IconLoader size={16} className="spin" /> : <IconArrowUp size={17} />}
								</button>
							</div>
						</div>
					</div>
					{workspace && !handoff ? (
						<section className="prompt-starters" aria-label="任务灵感">
							{STARTERS.map((starter) => (
								<button
									type="button"
									className="prompt-starter"
									key={starter.title}
									disabled={hasContent || sending || voice.busy}
									title={hasContent ? "清空当前草稿后可使用任务灵感" : starter.prompt}
									onClick={() => {
										setDraft((current) => ({ ...current, text: starter.prompt }));
										input.current?.focus();
									}}
								>
									<starter.icon size={17} />
									<span>
										<strong>{starter.title}</strong>
										<small>{starter.description}</small>
									</span>
								</button>
							))}
						</section>
					) : null}
					<div className="new-chat-hint">
						<span>
							<kbd>Enter</kbd> 发送
						</span>
						<span>
							<kbd>Shift + Enter</kbd> 换行
						</span>
						<span>
							<kbd>/</kbd> 命令
						</span>
					</div>
				</div>
			</div>
		</div>
	);
}
