import type { PierClient } from "@pier/client";
import { type HostInfo, PierProtocolError } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../src/lib/bridge.ts";
import {
	filePreviewError,
	markdownAttachmentFallback,
	markdownFilePath,
	markdownUrlTransform,
} from "../src/lib/markdown-files.ts";
import { LOCAL_NODE, PierStore } from "../src/lib/store.tsx";

describe("Markdown file references", () => {
	it("resolves agent screenshots, encoded filenames and source line references", () => {
		expect(markdownFilePath("/tmp/mobile.png")).toBe("/tmp/mobile.png");
		expect(markdownFilePath("file:///tmp/mobile%20screen.png")).toBe("/tmp/mobile screen.png");
		expect(markdownFilePath("file://localhost/tmp/mobile.png")).toBe("/tmp/mobile.png");
		expect(markdownFilePath("/work/src/app.ts:12:3")).toBe("/work/src/app.ts");
		expect(markdownFilePath("src/app.ts#L12")).toBe("src/app.ts");
		expect(markdownFilePath("file:///C:/Work/screen.png")).toBe("C:/Work/screen.png");
		expect(markdownFilePath("C:\\Work\\app.ts:12")).toBe("C:/Work/app.ts");
		expect(markdownFilePath("docs/%E6%88%AA%E5%9B%BE.png")).toBe("docs/截图.png");
	});

	it("resolves relative references against the viewed Markdown file's directory", () => {
		expect(markdownFilePath("./images/ui.png", "docs")).toBe("docs/./images/ui.png");
		expect(markdownFilePath("../README.md", "docs")).toBe("docs/../README.md");
		expect(markdownFilePath("screen.png", "/tmp/screens")).toBe("/tmp/screens/screen.png");
		expect(markdownFilePath("/tmp/screen.png", "docs")).toBe("/tmp/screen.png");
	});

	it("resolves agent file and image URIs once, relative to the document when needed", () => {
		for (const [url, path] of [
			["sandbox:/mnt/data/BilliardsVision%20v2.1.apk", "/mnt/data/BilliardsVision v2.1.apk"],
			["attachment:app-release.apk", "docs/app-release.apk"],
			["sandbox:/tmp/screen.png", "/tmp/screen.png"],
			["sandbox:///mnt/data/%E6%88%AA%E5%9B%BE%20a.png?raw=1#view", "/mnt/data/截图 a.png"],
			["SANDBOX:/C:/Work/test.png", "C:/Work/test.png"],
			["attachment:screen.png", "docs/screen.png"],
			["attachment:images/a%23b%2520.png", "docs/images/a#b%20.png"],
		]) {
			expect(markdownUrlTransform(url, "src")).toBe(url);
			expect(markdownFilePath(url, "docs")).toBe(path);
			expect(markdownUrlTransform(url, "href")).toBe(url);
		}
	});

	it("only accepts a named file URL for links and images on the workspace's own host", () => {
		const url = "file://spark-4d0f/tmp/screen%20one.png";
		expect(markdownUrlTransform(url, "src", "SPARK-4D0F")).toBe(url);
		expect(markdownFilePath(url, "docs", "SPARK-4D0F")).toBe("/tmp/screen one.png");
		expect(markdownFilePath("file://spark-4d0f/C:/test.png", "", "spark-4d0f")).toBe("C:/test.png");
		expect(markdownUrlTransform(url, "href", "SPARK-4D0F")).toBe(url);
		for (const host of [undefined, "other", "spark-4d0f.example"]) {
			expect(markdownFilePath(url, "", host)).toBeUndefined();
			expect(markdownUrlTransform(url, "src", host)).toBe("");
			expect(markdownUrlTransform(url, "href", host)).toBe("");
		}
	});

	it("only offers Pier's upload folder for bare attachment names", () => {
		expect(markdownAttachmentFallback("attachment:screen%20one.png")).toBe(".pier/attachments/screen one.png");
		for (const url of [
			"screen.png",
			"sandbox:screen.png",
			"attachment:..",
			"attachment:..%2Fs.png",
			"attachment:/tmp/s.png",
		]) {
			expect(markdownAttachmentFallback(url)).toBeUndefined();
		}
	});

	it("rejects malformed agent paths, network shares and nested URI schemes", () => {
		for (const url of [
			"sandbox:",
			"attachment:",
			"sandbox://server/share.png",
			"sandbox:////server/share.png",
			"attachment:%5C%5Cserver%5Cshare.png",
			"attachment:bad%00name.png",
			"attachment:%XX",
			"sandbox:https://example.com/a.png",
			"sandbox:file://server/share.png",
			"attachment:javascript:alert(1)",
			"attachment:javascript:123",
			"attachment:data%3Aimage/png;base64,AA==",
			"file://other@host/tmp/x.png",
			"file://host//other/x.png",
		]) {
			expect(markdownFilePath(url, "", "host"), url).toBeUndefined();
			expect(markdownUrlTransform(url, "src", "host"), url).toBe("");
			expect(markdownUrlTransform(url, "href", "host"), url).toBe("");
		}
	});

	it("does not treat web URLs, anchors, unsafe schemes or network shares as local files", () => {
		for (const url of [
			"https://example.com/ui.png",
			"mailto:user@example.com",
			"javascript:alert(1)",
			"data:text/html;base64,AA==",
			"#section",
			"//server/share/ui.png",
			"\\\\server\\share\\ui.png",
			"file://server/share/ui.png",
			"file:///tmp/%00.png",
			"%2F%2Fserver/share.png",
			"/tmp/%invalid.png",
		]) {
			expect(markdownFilePath(url), url).toBeUndefined();
		}
	});

	it("preserves supported local URLs without allowing executable schemes", () => {
		expect(markdownUrlTransform("file:///tmp/screen.png", "src")).toBe("file:///tmp/screen.png");
		expect(markdownUrlTransform("C:/Work/app.ts:12", "href")).toBe("C:/Work/app.ts:12");
		expect(markdownUrlTransform("https://example.com/", "href")).toBe("https://example.com/");
		expect(markdownUrlTransform("javascript:alert(1)", "href")).toBe("");
		expect(markdownUrlTransform("data:image/png;base64,AA==", "src")).toBe("data:image/png;base64,AA==");
		expect(markdownUrlTransform("data:image/png;base64,AA==", "href")).toBe("");
		expect(markdownUrlTransform("data:image/svg+xml;base64,AA==", "src")).toBe("");
	});
});

describe("opening Markdown files on the conversation's computer", () => {
	const workspaceId = "w";
	const path = "/mnt/data/billiards-touch-match.png";
	const resolvedPath = "/srv/artifacts/billiards-touch-match.png";
	const outside = new PierProtocolError("FORBIDDEN", "outside", { reason: "OUTSIDE_ALLOWED_ROOTS", resolvedPath });
	const image = { kind: "image", path, data: "cG5n" };

	beforeEach(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));
	afterEach(() => vi.unstubAllGlobals());

	function setup(protocolVersion: string, node = "spark") {
		const store = new PierStore({ kind: "browser" } as Bridge);
		const request = vi.fn();
		vi.spyOn(store, "nodeClient").mockImplementation((id) =>
			id === node ? ({ request } as unknown as PierClient) : undefined,
		);
		const state = store.getState();
		state.workspaceNodes[workspaceId] = node;
		state.nodes[node] = {
			connection: "open",
			workspaces: [],
			workspacesLoaded: true,
			hostInfo: { protocolVersion } as HostInfo,
		};
		return { store, request };
	}

	it("previews outside images in one request to the owning host", async () => {
		const { store, request } = setup("1.91");
		request.mockResolvedValueOnce({ ...image, resolvedPath });
		expect(await store.previewFile(workspaceId, path)).toEqual({ ...image, resolvedPath });
		expect(request.mock.calls).toEqual([["workspace.previewFile", { workspaceId, path }]]);
	});

	it("only retries a missing attachment on the same Host and keeps its download target", async () => {
		const { store, request } = setup("1.91");
		const path = "docs/app.apk";
		const attachment = ".pier/attachments/app.apk";
		const file = { path: attachment, kind: "binary", resolvedPath: "/work/.pier/attachments/app.apk" };
		request.mockRejectedValueOnce(new PierProtocolError("NOT_FOUND", "missing")).mockResolvedValueOnce(file);
		expect(await store.previewFile(workspaceId, path, attachment)).toEqual(file);
		expect(request.mock.calls).toEqual([
			["workspace.previewFile", { workspaceId, path }],
			["workspace.previewFile", { workspaceId, path: attachment }],
		]);
		request.mockClear();
		request.mockResolvedValueOnce({ ...file, path });
		expect((await store.previewFile(workspaceId, path, attachment)).path).toBe(path);
		expect(request).toHaveBeenCalledTimes(1);
		for (const failure of [
			new PierProtocolError("FORBIDDEN", "denied"),
			new PierProtocolError("BAD_REQUEST", "invalid"),
			new Error("offline"),
		]) {
			request.mockClear().mockRejectedValueOnce(failure);
			await expect(store.previewFile(workspaceId, path, attachment)).rejects.toBe(failure);
			expect(request).toHaveBeenCalledTimes(1);
		}
	});

	it("keeps a plain file and a same-name attachment in separate preview tabs", () => {
		const { store } = setup("1.91");
		store.openMarkdownFilePreview(workspaceId, "app.apk");
		store.openMarkdownFilePreview(workspaceId, "app.apk", ".pier/attachments/app.apk");
		store.openMarkdownFilePreview(workspaceId, "app.apk", ".pier/attachments/app.apk");
		const { filePreviews, activeFilePreview } = store.getState();
		expect(filePreviews).toHaveLength(2);
		expect(filePreviews[1]).toMatchObject({ attachmentPath: ".pier/attachments/app.apk", id: activeFilePreview });
	});

	it("keeps legacy Host compatibility when an uploaded attachment points outside the workspace", async () => {
		const { store, request } = setup("1.90");
		const attachment = ".pier/attachments/screen.png";
		request
			.mockRejectedValueOnce(new PierProtocolError("NOT_FOUND", "missing"))
			.mockRejectedValueOnce(outside)
			.mockResolvedValueOnce({ ...image, path: attachment });
		expect(await store.previewFile(workspaceId, "screen.png", attachment)).toMatchObject({
			path: attachment,
			resolvedPath,
		});
		expect(request.mock.calls[2]).toEqual([
			"workspace.authorizeFilePreview",
			{ workspaceId, path: attachment, expectedRealPath: resolvedPath },
		]);
	});

	it.each([
		["1.90", "spark"],
		["1.35", "spark"],
		["1.33", LOCAL_NODE],
	])("uses the legacy resolved target automatically on %s (%s), including on refresh", async (version, node) => {
		const { store, request } = setup(version, node);
		for (const target of [resolvedPath, path]) {
			request
				.mockRejectedValueOnce(
					new PierProtocolError("FORBIDDEN", "outside", {
						reason: "OUTSIDE_ALLOWED_ROOTS",
						resolvedPath: target,
					}),
				)
				.mockResolvedValueOnce(image);
			expect(await store.previewFile(workspaceId, path)).toEqual({ ...image, resolvedPath: target });
			expect(request.mock.calls).toEqual([
				["workspace.previewFile", { workspaceId, path }],
				["workspace.authorizeFilePreview", { workspaceId, path, expectedRealPath: target }],
			]);
			request.mockClear();
		}
	});

	it("leaves unsupported Hosts, system errors and malformed responses alone", async () => {
		for (const [version, failure] of [
			["1.34", outside],
			["1.90", new PierProtocolError("FORBIDDEN", "denied", { reason: "FILESYSTEM_PERMISSION_DENIED" })],
			["1.90", new PierProtocolError("FORBIDDEN", "unknown")],
			["1.90", new PierProtocolError("FORBIDDEN", "outside", { reason: "OUTSIDE_ALLOWED_ROOTS", resolvedPath: 123 })],
			["1.90", new PierProtocolError("NOT_FOUND", "missing", outside.data)],
		] as const) {
			const { store, request } = setup(version);
			request.mockRejectedValueOnce(failure);
			await expect(store.previewFile(workspaceId, path)).rejects.toBe(failure);
			expect(request).toHaveBeenCalledTimes(1);
		}
		expect(filePreviewError(outside)).toContain("请更新");
		expect(
			filePreviewError(
				new PierProtocolError("FORBIDDEN", "Preview path is outside the workspace and temporary directories"),
			),
		).toContain("请更新");
	});

	it("explains system permissions and changed targets", () => {
		const error = (code: string, message: string, data?: unknown) => Object.assign(new Error(message), { code, data });
		const denied = error("FORBIDDEN", "Permission denied: /Desktop/ui.html", {
			reason: "FILESYSTEM_PERMISSION_DENIED",
		});
		expect(filePreviewError(denied, "darwin")).toContain("文件与文件夹");
		expect(filePreviewError(denied, "linux")).toContain("读取权限");
		expect(filePreviewError(error("FORBIDDEN", "Permission denied: /Desktop/ui.html"), "darwin")).toContain("macOS");
		expect(filePreviewError(error("CONFLICT", "changed", { reason: "PREVIEW_TARGET_CHANGED" }))).toContain("重新打开");
	});
});
