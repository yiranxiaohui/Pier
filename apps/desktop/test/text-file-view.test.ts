import type { WorkspaceFileContent } from "@pier/protocol";
import { createElement, Fragment, useRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TextFileView, useTextPreview } from "../src/components/TextFileView.tsx";

vi.mock("../src/lib/bridge.ts", () => ({ isTauri: false }));
vi.mock("../src/lib/store.tsx", () => ({ useStore: () => ({}) }));

function render(path: string, overrides: Partial<WorkspaceFileContent> = {}, workspaceId?: string) {
	const file: WorkspaceFileContent = { path, kind: "text", text: "test", size: 4, modifiedAt: "", ...overrides };
	function Viewer() {
		const { tabs, view } = useTextPreview(path, file, useRef(null), workspaceId);
		return createElement(Fragment, null, tabs, createElement(TextFileView, { view, name: path }, "editor"));
	}
	return renderToStaticMarkup(createElement(Viewer));
}

describe("text file preview", () => {
	it.each(["pelican-ride/pelican.html", "page.HTM", "index.HTML"])(
		"opens %s in the sandbox from either viewer",
		(path) => {
			for (const workspaceId of [undefined, "workspace"]) {
				const result = render(path, {}, workspaceId);
				expect(result).toContain('sandbox="allow-scripts"');
				expect(result).toContain('aria-selected="true">预览');
				expect(result).toContain('aria-selected="false">源码');
				expect(result).not.toContain("file-viewer-source");
			}
		},
	);

	it("never runs truncated HTML, binary data or text with a different extension", () => {
		for (const result of [
			render("page.html", { truncated: true }),
			render("page.html", { kind: "binary" }),
			render("page.html.txt"),
		]) {
			expect(result).not.toContain("<iframe");
			expect(result).not.toContain('role="tablist"');
			expect(result).toContain("file-viewer-source");
		}
	});

	it("only renders Markdown with a workspace for resolving links", () => {
		expect(render("readme.md")).toContain("file-viewer-source");
		expect(render("readme.md", {}, "workspace")).toContain("file-viewer-markdown");
	});
});
