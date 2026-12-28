import {
	editDiff,
	editReplacements,
	summarizeToolCall,
	type ToolBlock,
	toolOutputImages,
	toolOutputText,
} from "@pier/chat-state";
import type { SubagentInfo, UiRequest } from "@pier/protocol";
import hljs from "highlight.js/lib/common";
import { memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { formatBytes, languageForPath } from "../lib/format.ts";
import { toolErrorLine } from "../lib/tool-error.ts";
import {
	IconAlert,
	IconCheck,
	IconChevronRight,
	IconClock,
	IconFile,
	IconFilePen,
	IconFilePlus,
	IconList,
	IconLoader,
	IconMessage,
	IconNetwork,
	IconSearch,
	IconShieldAlert,
	IconStop,
	IconTerminal,
	IconWrench,
	IconX,
} from "./Icons.tsx";
import { CopyButton } from "./Markdown.tsx";
import { SubagentRow, SubagentScopeContext, useNow } from "./SubagentCard.tsx";
import { TranscriptImage } from "./TranscriptImage.tsx";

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
	// Subagent tools (Claude Code, Codex, pi-subagents).
	Agent: "Subagent",
	Task: "Subagent",
	subagent: "Subagent",
	spawn_agent: "派出 Subagent",
	wait_agent: "等待 Subagent",
	send_input: "发送给 Subagent",
	send_message: "发送给 Subagent",
	followup_task: "追加 Subagent 任务",
	resume_agent: "恢复 Subagent",
	close_agent: "关闭 Subagent",
	interrupt_agent: "中断 Subagent",
	list_agents: "列出 Subagent",
};

const TOOL_ICON: Record<string, typeof IconTerminal> = {
	bash: IconTerminal,
	powershell: IconTerminal,
	read: IconFile,
	write: IconFilePlus,
	edit: IconFilePen,
	grep: IconSearch,
	find: IconSearch,
	ls: IconList,
	Agent: IconNetwork,
	Task: IconNetwork,
	subagent: IconNetwork,
	spawn_agent: IconNetwork,
	wait_agent: IconClock,
	send_input: IconMessage,
	send_message: IconMessage,
	followup_task: IconMessage,
	resume_agent: IconNetwork,
	close_agent: IconX,
	interrupt_agent: IconStop,
	list_agents: IconList,
};

function StatusIcon({ status, awaiting }: { status: ToolBlock["status"]; awaiting: boolean }) {
	if (awaiting) return <IconShieldAlert size={12} />;
	switch (status) {
		case "generating":
		case "running":
			return <IconLoader size={12} className="spin" />;
		case "pending":
			return <IconClock size={12} />;
		case "done":
			return <IconCheck size={12} />;
		case "error":
			return <IconAlert size={12} />;
		default:
			return <IconX size={12} />;
	}
}

export function Highlighted({ code, language }: { code: string; language?: string | undefined }) {
	const html = useMemo(() => {
		if (!language || !hljs.getLanguage(language) || code.length > 200_000) return undefined;
		try {
			return hljs.highlight(code, { language, ignoreIllegals: true }).value;
		} catch {
			return undefined;
		}
	}, [code, language]);
	return html !== undefined ? (
		// biome-ignore lint/security/noDangerouslySetInnerHtml: highlight.js escapes its input.
		<code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
	) : (
		<code>{code}</code>
	);
}

/** Output that follows the tail while it grows (e.g. a running command). */
function Output({ text, error, follow }: { text: string; error?: boolean; follow?: boolean }) {
	const ref = useRef<HTMLPreElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-run whenever the output grows.
	useEffect(() => {
		const el = ref.current;
		if (follow && el) el.scrollTop = el.scrollHeight;
	}, [text, follow]);
	if (!text) return null;
	return (
		<>
			{error ? (
				<div className="tool-detail-heading">
					完整输出
					<CopyButton text={text} iconOnly label="复制完整输出" />
				</div>
			) : null}
			<pre ref={ref} className="tool-output">
				{text}
			</pre>
		</>
	);
}

export function DiffView({ diff }: { diff: string }) {
	const lines = diff.split("\n");
	return (
		<pre className="diff">
			{lines.map((line, i) => {
				const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: static diff lines.
					<div key={i} className={`diff-line ${kind}`}>
						{line || " "}
					</div>
				);
			})}
		</pre>
	);
}

function ReplacementsView({ edits }: { edits: Array<{ oldText: string; newText: string }> }) {
	const diff = edits
		.map((e) =>
			[...e.oldText.split("\n").map((l) => `- ${l}`), ...e.newText.split("\n").map((l) => `+ ${l}`)].join("\n"),
		)
		.join("\n  ⋯\n");
	return <DiffView diff={diff} />;
}

function ToolBody({ block, output }: { block: ToolBlock; output: string }) {
	const { call, execution, result, status } = block;
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	const running = status === "running";
	const isError = status === "error";

	switch (call.name) {
		case "bash":
		case "powershell":
			return (
				<>
					<pre className="tool-command">
						<span className="prompt">$</span> {String(args.command ?? "")}
					</pre>
					<Output text={output} error={isError} follow={running} />
				</>
			);
		case "edit": {
			const diff = editDiff(result ?? execution?.result);
			const edits = editReplacements(args);
			return (
				<>
					{diff ? <DiffView diff={diff} /> : edits.length ? <ReplacementsView edits={edits} /> : null}
					{isError || (!diff && output) ? <Output text={output} error={isError} /> : null}
				</>
			);
		}
		case "write": {
			const content = typeof args.content === "string" ? args.content : "";
			const path = String(args.path ?? "");
			return (
				<>
					<div className="tool-meta">
						{content.split("\n").length} 行 · {formatBytes(new TextEncoder().encode(content).length)}
					</div>
					<pre className="tool-preview">
						<Highlighted code={content} language={languageForPath(path)} />
					</pre>
					{isError ? <Output text={output} error /> : null}
				</>
			);
		}
		case "read":
			return <Output text={output} error={isError} />;
		default: {
			const json = JSON.stringify(args, null, 2);
			return (
				<>
					{json !== "{}" ? (
						<pre className="tool-preview">
							<Highlighted code={json} language="json" />
						</pre>
					) : null}
					<Output text={output} error={isError} follow={running} />
				</>
			);
		}
	}
}

/** Images a tool returned, e.g. an image file `read` or a screenshot; click one for the full size. */
export function ToolImages({ result }: { result: unknown }) {
	const images = toolOutputImages(result);
	if (!images.length) return null;
	return (
		<div className="tool-images">
			{images.map((image, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: positional result images.
				<TranscriptImage key={i} image={image} alt="工具返回的图片" where="tool" />
			))}
		</div>
	);
}

function WaitingSubagents({
	subagents,
	openSubagent,
}: {
	subagents: readonly SubagentInfo[];
	openSubagent?: (subagentId: string) => void;
}) {
	const now = useNow(subagents.some((subagent) => subagent.status === "running"));
	const canOpen = !!openSubagent && subagents.some((subagent) => subagent.transcript);
	return (
		<div className="tool-subagents">
			<div className="tool-subagents-heading">
				<span>相关 Subagent</span>
				{canOpen ? <span>点击查看对话</span> : null}
			</div>
			{subagents.length ? (
				<div className="tool-subagents-list">
					{subagents.map((subagent) => (
						<SubagentRow
							key={subagent.id}
							subagent={subagent}
							now={now}
							selected={false}
							onOpen={subagent.transcript && openSubagent ? () => openSubagent(subagent.id) : undefined}
						/>
					))}
				</div>
			) : (
				<div className="tool-subagents-empty">当前会话还没有可查看的 Subagent 记录。</div>
			)}
		</div>
	);
}

function defaultOpen(block: ToolBlock): boolean {
	if (block.status === "done" || block.status === "error") return false;
	if (block.status === "running") return true;
	if (block.call.name === "edit") return true;
	return block.call.name === "bash" || block.call.name === "powershell";
}

export const ToolCard = memo(function ToolCard({
	block,
	approval,
}: {
	block: ToolBlock;
	approval?: UiRequest | undefined;
}) {
	const scope = useContext(SubagentScopeContext);
	const [openOverride, setOpen] = useState<boolean | undefined>(undefined);
	const open = openOverride ?? (approval ? true : defaultOpen(block));
	const { call, status } = block;
	const summary = summarizeToolCall(call.name, call.arguments);
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	const receiverIds = Array.isArray(args.receivers)
		? new Set(args.receivers.filter((id): id is string => typeof id === "string"))
		: undefined;
	const waitingSubagents =
		call.name === "wait_agent"
			? (scope?.subagents ?? []).filter((subagent) => !receiverIds || receiverIds.has(subagent.id))
			: [];
	const headerSummary = summary || (waitingSubagents.length ? `${waitingSubagents.length} 个 Subagent` : "");
	const label = TOOL_LABEL[call.name] ?? call.name;
	const Icon = TOOL_ICON[call.name] ?? IconWrench;
	const isCommand = call.name === "bash" || call.name === "powershell";
	const failed = status === "error" && !approval;
	const result = block.result ?? block.execution?.result ?? block.execution?.partialResult;
	const output = open || failed ? toolOutputText(result) : "";
	const diagnostic = useMemo(() => (failed ? toolErrorLine(output) : ""), [failed, output]);
	return (
		<div className={`tool-card status-${status}${approval ? " awaiting" : ""}`}>
			<button type="button" className="tool-header" aria-expanded={open} onClick={() => setOpen(!open)}>
				<span className="tool-icon">
					<Icon size={16} />
				</span>
				<span className="tool-name">{label}</span>
				{isCommand && diagnostic ? null : (
					<span className="tool-summary" title={headerSummary}>
						{headerSummary || (status === "generating" ? `${call.partialJson?.length ?? 0} 字节…` : "")}
					</span>
				)}
				<span className={`tool-status ${approval ? "awaiting" : status}`}>
					<StatusIcon status={status} awaiting={!!approval} />
					{approval ? "等待审批" : STATUS_LABEL[status]}
				</span>
				{failed ? <span className="tool-disclosure">{open ? "收起详情" : "展开详情"}</span> : null}
				<IconChevronRight size={14} className={`chevron${open ? " open" : ""}`} />
			</button>
			{diagnostic ? (
				<div className="tool-diagnostic">
					<code>{diagnostic}</code>
					<CopyButton text={diagnostic} iconOnly label="复制错误信息" />
				</div>
			) : null}
			{open ? (
				<div className="tool-body">
					{summary ? (
						<div className={failed ? "tool-detail-heading" : "tool-actions"}>
							{failed && (isCommand ? "命令" : <code>{summary}</code>)}
							<CopyButton text={summary} iconOnly={failed} label={isCommand ? "复制命令" : "复制路径"} />
						</div>
					) : null}
					<ToolBody block={block} output={output} />
					<ToolImages result={result} />
					{waitingSubagents.length ? (
						<WaitingSubagents subagents={waitingSubagents} openSubagent={scope?.openSubagent} />
					) : null}
				</div>
			) : null}
		</div>
	);
});
