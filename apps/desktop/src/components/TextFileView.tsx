import type { WorkspaceFileContent } from "@pier/protocol";
import { type ReactNode, type RefObject, useCallback, useState } from "react";
import type { CodeEditorHandle } from "./CodeEditor.tsx";
import { HtmlPreview } from "./HtmlPreview.tsx";
import { Markdown, MarkdownFiles } from "./Markdown.tsx";

/** HTML is self-contained. Markdown links need a workspace to resolve against. */
export function useTextPreview(
	path: string,
	file: WorkspaceFileContent | undefined,
	editor: RefObject<CodeEditorHandle | null>,
	workspaceId?: string,
) {
	const html = file?.kind === "text" && !file.truncated && /\.html?$/i.test(path);
	const markdown = file?.kind === "text" && workspaceId !== undefined && /\.(md|markdown|mdx)$/i.test(path);
	const [mode, setMode] = useState<"initial" | "preview" | "source">("initial");
	const [draft, setDraft] = useState<string>();
	const resetDraft = useCallback(() => setDraft(undefined), []);
	const renderable = html || markdown;
	const rendered = renderable && mode !== "source";
	const tabs = renderable ? (
		<span className="segmented" role="tablist" aria-label="显示方式">
			<button
				type="button"
				className={rendered ? "active" : ""}
				role="tab"
				aria-selected={rendered}
				onClick={() => {
					if (rendered) return;
					setDraft(editor.current?.getValue());
					setMode("preview");
				}}
			>
				预览
			</button>
			<button
				type="button"
				className={rendered ? "" : "active"}
				role="tab"
				aria-selected={!rendered}
				onClick={() => setMode("source")}
			>
				源码
			</button>
		</span>
	) : null;

	return {
		tabs,
		resetDraft,
		view: {
			path,
			rendered,
			html: html && rendered,
			markdownWorkspaceId: markdown && rendered ? workspaceId : undefined,
			mountSource: !renderable || mode !== "initial",
			draft,
			text: file?.text ?? "",
		},
	};
}

/** Keep the source editor mounted after first use so switching views preserves edits and undo. */
export function TextFileView({
	view,
	name,
	children,
}: {
	view: ReturnType<typeof useTextPreview>["view"];
	name: string;
	children: ReactNode;
}) {
	const text = view.draft ?? view.text;
	return (
		<>
			{view.html ? (
				// The sandbox accepts one message. Reverting a draft needs a fresh frame.
				<HtmlPreview key={view.draft === undefined ? "file" : "draft"} html={text} title={name} />
			) : view.markdownWorkspaceId !== undefined ? (
				<div className="file-viewer-markdown">
					<MarkdownFiles
						workspaceId={view.markdownWorkspaceId}
						basePath={view.path.replace(/\\/g, "/").split("/").slice(0, -1).join("/")}
					>
						<Markdown text={text} />
					</MarkdownFiles>
				</div>
			) : null}
			{view.mountSource ? (
				<div className={`file-viewer-source${view.rendered ? " hidden" : ""}`} inert={view.rendered}>
					{children}
				</div>
			) : null}
		</>
	);
}
