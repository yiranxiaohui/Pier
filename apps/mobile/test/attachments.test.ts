import { ATTACHMENTS_IGNORE_TEXT, MAX_ATTACHMENTS } from "@pier/chat-state";
import { PierProtocolError } from "@pier/protocol";
import { describe, expect, it } from "vitest";
import { type PhoneAttachment, phoneAttachments, uploadPhoneAttachments } from "../src/attachments.ts";
import type { MobileStore, UploadSource } from "../src/store.ts";
import type { PickedFile } from "../src/transfers.ts";

function picked(name: string, text: string): PickedFile {
	const bytes = new TextEncoder().encode(text);
	return {
		name,
		size: bytes.length,
		open: () => {
			let offset = 0;
			return {
				size: bytes.length,
				read: (length) => {
					const part = bytes.subarray(offset, offset + length);
					offset += part.length;
					return part;
				},
				close: () => {},
			};
		},
	};
}

/** The workspace as `listFiles` / `uploadFile` see it; `uploadFile` never replaces a file here. */
function fakeStore(existing: Record<string, string> = {}, fail?: (path: string) => Error | undefined) {
	const files = new Map(Object.entries(existing));
	const store = {
		listFiles: async (_workspaceId: string, path: string) => {
			const names = [...files.keys()].filter((p) => p.startsWith(`${path}/`)).map((p) => p.slice(path.length + 1));
			if (!names.length) throw new PierProtocolError("NOT_FOUND", "No such directory");
			return { path, entries: names.map((name) => ({ name, path: `${path}/${name}`, kind: "file" })) };
		},
		uploadFile: async (
			_workspaceId: string,
			path: string,
			source: UploadSource,
			options: { onProgress?: (sent: number) => void } = {},
		) => {
			const error = fail?.(path);
			if (error) throw error;
			if (files.has(path)) throw new PierProtocolError("CONFLICT", "File exists", { kind: "file" });
			const bytes = source.read(source.size);
			options.onProgress?.(bytes.length);
			files.set(path, new TextDecoder().decode(bytes));
			return { path, size: bytes.length, modifiedAt: "" };
		},
	} as unknown as MobileStore;
	return { store, files };
}

async function upload(store: MobileStore, files: PickedFile[], removed = (_id: number) => false) {
	const attachments = phoneAttachments(files);
	const state = new Map<number, PhoneAttachment>(attachments.map((a) => [a.id, a]));
	await uploadPhoneAttachments(
		store,
		"w1",
		attachments.map((attachment, i) => ({ attachment, file: files[i] as PickedFile })),
		(id, patch) => state.set(id, { ...(state.get(id) as PhoneAttachment), ...patch }),
		removed,
	);
	return [...state.values()];
}

describe("uploadPhoneAttachments", () => {
	it("uploads into the ignored attachments folder under free names", async () => {
		const { store, files } = fakeStore({ ".pier/attachments/a.txt": "old" });
		const result = await upload(store, [picked("a.txt", "new"), picked("b.md", "b")]);
		expect(result.map((a) => [a.state, a.path])).toEqual([
			["done", ".pier/attachments/a-2.txt"],
			["done", ".pier/attachments/b.md"],
		]);
		expect(files.get(".pier/attachments/.gitignore")).toBe(ATTACHMENTS_IGNORE_TEXT);
		expect(files.get(".pier/attachments/a-2.txt")).toBe("new");
	});

	it("reports failures and skips removed files", async () => {
		const { store, files } = fakeStore({}, (path) =>
			path.endsWith("locked.txt") ? new PierProtocolError("FORBIDDEN", "Permission denied") : undefined,
		);
		const [first] = phoneAttachments([picked("x", "")]);
		const result = await upload(
			store,
			[picked("locked.txt", "x"), picked("gone.txt", "y"), picked("ok.txt", "z")],
			(id) => id === (first?.id ?? 0) + 2,
		);
		expect(result.map((a) => [a.name, a.state, a.error])).toEqual([
			["locked.txt", "error", "没有权限，或路径位于工作区之外"],
			["gone.txt", "uploading", undefined],
			["ok.txt", "done", undefined],
		]);
		expect(files.has(".pier/attachments/gone.txt")).toBe(false);
	});

	it("attaches at most the limit at once", () => {
		const many = Array.from({ length: MAX_ATTACHMENTS + 3 }, (_, i) => picked(`${i}.txt`, ""));
		expect(phoneAttachments(many)).toHaveLength(MAX_ATTACHMENTS);
	});
});
