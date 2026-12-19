import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	MAX_IMAGE_PREVIEW_BYTES,
	MAX_TEXT_PREVIEW_BYTES,
	previewWorkspaceFile,
	readPreviewBytes,
	readWorkspaceBytes,
	readWorkspaceFile,
} from "../src/workspace-files.ts";
import { startTestHost } from "./helpers.ts";

describe("Markdown file previews on the host", () => {
	let root: string;
	let workspace: string;
	let outside: string;
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7l8AAAAASUVORK5CYII=",
		"base64",
	);

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pier-preview-"));
		workspace = join(root, "workspace");
		outside = mkdtempSync(join(homedir(), ".pier-preview-test-"));
		mkdirSync(join(workspace, "docs"), { recursive: true });
		writeFileSync(join(workspace, "docs", "guide.md"), "# Guide\n");
		writeFileSync(join(workspace, "screen.png"), png);
		writeFileSync(join(root, "screen.png"), png);
		writeFileSync(join(outside, "private.txt"), "outside");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});

	it("previews relative and absolute workspace references, including parent links inside it", async () => {
		for (const path of ["docs/guide.md", "docs/../docs/guide.md", join(workspace, "docs", "guide.md")]) {
			expect(await previewWorkspaceFile(workspace, path)).toMatchObject({ path, kind: "text", text: "# Guide\n" });
		}
	});

	it("reads temporary screenshots as image data while keeping workspace.readFile confined", async () => {
		const path = join(root, "screen.png");
		expect(await previewWorkspaceFile(workspace, path)).toMatchObject({
			path,
			kind: "image",
			mimeType: "image/png",
			data: png.toString("base64"),
		});
		await expect(readWorkspaceFile(workspace, path)).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(await previewWorkspaceFile(workspace, "../screen.png")).toMatchObject({
			kind: "image",
			resolvedPath: realpathSync.native(path),
			data: png.toString("base64"),
		});
		await expect(readWorkspaceFile(workspace, "../screen.png")).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("reports missing files, directories, malformed paths and oversized images", async () => {
		await expect(previewWorkspaceFile(workspace, "missing.png")).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(previewWorkspaceFile(workspace, "docs")).rejects.toMatchObject({ code: "BAD_REQUEST" });
		for (const path of ["file:///tmp/screen.png", "https://example.com/screen.png", "x\0.png", "//server/share.png"]) {
			await expect(previewWorkspaceFile(workspace, path)).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		writeFileSync(join(root, "large.png"), Buffer.alloc(MAX_IMAGE_PREVIEW_BYTES + 1));
		expect(await previewWorkspaceFile(workspace, join(root, "large.png"))).toMatchObject({
			kind: "image",
			tooLarge: true,
		});
	});

	it("previews absolute paths outside the workspace and temporary directories on every open", async () => {
		const path = join(outside, "private.txt");
		for (const text of ["outside", "updated"]) {
			writeFileSync(path, text);
			expect(await previewWorkspaceFile(workspace, path)).toMatchObject({
				path,
				resolvedPath: realpathSync.native(path),
				kind: "text",
				text,
			});
		}
		await expect(readWorkspaceFile(workspace, path)).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("downloads preview files with or without a pinned target and keeps ordinary workspace reads confined", async () => {
		const path = join(outside, "private.txt");
		expect(await readPreviewBytes(workspace, path, 0, 4)).toMatchObject({
			path,
			data: Buffer.from("outs").toString("base64"),
			offset: 0,
			eof: false,
		});
		expect(await readPreviewBytes(workspace, path, 4, 4, realpathSync.native(path))).toMatchObject({
			data: Buffer.from("ide").toString("base64"),
			eof: true,
		});
		await expect(readWorkspaceBytes(workspace, path, 0, 4)).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it.skipIf(process.platform === "win32")(
		"follows outside links and notices a target change between chunks",
		async () => {
			const link = join(workspace, "linked.txt");
			const first = join(outside, "private.txt");
			const second = join(outside, "other.txt");
			writeFileSync(second, "different file");
			symlinkSync(first, link);
			const preview = await previewWorkspaceFile(workspace, "linked.txt");
			expect(preview).toMatchObject({ resolvedPath: realpathSync.native(first), text: "outside" });
			await expect(readWorkspaceFile(workspace, "linked.txt")).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(await readPreviewBytes(workspace, "linked.txt", 0, 4, preview.resolvedPath)).toMatchObject({
				data: Buffer.from("outs").toString("base64"),
			});
			rmSync(link);
			symlinkSync(second, link);
			await expect(readPreviewBytes(workspace, "linked.txt", 4, 4, preview.resolvedPath)).rejects.toMatchObject({
				code: "CONFLICT",
				data: { reason: "PREVIEW_TARGET_CHANGED" },
			});
			expect(await previewWorkspaceFile(workspace, "linked.txt")).toMatchObject({
				resolvedPath: realpathSync.native(second),
				text: "different file",
			});
		},
	);

	it("retains size limits and file-type checks outside the workspace", async () => {
		const text = join(outside, "large.txt");
		const image = join(outside, "large.png");
		writeFileSync(text, "x".repeat(MAX_TEXT_PREVIEW_BYTES + 1));
		writeFileSync(image, Buffer.alloc(MAX_IMAGE_PREVIEW_BYTES + 1));
		expect(await previewWorkspaceFile(workspace, text)).toMatchObject({ kind: "text", truncated: true });
		expect(await previewWorkspaceFile(workspace, image)).toMatchObject({ kind: "image", tooLarge: true });
		await expect(previewWorkspaceFile(workspace, outside)).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(readPreviewBytes(workspace, outside, 0, 4)).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports OS permission failures for previews and downloads",
		async () => {
			const path = join(outside, "private.txt");
			chmodSync(path, 0);
			try {
				const denied = { code: "FORBIDDEN", data: { reason: "FILESYSTEM_PERMISSION_DENIED" } };
				await expect(previewWorkspaceFile(workspace, path)).rejects.toMatchObject(denied);
				await expect(readPreviewBytes(workspace, path, 0, 4)).rejects.toMatchObject(denied);
			} finally {
				chmodSync(path, 0o600);
			}
		},
	);

	it("serves previews through the authenticated Host protocol", async () => {
		const host = await startTestHost();
		try {
			const client = await host.connect();
			const { workspace: info } = await client.request("workspace.add", { path: workspace });
			expect(
				await client.request("workspace.previewFile", { workspaceId: info.id, path: join(root, "screen.png") }),
			).toMatchObject({
				kind: "image",
				data: png.toString("base64"),
			});
			expect(
				await client.request("workspace.readBytes", {
					workspaceId: info.id,
					path: join(root, "screen.png"),
					offset: 0,
					length: png.length,
					preview: true,
				}),
			).toMatchObject({ path: join(root, "screen.png"), data: png.toString("base64"), eof: true });
			const path = join(outside, "private.txt");
			const params = { workspaceId: info.id, path };
			const preview = await client.request("workspace.previewFile", params);
			expect(preview).toMatchObject({ text: "outside", resolvedPath: realpathSync.native(path) });
			expect(
				await client.request("workspace.readBytes", {
					...params,
					preview: true,
					offset: 0,
					length: 4,
				}),
			).toMatchObject({ data: Buffer.from("outs").toString("base64"), eof: false });
			// A pre-1.91 client can still use the old method with a pinned target.
			expect(
				await client.request("workspace.authorizeFilePreview", {
					...params,
					expectedRealPath: realpathSync.native(path),
				}),
			).toMatchObject({ text: "outside" });
			await expect(
				client.request("workspace.authorizeFilePreview", { ...params, expectedRealPath: join(outside, "other.txt") }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				client.request("workspace.previewFile", { workspaceId: "missing", path: "screen.png" }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		} finally {
			await host.close();
		}
	});
});
