import type { AssistantBlock, ToolBlock, TranscriptItem } from "@pier/chat-state";

export type TranscriptRowItem =
	| Exclude<TranscriptItem, { kind: "assistant" }>
	| { kind: "assistant"; key: string; block: AssistantBlock }
	| { kind: "commands"; key: string; commands: ToolBlock[] };

export function isShellTool(name: string): boolean {
	return name === "bash" || name === "powershell";
}

/** A runtime may send each command as its own assistant message, or several in one message. */
export function transcriptRows(items: TranscriptItem[]): TranscriptRowItem[] {
	const rows: TranscriptRowItem[] = [];
	for (const item of items) {
		if (item.kind !== "assistant") {
			rows.push(item);
			continue;
		}
		for (const [index, block] of item.blocks.entries()) {
			const key = `${item.key}:${block.kind}:${block.kind === "tool" ? block.call.id || index : index}`;
			if (
				block.kind === "tool" &&
				block.status === "done" &&
				isShellTool(block.call.name) &&
				!block.subagents?.length
			) {
				const last = rows.at(-1);
				if (last?.kind === "commands") last.commands.push(block);
				else rows.push({ kind: "commands", key, commands: [block] });
			} else {
				rows.push({ kind: "assistant", key, block });
			}
		}
	}
	return rows;
}

/** Hide a shell wrapper only in the preview. The expanded command always shows the original. */
export function commandPreview(command: string): string {
	const trimmed = command.trim();
	const wrapped = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')$/s.exec(trimmed);
	const inner = wrapped?.[1]?.replaceAll('\\"', '"') ?? wrapped?.[2];
	return (inner?.trim() || trimmed).split("\n", 1)[0] ?? "";
}
