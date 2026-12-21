import type { WorkspaceFileContent } from "@pier/protocol";
import { createElement, Fragment, useRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TextFileView, useTextPreview } from "../src/components/TextFileView.tsx";
import type { AppState } from "../src/lib/store.tsx";

vi.mock("../src/lib/bridge.ts", () => ({ isTauri: false }));
vi.mock("../src/lib/store.tsx", () => ({
	useStore: () => ({}),
	useAppState: (select: (state: AppState) => unknown) =>
		select({
			node: "local",
			workspaceNodes: { workspace: "remote" },
			nodes: { local: { hostInfo: { hostName: "desktop" } }, remote: { hostInfo: { hostName: "spark-4d0f" } } },
		} as AppState),
}));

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

	it("keeps APK links inside Pier and leaves web links and anchors navigable", () => {
		const text = [
			"[下载 APK](sandbox:/mnt/data/app%20v2.apk)",
			"[附件](attachment:app.apk)",
			"[主机上的文件](file://spark-4d0f/tmp/app.apk)",
			"[其他电脑](file://desktop/tmp/app.apk)",
			"[不支持](javascript:alert(1))",
			"[网页](https://example.org/app.apk)",
			"[章节](#install)",
		].join("\n\n");
		const html = render("docs/readme.md", { text }, "workspace");
		expect(html).toContain('title="/mnt/data/app v2.apk"');
		expect(html).toContain('title="docs/app.apk"');
		expect(html).toContain('title="/tmp/app.apk"');
		expect(html.match(/链接地址为空或不受支持/g)).toHaveLength(2);
		expect(html).not.toMatch(/href="(?:sandbox:|attachment:|file:|javascript:|")/);
		expect(html).toContain('href="https://example.org/app.apk"');
		expect(html).toContain('href="#install"');
	});

	it("routes local image URIs to the document's computer without exposing them to the browser", () => {
		const text = [
			"![计分界面](sandbox:/tmp/score.png)",
			"![开场设置](attachment:setup.png)",
			"![服务器连接](file://spark-4d0f/tmp/connect.png)",
			"![其他电脑](file://desktop/tmp/connect.png)",
			"![敏感文件](attachment:.env)",
		].join("\n\n");
		const html = render("docs/readme.md", { text }, "workspace");
		expect(html.match(/正在读取图片/g)).toHaveLength(3);
		expect(html).toContain("其他电脑</strong><span>图片地址为空或不受支持");
		expect(html).toContain("敏感文件</strong><span>点击预览文件");
		expect(html).not.toContain("<img");
	});
});
