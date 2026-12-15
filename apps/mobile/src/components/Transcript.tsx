import {
	agentRuntimeLabel,
	buildTranscript,
	type ChatState,
	contentText,
	editDiff,
	editReplacements,
	fileRefLabel,
	formatThinking,
	isWaitingForModel,
	splitFileRefs,
	summarizeToolCall,
	type ToolBlock,
	thinkingHeadline,
	toolOutputImages,
	toolOutputText,
	waitingForModelLabel,
} from "@pier/chat-state";
import type { HandoffBlock, SubagentInfo, SubagentStatus } from "@pier/protocol";
import { memo, useMemo, useState } from "react";
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { isBusy, truncate } from "../format.ts";
import { MONO, PAGE, type Palette, RADIUS, usePalette } from "../theme.ts";
import { commandPreview, isShellTool, type TranscriptRowItem, transcriptRows } from "../transcript-rows.ts";
import { Markdown } from "./Markdown.tsx";
import { Icon, IconButton, type IconName, Sheet } from "./ui.tsx";

const STATUS_LABEL: Record<ToolBlock["status"], string> = {
	generating: "生成中",
	pending: "等待执行",
	running: "执行中",
	done: "完成",
	error: "失败",
	interrupted: "已中断",
};

const TOOL_LABEL: Record<string, string> = {
	bash: "终端",
	powershell: "PowerShell",
	read: "读取",
	write: "写入",
	edit: "编辑",
	grep: "搜索",
	find: "查找",
	ls: "列目录",
	Agent: "Subagent",
	Task: "Subagent",
	subagent: "Subagent",
	spawn_agent: "派出 Subagent",
	wait_agent: "等待 Subagent",
};

const TOOL_ICON: Record<string, IconName> = {
	bash: "terminal-outline",
	powershell: "terminal-outline",
	read: "document-text-outline",
	write: "create-outline",
	edit: "pencil-outline",
	grep: "search-outline",
	find: "search-outline",
	ls: "folder-outline",
	Agent: "git-network-outline",
	Task: "git-network-outline",
	subagent: "git-network-outline",
	spawn_agent: "git-network-outline",
	wait_agent: "time-outline",
};

const SUBAGENT_STATUS: Record<SubagentStatus, string> = {
	running: "运行中",
	completed: "已完成",
	failed: "失败",
	stopped: "已停止",
};

const SUBAGENT_ICON: Record<Exclude<SubagentStatus, "running">, IconName> = {
	completed: "checkmark-circle",
	failed: "close-circle",
	stopped: "remove-circle-outline",
};

function subagentColor(p: Palette, status: SubagentStatus): string {
	if (status === "failed") return p.danger;
	if (status === "completed") return p.ok;
	if (status === "running") return p.accent;
	return p.warning;
}

/** The subagents a tool call started: name, model, state, steps and what each is doing. */
function SubagentList({ subagents }: { subagents: SubagentInfo[] }) {
	const p = usePalette();
	return (
		<View style={styles.subagents}>
			{subagents.map((s) => {
				const summary = (s.description ?? s.task)?.split("\n").find((line) => line.trim());
				const detail = s.status === "running" ? s.activity : s.status === "failed" ? s.error : undefined;
				return (
					<View key={s.id} style={[styles.subagent, { borderColor: p.border, backgroundColor: p.elevated }]}>
						<View style={styles.subagentHead}>
							<Icon name="hardware-chip-outline" size={14} color={p.muted} />
							<Text style={[styles.subagentName, { color: p.text }]} numberOfLines={1}>
								{s.name}
							</Text>
							{s.model ? (
								<Text style={[styles.subagentModel, { color: p.faint }]} numberOfLines={1}>
									{[s.model, s.thinkingLevel].filter(Boolean).join(" ")}
								</Text>
							) : (
								<View style={styles.subagentModel} />
							)}
							{s.status === "running" ? (
								<ActivityIndicator size="small" color={p.accentText} />
							) : (
								<Icon name={SUBAGENT_ICON[s.status]} size={16} color={subagentColor(p, s.status)} />
							)}
						</View>
						<Text style={[styles.subagentMeta, { color: p.muted }]} numberOfLines={1}>
							{SUBAGENT_STATUS[s.status]} · {s.steps} 个步骤
						</Text>
						{summary ? (
							<Text style={[styles.subagentText, { color: p.text }]} numberOfLines={2}>
								{summary}
							</Text>
						) : null}
						{detail ? (
							<Text
								style={[styles.subagentDetail, { color: s.status === "failed" ? p.danger : p.faint }]}
								numberOfLines={1}
							>
								{detail}
							</Text>
						) : null}
					</View>
				);
			})}
		</View>
	);
}

/** Keep very long outputs cheap to render on a phone. */
const MAX_OUTPUT_CHARS = 20_000;

function DiffView({ diff }: { diff: string }) {
	const p = usePalette();
	const lines = truncate(diff, MAX_OUTPUT_CHARS).split("\n");
	return (
		<ScrollView horizontal style={[styles.output, { backgroundColor: p.code }]}>
			<View>
				{lines.map((line, i) => {
					const color = line.startsWith("+") ? p.add : line.startsWith("-") ? p.del : p.codeText;
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: static diff lines.
						<Text key={i} style={[styles.mono, { color }]}>
							{line || " "}
						</Text>
					);
				})}
			</View>
		</ScrollView>
	);
}

function ToolDetails({ block, command }: { block: ToolBlock; command?: string }) {
	const p = usePalette();
	const { call, status } = block;
	const result = block.result ?? block.execution?.result;
	const output = toolOutputText(result ?? block.execution?.partialResult);
	const images = toolOutputImages(result ?? block.execution?.partialResult);
	const diff = call.name === "edit" ? editDiff(result) : undefined;
	const replacements = call.name === "edit" && !diff ? editReplacements(call.arguments) : [];
	const writeContent =
		call.name === "write" && typeof (call.arguments as { content?: unknown })?.content === "string"
			? String((call.arguments as { content: string }).content)
			: undefined;

	return (
		<View style={styles.toolBody}>
			{command ? (
				<ScrollView nestedScrollEnabled style={styles.command}>
					<Text selectable style={[styles.mono, { color: p.text }]}>
						{truncate(command, MAX_OUTPUT_CHARS)}
					</Text>
				</ScrollView>
			) : null}
			{diff ? <DiffView diff={diff} /> : null}
			{replacements.map((r, i) => (
				<DiffView
					// biome-ignore lint/suspicious/noArrayIndexKey: replacements have no id.
					key={i}
					diff={[...r.oldText.split("\n").map((l) => `-${l}`), ...r.newText.split("\n").map((l) => `+${l}`)].join("\n")}
				/>
			))}
			{writeContent !== undefined && !output ? (
				<ScrollView horizontal style={[styles.output, { backgroundColor: p.code }]}>
					<Text style={[styles.mono, { color: p.codeText }]}>{truncate(writeContent, MAX_OUTPUT_CHARS)}</Text>
				</ScrollView>
			) : null}
			{output && !diff ? (
				<ScrollView nestedScrollEnabled style={[styles.output, { backgroundColor: p.code }]}>
					<ScrollView horizontal>
						<Text selectable style={[styles.mono, { color: status === "error" ? p.del : p.codeText }]}>
							{output.length > MAX_OUTPUT_CHARS ? `…${output.slice(-MAX_OUTPUT_CHARS)}` : output}
						</Text>
					</ScrollView>
				</ScrollView>
			) : null}
			{images.map((image, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: positional result images.
				<ToolImage key={i} uri={`data:${image.mimeType};base64,${image.data}`} />
			))}
		</View>
	);
}

const ToolCard = memo(function ToolCard({ block, step }: { block: ToolBlock; step?: number }) {
	const p = usePalette();
	const { call, status } = block;
	const [openOverride, setOpen] = useState<boolean>();
	const open = openOverride ?? (status === "running" || status === "error");
	const label = TOOL_LABEL[call.name] ?? call.name;
	const summary = summarizeToolCall(call.name, call.arguments);
	const shell = isShellTool(call.name);
	const preview = shell ? commandPreview(summary) : summary;
	const showPreview = !!preview && !(shell && open);
	return (
		<View style={step ? [styles.step, { borderColor: p.border }] : [styles.tool, { backgroundColor: p.elevated }]}>
			<Pressable
				style={({ pressed }) => [styles.toolHeader, pressed && { backgroundColor: p.accentSoft }]}
				onPress={() => setOpen(!open)}
				accessibilityRole="button"
				accessibilityState={{ expanded: open }}
				accessibilityLabel={`${label}，${STATUS_LABEL[status]}，${preview}`}
			>
				{step ? (
					<Text style={[styles.stepNumber, { color: p.muted }]}>{step}</Text>
				) : (
					<Icon name={TOOL_ICON[call.name] ?? "construct-outline"} size={17} color={p.muted} />
				)}
				{!shell || !showPreview ? (
					<Text
						style={[styles.toolName, showPreview ? styles.toolLabel : styles.flex, { color: p.muted }]}
						numberOfLines={1}
					>
						{label}
					</Text>
				) : null}
				{showPreview ? (
					<Text style={[styles.toolSummary, styles.flex, { color: p.text }]} numberOfLines={open ? 6 : 1}>
						{preview}
					</Text>
				) : null}
				{status === "running" || status === "generating" ? (
					<ActivityIndicator size="small" color={p.accentText} />
				) : status !== "done" ? (
					<Text
						style={[
							styles.toolStatus,
							{ color: status === "error" ? p.danger : status === "pending" ? p.warning : p.muted },
						]}
					>
						{STATUS_LABEL[status]}
					</Text>
				) : null}
				<Icon name={open ? "chevron-up" : "chevron-down"} size={14} color={p.faint} />
			</Pressable>
			{block.subagents?.length ? <SubagentList subagents={block.subagents} /> : null}
			{open ? <ToolDetails block={block} command={shell ? summary : undefined} /> : null}
		</View>
	);
});

/** Keep the reader's position in a live conversation while inspecting a long list of commands. */
function CommandGroup({ commands }: { commands: ToolBlock[] }) {
	const p = usePalette();
	const [open, setOpen] = useState(false);
	const last = commands.at(-1);
	if (!last) return null;
	if (commands.length === 1) return <ToolCard block={last} />;
	const title = `已执行 ${commands.length} 条命令`;
	const latest = commandPreview(summarizeToolCall(last.call.name, last.call.arguments));
	return (
		<>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={`${title}，查看命令和输出`}
				onPress={() => setOpen(true)}
				style={({ pressed }) => [
					styles.tool,
					styles.toolHeader,
					{ backgroundColor: pressed ? p.accentSoft : p.elevated },
				]}
			>
				<Icon name="terminal-outline" size={18} color={p.muted} />
				<View style={styles.toolMain}>
					<Text style={[styles.groupTitle, { color: p.text }]}>{title}</Text>
					{latest ? (
						<Text style={[styles.toolSummary, { color: p.muted }]} numberOfLines={1}>
							{latest}
						</Text>
					) : null}
				</View>
				<Icon name="chevron-forward" size={15} color={p.faint} />
			</Pressable>
			{open ? (
				<Sheet onClose={() => setOpen(false)}>
					<View style={styles.commandHead}>
						<Text style={[styles.commandTitle, { color: p.text }]}>{title}</Text>
						<IconButton label="关闭命令记录" icon="close" onPress={() => setOpen(false)} />
					</View>
					<ScrollView contentContainerStyle={styles.steps}>
						{commands.map((block, index) => (
							<ToolCard key={block.call.id || index} block={block} step={index + 1} />
						))}
					</ScrollView>
				</Sheet>
			) : null}
		</>
	);
}

/** An image a tool returned (an image file `read`, a screenshot), as wide as the card. */
function ToolImage({ uri }: { uri: string }) {
	const p = usePalette();
	const [ratio, setRatio] = useState(4 / 3);
	return (
		<Image
			source={{ uri }}
			style={[styles.toolImage, { aspectRatio: ratio, backgroundColor: p.code }]}
			resizeMode="contain"
			accessibilityLabel="工具返回的图片"
			onLoad={(event) => {
				const { width, height } = event.nativeEvent.source;
				if (width > 0 && height > 0) setRatio(width / height);
			}}
		/>
	);
}

function Thinking({ text, redacted, live }: { text: string; redacted: boolean; live: boolean }) {
	const p = usePalette();
	const [open, setOpen] = useState(false);
	const headline = useMemo(() => (redacted ? undefined : thinkingHeadline(text)), [text, redacted]);
	const expandable = !redacted && !!text;
	return (
		<Pressable
			onPress={() => setOpen(!open)}
			disabled={!expandable}
			accessibilityRole={expandable ? "button" : "text"}
			accessibilityState={expandable ? { expanded: open } : undefined}
			style={styles.thinking}
			hitSlop={6}
		>
			<View style={styles.thinkingHead}>
				<Icon name={redacted ? "eye-off-outline" : "bulb-outline"} size={14} color={p.muted} />
				<Text style={[styles.thinkingLabel, { color: p.muted }]}>
					{redacted ? "思考内容已隐藏" : live ? "思考中…" : "思考过程"}
				</Text>
				{!open && headline ? (
					<Text style={[styles.thinkingHeadline, { color: p.faint }]} numberOfLines={1}>
						{headline}
					</Text>
				) : null}
				{expandable ? <Icon name={open ? "chevron-up" : "chevron-down"} size={13} color={p.faint} /> : null}
			</View>
			{open && expandable ? (
				<Text style={[styles.thinkingText, { color: p.muted }]}>{formatThinking(text, { plain: true })}</Text>
			) : null}
		</Pressable>
	);
}

function Divider({ icon, text }: { icon: IconName; text: string }) {
	const p = usePalette();
	return (
		<View style={styles.divider}>
			<View style={[styles.dividerLine, { backgroundColor: p.border }]} />
			<Icon name={icon} size={13} color={p.faint} />
			<Text style={[styles.notice, { color: p.muted }]}>{text}</Text>
			<View style={[styles.dividerLine, { backgroundColor: p.border }]} />
		</View>
	);
}

/**
 * The record of another session a message carried (`session.handoff`, 1.81), or the note of a native
 * handoff (1.87) whose conversation is above it, folded.
 */
function HandoffRecord({ handoff }: { handoff: HandoffBlock }) {
	const p = usePalette();
	const [open, setOpen] = useState(false);
	return (
		<View style={[styles.handoff, { borderColor: p.border, backgroundColor: p.card }]}>
			<Pressable
				accessibilityRole="button"
				accessibilityState={{ expanded: open }}
				onPress={() => setOpen(!open)}
				style={styles.handoffHeader}
			>
				<Icon name="swap-horizontal-outline" size={15} color={p.accentText} />
				<Text style={[styles.handoffTitle, { color: p.text }]} numberOfLines={2}>
					{handoff.mode === "native" ? "接着" : "接续"} {agentRuntimeLabel(handoff.runtime)} 的会话「
					{handoff.title || "未命名会话"}」{handoff.mode === "native" ? "（上面是转换过来的对话）" : ""}
				</Text>
				<Icon name={open ? "chevron-up" : "chevron-down"} size={14} color={p.faint} />
			</Pressable>
			{open ? (
				<View style={[styles.handoffBody, { borderColor: p.border }]}>
					<Markdown text={handoff.body} />
				</View>
			) : null}
		</View>
	);
}

/** A user message's text, with the files picked into it on the desktop shown by name. */
function UserText({ text }: { text: string }) {
	const p = usePalette();
	return (
		<>
			{splitFileRefs(text).map((part, i) =>
				part.type === "text" ? (
					part.text
				) : (
					// biome-ignore lint/suspicious/noArrayIndexKey: positional parts of one message.
					<Text key={i} style={[styles.fileRef, { backgroundColor: p.accentSoft, color: p.accentText }]}>
						{fileRefLabel(part.path)}
					</Text>
				),
			)}
		</>
	);
}

const TranscriptRow = memo(function TranscriptRow({ item }: { item: TranscriptRowItem }) {
	const p = usePalette();
	switch (item.kind) {
		case "user": {
			const bubble =
				item.text || item.images.length ? (
					<View style={[styles.user, { backgroundColor: p.userBubble }]}>
						{item.images.map((image, i) => (
							<Image
								// biome-ignore lint/suspicious/noArrayIndexKey: images have no id.
								key={i}
								source={{ uri: `data:${image.mimeType};base64,${image.data}` }}
								style={styles.userImage}
								resizeMode="cover"
							/>
						))}
						{item.text ? (
							<Text selectable style={[styles.userText, { color: p.text }]}>
								<UserText text={item.text} />
							</Text>
						) : null}
					</View>
				) : null;
			if (!item.handoff) return bubble;
			return (
				<View style={styles.handoffWrap}>
					<HandoffRecord handoff={item.handoff} />
					{bubble}
				</View>
			);
		}
		case "assistant": {
			const { block } = item;
			if (block.kind === "text") return <Markdown text={block.text} />;
			if (block.kind === "thinking") return <Thinking text={block.text} redacted={block.redacted} live={block.live} />;
			return <ToolCard block={block} />;
		}
		case "commands":
			return <CommandGroup commands={item.commands} />;
		case "bash":
			return (
				<View style={[styles.tool, { backgroundColor: p.elevated }]}>
					<View style={styles.toolHeader}>
						<Icon name="terminal-outline" size={17} color={p.muted} />
						<Text style={[styles.toolSummary, styles.flex, { color: p.text }]}>$ {item.message.command}</Text>
					</View>
					<ScrollView horizontal style={[styles.output, styles.bashOutput, { backgroundColor: p.code }]}>
						<Text style={[styles.mono, { color: p.codeText }]}>
							{truncate(item.message.output ?? "", MAX_OUTPUT_CHARS)}
						</Text>
					</ScrollView>
				</View>
			);
		case "compaction":
			return <Divider icon="contract-outline" text="上下文已压缩" />;
		case "branchSummary":
			return <Divider icon="git-branch-outline" text="分支摘要" />;
		case "custom":
			return item.text ? <Markdown text={item.text} /> : null;
		case "toolResult":
			return (
				<Text style={[styles.notice, { color: p.muted }]} numberOfLines={3}>
					{contentText(item.message.content)}
				</Text>
			);
		default:
			return null;
	}
});

export function Transcript({ chat }: { chat: ChatState }) {
	const p = usePalette();
	const { rows, waiting } = useMemo(() => {
		const items = buildTranscript(chat);
		return { rows: transcriptRows(items), waiting: isWaitingForModel(chat, items) };
	}, [chat]);
	return (
		<View style={styles.transcript}>
			{rows.map((item) => (
				<TranscriptRow key={item.key} item={item} />
			))}
			{waiting ? (
				<View style={styles.thinkingHead}>
					<ActivityIndicator size="small" color={p.muted} />
					<Text style={[styles.thinkingLabel, { color: p.muted }]}>{waitingForModelLabel(chat)}</Text>
				</View>
			) : null}
			{chat.errorMessage && !isBusy(chat.runState) ? (
				<View style={[styles.error, { backgroundColor: p.dangerSoft }]}>
					<Icon name="alert-circle-outline" size={17} color={p.danger} />
					<Text selectable style={[styles.errorText, { color: p.danger }]}>
						{chat.errorMessage}
					</Text>
				</View>
			) : null}
		</View>
	);
}

const styles = StyleSheet.create({
	transcript: { ...PAGE, gap: 16, paddingHorizontal: 18, paddingVertical: 20 },
	flex: { flex: 1 },
	user: {
		alignSelf: "flex-end",
		maxWidth: "86%",
		borderRadius: 18,
		paddingHorizontal: 15,
		paddingVertical: 10,
		gap: 6,
	},
	userText: { fontSize: 15.5, lineHeight: 24 },
	handoffWrap: { gap: 8 },
	handoff: { alignSelf: "stretch", borderWidth: StyleSheet.hairlineWidth, borderRadius: RADIUS.md },
	handoffHeader: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 9 },
	handoffTitle: { flex: 1, fontSize: 13.5, lineHeight: 19 },
	handoffBody: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 8 },
	fileRef: { fontFamily: MONO, fontSize: 13.5 },
	userImage: { width: 160, height: 120, borderRadius: 12 },
	tool: { borderRadius: RADIUS.lg, overflow: "hidden" },
	toolHeader: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		paddingHorizontal: 12,
		paddingVertical: 10,
		minHeight: 44,
	},
	toolMain: { flex: 1, gap: 2 },
	toolName: { fontSize: 13, fontWeight: "500" },
	toolLabel: { maxWidth: "40%" },
	toolSummary: { fontFamily: MONO, fontSize: 12.5, lineHeight: 18 },
	toolStatus: { fontSize: 12, fontWeight: "500" },
	toolBody: { gap: 6, paddingHorizontal: 8, paddingBottom: 8 },
	groupTitle: { fontSize: 14, fontWeight: "500", lineHeight: 20 },
	commandHead: { flexDirection: "row", alignItems: "center", paddingLeft: 20, paddingRight: 12, paddingVertical: 8 },
	commandTitle: { flex: 1, fontSize: 17, fontWeight: "600" },
	steps: { paddingHorizontal: 8 },
	step: { borderTopWidth: StyleSheet.hairlineWidth },
	stepNumber: { minWidth: 18, fontVariant: ["tabular-nums"], fontSize: 13 },
	command: { paddingHorizontal: 6, paddingBottom: 4, maxHeight: 160 },
	subagents: { gap: 6, paddingHorizontal: 8, paddingBottom: 8 },
	subagent: { gap: 2, padding: 9, borderWidth: StyleSheet.hairlineWidth, borderRadius: RADIUS.md },
	subagentHead: { flexDirection: "row", alignItems: "center", gap: 6 },
	subagentName: { fontSize: 14, fontWeight: "600", flexShrink: 1 },
	subagentModel: { flex: 1, fontSize: 11, fontFamily: MONO, textAlign: "right" },
	subagentMeta: { fontSize: 12 },
	subagentText: { fontSize: 13 },
	subagentDetail: { fontSize: 11, fontFamily: MONO },
	output: { borderRadius: 10, padding: 10, maxHeight: 280 },
	toolImage: { width: "100%", maxHeight: 360, borderRadius: 10 },
	bashOutput: { marginHorizontal: 8, marginBottom: 8 },
	mono: { fontFamily: MONO, fontSize: 12, lineHeight: 17 },
	thinking: { alignSelf: "flex-start", maxWidth: "100%" },
	thinkingHead: { flexDirection: "row", alignItems: "center", gap: 6 },
	thinkingLabel: { fontSize: 13.5, lineHeight: 20, fontWeight: "500" },
	thinkingHeadline: { flexShrink: 1, fontSize: 13 },
	thinkingText: { fontSize: 13, lineHeight: 19, marginTop: 6 },
	notice: { textAlign: "center", fontSize: 12 },
	divider: { flexDirection: "row", alignItems: "center", gap: 6 },
	dividerLine: { flex: 1, height: StyleSheet.hairlineWidth },
	error: { flexDirection: "row", gap: 8, padding: 12, borderRadius: RADIUS.md },
	errorText: { flex: 1, fontSize: 13, lineHeight: 19 },
});
