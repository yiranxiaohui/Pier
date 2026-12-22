import { ATTACHMENTS_IGNORE_TEXT, MAX_ATTACHED_FOLDER_FILES, MAX_ATTACHMENTS } from "@pier/chat-state";
import { PierProtocolError } from "@pier/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	attachmentsElsewhere,
	checkAttachments,
	composerUploads,
	isMessageImage,
	type LocalAttachment,
	localFileAttachments,
	uploadComposerAttachments,
} from "../src/lib/composer-attachments.ts";
import { TRANSFER_CHUNK_BYTES } from "../src/lib/file-transfers.ts";
import type { PierStore } from "../src/lib/store.tsx";

interface Call {
	method: string;
	params: Record<string, unknown>;
}

/**
 * A workspace on a host, in memory: what `workspace.files`, `createDirectory`, `deletePath` and the
 * chunked uploads see and do. `hook` runs first and may throw or wait.
 */
function fakeHost(options: { protocol?: string; hook?: (call: Call) => Promise<void> | void } = {}) {
	const files = new Map<string, string>();
	const dirs = new Set<string>();
	const uploads = new Map<string, { path: string; chunks: Buffer[]; received: number }>();
	const calls: Call[] = [];
	let next = 0;
	const parentDirs = (path: string) => {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
	};
	const client = {
		state: "open",
		request: async (method: string, params: Record<string, unknown>) => {
			const call = { method, params };
			calls.push(call);
			await options.hook?.(call);
			const path = params.path as string;
			switch (method) {
				case "workspace.files": {
					if (!dirs.has(path)) throw new PierProtocolError("NOT_FOUND", "No such directory");
					const names = new Set<string>();
					for (const entry of [...files.keys(), ...dirs]) {
						if (entry.startsWith(`${path}/`)) names.add(entry.slice(path.length + 1).split("/")[0] as string);
					}
					return { path, entries: [...names].map((name) => ({ name, path: `${path}/${name}`, kind: "file" })) };
				}
				case "workspace.createDirectory":
					if (files.has(path) || dirs.has(path))
						throw new PierProtocolError("CONFLICT", "Exists", { kind: "directory" });
					parentDirs(path);
					dirs.add(path);
					return { path };
				case "workspace.deletePath":
					for (const key of [...files.keys()]) if (key === path || key.startsWith(`${path}/`)) files.delete(key);
					for (const key of [...dirs]) if (key === path || key.startsWith(`${path}/`)) dirs.delete(key);
					return { path, kind: "directory" };
				case "workspace.uploadStart": {
					if (dirs.has(path)) throw new PierProtocolError("CONFLICT", "A directory exists", { kind: "directory" });
					if (files.has(path)) throw new PierProtocolError("CONFLICT", "File exists", { kind: "file" });
					const uploadId = `u${++next}`;
					uploads.set(uploadId, { path, chunks: [], received: 0 });
					return { uploadId, path, chunkBytes: 4 * 1024 * 1024 };
				}
				case "workspace.uploadChunk": {
					const upload = uploads.get(params.uploadId as string);
					if (!upload) throw new PierProtocolError("NOT_FOUND", "Upload not found");
					const bytes = Buffer.from(params.data as string, "base64");
					upload.chunks.push(bytes);
					upload.received += bytes.length;
					return { received: upload.received };
				}
				case "workspace.uploadFinish": {
					const upload = uploads.get(params.uploadId as string);
					if (!upload) throw new PierProtocolError("NOT_FOUND", "Upload not found");
					uploads.delete(params.uploadId as string);
					if (files.has(upload.path)) throw new PierProtocolError("CONFLICT", "File exists", { kind: "file" });
					parentDirs(upload.path);
					files.set(upload.path, Buffer.concat(upload.chunks).toString());
					return { path: upload.path, size: upload.received, modifiedAt: "" };
				}
				case "workspace.uploadCancel":
					return { cancelled: uploads.delete(params.uploadId as string) };
				default:
					throw new Error(`unexpected ${method}`);
			}
		},
	};
	const inserted: Array<{ draft: string; path: string; directory: boolean }> = [];
	const store = {
		fileTransferClient: () => client,
		nodeClient: () => client,
		getState: () => ({ nodes: { local: { hostInfo: { protocolVersion: options.protocol ?? "1.83" } } } }),
		nodeOf: () => "local",
		insertFileIntoComposer: (draft: string, path: string, directory = false) => {
			inserted.push({ draft, path, directory });
		},
		toast: vi.fn(),
		bumpFiles: vi.fn(),
	} as unknown as PierStore & { toast: ReturnType<typeof vi.fn>; bumpFiles: ReturnType<typeof vi.fn> };
	return { store, files, dirs, calls, inserted };
}

function folder(name: string, files: Record<string, string>): LocalAttachment {
	return {
		name,
		directory: true,
		files: Object.entries(files).map(([path, text]) => ({ file: new File([text], path.split("/").pop() ?? ""), path })),
	};
}

beforeEach(() => {
	for (const upload of composerUploads.snapshot()) composerUploads.remove(upload.id);
});

describe("uploadComposerAttachments", () => {
	it("uploads files into the ignored attachments folder and inserts their chips", async () => {
		const host = fakeHost();
		await uploadComposerAttachments(
			host.store,
			"s1",
			"w1",
			localFileAttachments([new File(["pdf"], "report.pdf"), new File(["again"], "report.pdf")]),
		);
		expect(host.files.get(".pier/attachments/.gitignore")).toBe(ATTACHMENTS_IGNORE_TEXT);
		expect(host.files.get(".pier/attachments/report.pdf")).toBe("pdf");
		expect(host.files.get(".pier/attachments/report-2.pdf")).toBe("again");
		expect(host.inserted).toEqual([
			{ draft: "s1", path: ".pier/attachments/report.pdf", directory: false },
			{ draft: "s1", path: ".pier/attachments/report-2.pdf", directory: false },
		]);
		expect(composerUploads.snapshot()).toEqual([]);
		expect(host.store.bumpFiles).toHaveBeenCalledWith("w1");
		expect(attachmentsElsewhere("s1", "w1", [".pier/attachments/report.pdf"])).toEqual([]);
		expect(attachmentsElsewhere("s1", "w2", [".pier/attachments/report.pdf", "src/main.ts"])).toEqual([
			".pier/attachments/report.pdf",
		]);
	});

	it("avoids names already in the folder, and keeps its ignore file", async () => {
		const host = fakeHost();
		host.dirs.add(".pier");
		host.dirs.add(".pier/attachments");
		host.files.set(".pier/attachments/.gitignore", "mine");
		host.files.set(".pier/attachments/NOTES.md", "old");
		await uploadComposerAttachments(host.store, "s1", "w1", localFileAttachments([new File(["new"], "notes.md")]));
		expect(host.files.get(".pier/attachments/.gitignore")).toBe("mine");
		expect(host.files.get(".pier/attachments/notes-2.md")).toBe("new");
		expect(host.inserted.map((i) => i.path)).toEqual([".pier/attachments/notes-2.md"]);
	});

	it("takes the next name when another upload got there first", async () => {
		const host = fakeHost({
			hook: ({ method }) => {
				if (method === "workspace.uploadFinish" && !host.files.has(".pier/attachments/a.txt")) {
					host.files.set(".pier/attachments/a.txt", "theirs");
				}
			},
		});
		await uploadComposerAttachments(host.store, "s1", "w1", localFileAttachments([new File(["ours"], "a.txt")]));
		expect(host.files.get(".pier/attachments/a.txt")).toBe("theirs");
		expect(host.files.get(".pier/attachments/a-2.txt")).toBe("ours");
		expect(host.inserted.map((i) => i.path)).toEqual([".pier/attachments/a-2.txt"]);
	});

	it("uploads a folder with its structure and inserts a folder chip", async () => {
		const host = fakeHost();
		host.dirs.add(".pier");
		host.dirs.add(".pier/attachments");
		host.dirs.add(".pier/attachments/logs");
		await uploadComposerAttachments(host.store, "s1", "w1", [folder("logs", { "a.log": "a", "sub/b.log": "b" })]);
		expect(host.calls.find((c) => c.method === "workspace.createDirectory")?.params.path).toBe(
			".pier/attachments/logs-2",
		);
		expect(host.files.get(".pier/attachments/logs-2/a.log")).toBe("a");
		expect(host.files.get(".pier/attachments/logs-2/sub/b.log")).toBe("b");
		expect(host.inserted).toEqual([{ draft: "s1", path: ".pier/attachments/logs-2", directory: true }]);
	});

	it("uploads folders to hosts that cannot create folders on their own", async () => {
		const host = fakeHost({ protocol: "1.30" });
		await uploadComposerAttachments(host.store, "s1", "w1", [folder("logs", { "a.log": "a" })]);
		expect(host.calls.some((c) => c.method === "workspace.createDirectory")).toBe(false);
		expect(host.files.get(".pier/attachments/logs/a.log")).toBe("a");
	});

	it("stops a cancelled upload and removes the part of a folder that got there", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let chunks = 0;
		const host = fakeHost({
			hook: async ({ method }) => {
				if (method === "workspace.uploadChunk" && ++chunks === 2) await gate;
			},
		});
		const big = new Uint8Array(TRANSFER_CHUNK_BYTES * 3);
		const done = uploadComposerAttachments(host.store, "s1", "w1", [
			{
				name: "data",
				directory: true,
				files: [
					{ file: new File(["small"], "a.txt"), path: "a.txt" },
					{ file: new File([big], "big.bin"), path: "big.bin" },
				],
			},
		]);
		await vi.waitFor(() => expect(chunks).toBe(2));
		const [upload] = composerUploads.snapshot();
		expect(upload?.state).toBe("uploading");
		composerUploads.cancel(upload?.id ?? 0);
		release();
		await done;
		expect(composerUploads.snapshot()).toEqual([]);
		expect(host.inserted).toEqual([]);
		expect(host.calls.some((c) => c.method === "workspace.uploadCancel")).toBe(true);
		expect([...host.files.keys()].filter((path) => path.startsWith(".pier/attachments/data"))).toEqual([]);
		expect(host.store.toast).not.toHaveBeenCalled();
	});

	it("keeps a failed upload until it is removed, and goes on with the rest", async () => {
		const host = fakeHost({
			hook: ({ method, params }) => {
				if (method === "workspace.uploadStart" && params.path === ".pier/attachments/locked.txt") {
					throw new PierProtocolError("FORBIDDEN", "Permission denied");
				}
			},
		});
		await uploadComposerAttachments(
			host.store,
			"s1",
			"w1",
			localFileAttachments([new File(["x"], "locked.txt"), new File(["y"], "ok.txt")]),
		);
		const [failed] = composerUploads.snapshot();
		expect(failed).toMatchObject({ name: "locked.txt", state: "error", error: "没有权限，或路径位于工作区之外" });
		expect(host.store.toast).toHaveBeenCalledWith("error", "上传「locked.txt」失败：没有权限，或路径位于工作区之外");
		expect(host.inserted.map((i) => i.path)).toEqual([".pier/attachments/ok.txt"]);
		composerUploads.cancel(failed?.id ?? 0);
		expect(composerUploads.snapshot()).toEqual([]);
	});

	it("tells why when the computer cannot take uploads", async () => {
		const host = fakeHost();
		(host.store as unknown as { fileTransferClient: () => never }).fileTransferClient = () => {
			throw new Error("那台电脑的 Pier 版本过旧，不支持上传和下载文件，请先更新它");
		};
		await uploadComposerAttachments(host.store, "s1", "w1", localFileAttachments([new File(["x"], "a.txt")]));
		expect(host.store.toast).toHaveBeenCalledWith(
			"error",
			"那台电脑的 Pier 版本过旧，不支持上传和下载文件，请先更新它",
		);
		expect(composerUploads.snapshot()).toEqual([]);
	});
});

describe("isMessageImage", () => {
	it("sends the image types models take, and uploads the rest", () => {
		const image = (type: string, size = 10) =>
			localFileAttachments([new File([new Uint8Array(size)], "x", { type })])[0] as LocalAttachment;
		expect(isMessageImage(image("image/png"))).toBe(true);
		expect(isMessageImage(image("image/webp"))).toBe(true);
		expect(isMessageImage(image("image/svg+xml"))).toBe(false);
		expect(isMessageImage(image("image/heic"))).toBe(false);
		expect(isMessageImage(image("application/pdf"))).toBe(false);
		expect(isMessageImage(image("image/png", 20 * 1024 * 1024 + 1))).toBe(false);
		expect(isMessageImage(folder("shots", { "a.png": "" }))).toBe(false);
	});
});

describe("checkAttachments", () => {
	it("leaves out empty and huge folders, and more than the limit at once", () => {
		const many = localFileAttachments(Array.from({ length: MAX_ATTACHMENTS + 2 }, (_, i) => new File([""], `${i}`)));
		const huge = folder(
			"huge",
			Object.fromEntries(Array.from({ length: MAX_ATTACHED_FOLDER_FILES + 1 }, (_, i) => [`${i}.txt`, ""])),
		);
		const { accepted, warnings } = checkAttachments([folder("empty", {}), huge, ...many]);
		expect(accepted).toHaveLength(MAX_ATTACHMENTS);
		expect(warnings).toEqual([
			"文件夹「empty」是空的，已忽略",
			`文件夹「huge」中的文件超过 ${MAX_ATTACHED_FOLDER_FILES} 个，请压缩后再添加，或在文件面板中上传`,
			`一次最多添加 ${MAX_ATTACHMENTS} 个文件，其余 2 个已忽略`,
		]);
	});
});
