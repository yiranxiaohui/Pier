import type { ReactNode } from "react";
import type { FilePreviewTab, RightPanelTab } from "../lib/store.tsx";
import type { ContextMenuAction, ContextMenuItem } from "./ContextMenu.tsx";
import { IconArrowLeft, IconArrowRight, IconBroom, IconCheck, IconLayers, IconX } from "./Icons.tsx";

/** Never pass an unconfirmed edit to the store. Visit the selected file first if it needs a decision. */
export function planTabClose(
	ids: readonly string[],
	dirty: Readonly<Record<string, boolean>>,
	selected?: string,
	anchor?: string,
) {
	const close = new Set<string>();
	const confirm: string[] = [];
	for (const id of ids) {
		if (!dirty[id]) close.add(id);
		else if (id === selected) confirm.unshift(id);
		else confirm.push(id);
	}
	// After any prompts, return to the surviving selection or the tab the user kept.
	const restore = [selected, anchor].find((id) => id && !ids.includes(id));
	return { close, confirm, restore };
}

/** The same order as the strip, scoped to the tabs on screen (only files in a full-window preview). */
export function panelTabMenu(
	id: string,
	tools: readonly RightPanelTab[],
	files: readonly FilePreviewTab[],
	dirty: Readonly<Record<string, boolean>>,
	close: (ids: string[], anchor?: string) => void,
): ContextMenuItem[] {
	const ids = [...tools, ...files.map((tab) => tab.id)];
	const index = ids.indexOf(id);
	if (index < 0) return [];

	const action = (label: string, icon: ReactNode, targets: string[]): ContextMenuAction => ({
		label,
		icon,
		hint: `${targets.length} 个`,
		disabled: !targets.length,
		onSelect: () => close(targets, id),
	});
	return [
		{ label: "关闭此标签页", icon: <IconX size={14} />, onSelect: () => close([id]) },
		"separator",
		action(
			"关闭其他标签页",
			<IconLayers size={14} />,
			ids.filter((other) => other !== id),
		),
		action("关闭左侧标签页", <IconArrowLeft size={14} />, ids.slice(0, index)),
		action("关闭右侧标签页", <IconArrowRight size={14} />, ids.slice(index + 1)),
		"separator",
		files.length > 0 &&
			action(
				"关闭未修改的文件",
				<IconCheck size={14} />,
				files.filter((tab) => !dirty[tab.id]).map((tab) => tab.id),
			),
		action("关闭全部标签页", <IconBroom size={14} />, ids),
	];
}
