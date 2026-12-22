/**
 * Files put into a composer from this computer (picked, pasted or dropped). Images of the types every
 * model takes go with the message as images. Everything else is uploaded into the workspace's
 * `.pier/attachments` (see `@pier/chat-state`'s `attachments.ts`) and becomes a file chip at the caret
 * once it is there, so the agent reads it by path. Uploads show above the text with their progress,
 * and the message waits for them. They belong to a draft, not to a mounted composer: one that ends
 * while its session is not on screen lands in the saved draft.
 */
import {
	type AttachmentNames,
	isPathTaken,
	MAX_ATTACHED_FOLDER_FILES,
	MAX_ATTACHMENTS,
	prepareAttachments,
	uploadAttachment,
} from "@pier/chat-state";
import type { PierClient, TransferConnection } from "@pier/client";
import { useMemo, useSyncExternalStore } from "react";
import {
	CancelledError,
	entryUploadItems,
	fileConnection,
	transferErrorMessage,
	uploadBlob,
} from "./file-transfers.ts";
import { hostSpeaksMinor } from "./settings-target.ts";
import type { PierStore } from "./store.tsx";

/** Images up to this size go with the message; larger ones are uploaded as files. */
export const MAX_MESSAGE_IMAGE_BYTES = 20 * 1024 * 1024;
/** The image types model APIs take; others (SVG, HEIC, TIFF, BMP…) are uploaded as files. */
const MESSAGE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** A local file, or a folder with the files in it, put into a composer. */
export interface LocalAttachment {
	name: string;
	directory: boolean;
	/** Its files, with their paths inside the folder (`""` for a file on its own). */
	files: Array<{ file: File; path: string }>;
}

/** Whether a file goes with the message as an image rather than being uploaded. */
export function isMessageImage(attachment: LocalAttachment): boolean {
	const file = !attachment.directory && attachment.files.length === 1 ? attachment.files[0]?.file : undefined;
	return !!file && MESSAGE_IMAGE_TYPES.has(file.type) && file.size <= MAX_MESSAGE_IMAGE_BYTES;
}

/** Files picked in a file input or pasted. */
export function localFileAttachments(files: Iterable<File>): LocalAttachment[] {
	return [...files].map((file) => ({ name: file.name, directory: false, files: [{ file, path: "" }] }));
}

/**
 * What was dropped from outside the page, folders walked. Call it synchronously in the `drop`
 * handler (the data transfer is only readable there); the returned function reads the files.
 */
export function droppedAttachments(data: DataTransfer): () => Promise<LocalAttachment[]> {
	const entries = [...data.items]
		.filter((item) => item.kind === "file")
		.map((item) => item.webkitGetAsEntry?.())
		.filter((entry): entry is FileSystemEntry => Boolean(entry));
	const files = [...data.files];
	return async () => {
		if (!entries.length) return localFileAttachments(files);
		const out: LocalAttachment[] = [];
		for (const entry of entries) {
			const items = await entryUploadItems(entry, entry.name);
			out.push({
				name: entry.name,
				directory: entry.isDirectory,
				files: items.map(({ file, path }) => ({
					file,
					path: entry.isDirectory ? path.slice(entry.name.length + 1) : "",
				})),
			});
		}
		return out;
	};
}

/**
 * What to upload of `attachments`, with a warning for each one left out: at most
 * `MAX_ATTACHMENTS` at once, no empty folders and no folders of more than
 * `MAX_ATTACHED_FOLDER_FILES` files.
 */
export function checkAttachments(attachments: readonly LocalAttachment[]): {
	accepted: LocalAttachment[];
	warnings: string[];
} {
	const warnings: string[] = [];
	const accepted: LocalAttachment[] = [];
	for (const attachment of attachments) {
		if (attachment.directory && !attachment.files.length) {
			warnings.push(`文件夹「${attachment.name}」是空的，已忽略`);
		} else if (attachment.files.length > MAX_ATTACHED_FOLDER_FILES) {
			warnings.push(
				`文件夹「${attachment.name}」中的文件超过 ${MAX_ATTACHED_FOLDER_FILES} 个，请压缩后再添加，或在文件面板中上传`,
			);
		} else accepted.push(attachment);
	}
	if (accepted.length > MAX_ATTACHMENTS) {
		warnings.push(`一次最多添加 ${MAX_ATTACHMENTS} 个文件，其余 ${accepted.length - MAX_ATTACHMENTS} 个已忽略`);
		accepted.length = MAX_ATTACHMENTS;
	}
	return { accepted, warnings };
}

/** One file or folder being uploaded from a composer. */
export interface ComposerUpload {
	id: number;
	/** The draft it goes into: a session id or `NEW_CHAT_DRAFT`. */
	draft: string;
	workspaceId: string;
	name: string;
	directory: boolean;
	total: number;
	done: number;
	/** `queued`: waiting for the uploads before it; failed ones stay until removed. */
	state: "queued" | "uploading" | "error";
	error?: string;
}

class ComposerUploads {
	private items: ComposerUpload[] = [];
	private readonly listeners = new Set<() => void>();
	private readonly cancelled = new Set<number>();
	private nextId = 1;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	snapshot = (): readonly ComposerUpload[] => this.items;

	add(upload: Omit<ComposerUpload, "id" | "done" | "state">): ComposerUpload {
		const item: ComposerUpload = { ...upload, id: this.nextId++, done: 0, state: "queued" };
		this.items = [...this.items, item];
		this.emit();
		return item;
	}

	update(id: number, patch: Partial<ComposerUpload>): void {
		this.items = this.items.map((item) => (item.id === id ? { ...item, ...patch } : item));
		this.emit();
	}

	remove(id: number): void {
		this.cancelled.delete(id);
		const before = this.items.length;
		this.items = this.items.filter((item) => item.id !== id);
		if (this.items.length !== before) this.emit();
	}

	/** Stop an upload (it leaves once it stopped), or remove a failed one. */
	cancel(id: number): void {
		const item = this.items.find((upload) => upload.id === id);
		if (!item) return;
		if (item.state === "error") this.remove(id);
		else this.cancelled.add(id);
	}

	isCancelled(id: number): boolean {
		return this.cancelled.has(id);
	}

	private emit(): void {
		for (const listener of this.listeners) listener();
	}
}

export const composerUploads = new ComposerUploads();

/** The uploads of one draft, oldest first. */
export function useComposerUploads(draft: string): ComposerUpload[] {
	const all = useSyncExternalStore(composerUploads.subscribe, composerUploads.snapshot);
	return useMemo(() => all.filter((upload) => upload.draft === draft), [all, draft]);
}

/** Uploads into one workspace run one after another, so each batch sees the names before it. */
const queues = new Map<string, Promise<void>>();

/** The workspace each uploaded attachment went into, by draft and path (see `attachmentsElsewhere`). */
const landed = new Map<string, string>();

function landedKey(draft: string, path: string): string {
	return `${draft}\u0000${path.replace(/\/+$/, "")}`;
}

/**
 * The attachments among a draft's file references that were uploaded into another workspace than
 * `workspaceId`: a new chat can still change its workspace after files were attached.
 */
export function attachmentsElsewhere(draft: string, workspaceId: string, paths: readonly string[]): string[] {
	return paths.filter((path) => {
		const where = landed.get(landedKey(draft, path));
		return where !== undefined && where !== workspaceId;
	});
}

/**
 * Upload attachments into a workspace for a draft, one at a time; each becomes a file chip in the
 * draft once it is there (`PierStore.insertFileIntoComposer`). Resolves once all of them ended.
 */
export function uploadComposerAttachments(
	store: PierStore,
	draft: string,
	workspaceId: string,
	attachments: readonly LocalAttachment[],
): Promise<void> {
	if (!attachments.length) return Promise.resolve();
	let client: PierClient;
	try {
		client = store.fileTransferClient(workspaceId);
	} catch (error) {
		store.toast("error", transferErrorMessage(error));
		return Promise.resolve();
	}
	const current = fileConnection(store, store.nodeOf(workspaceId), client);
	const items = attachments.map((attachment) => ({
		attachment,
		upload: composerUploads.add({
			draft,
			workspaceId,
			name: attachment.name,
			directory: attachment.directory,
			total: attachment.files.reduce((sum, { file }) => sum + file.size, 0),
		}),
	}));
	const run = async () => {
		// Creating the folder first (1.40) makes sure an attached folder never goes into one that exists.
		const createsFolders = hostSpeaksMinor(store.getState().nodes[store.nodeOf(workspaceId)]?.hostInfo, 40);
		let names: AttachmentNames | undefined;
		for (const { attachment, upload } of items) {
			if (composerUploads.isCancelled(upload.id)) {
				composerUploads.remove(upload.id);
				continue;
			}
			composerUploads.update(upload.id, { state: "uploading" });
			const connection: TransferConnection = {
				current,
				checkpoint: () => {
					if (composerUploads.isCancelled(upload.id)) throw new CancelledError();
				},
			};
			try {
				names ??= await prepareAttachments({
					list: async (path) => {
						const active = current();
						if (!active) throw new Error("主机未连接");
						return (await active.request("workspace.files", { workspaceId, path })).entries.map((e) => e.name);
					},
					create: async (path, text) => {
						await uploadBlob(connection, { workspaceId }, path, new Blob([text]));
					},
				});
				const path = await uploadOne(connection, workspaceId, names, attachment, upload.id, createsFolders);
				composerUploads.remove(upload.id);
				landed.set(landedKey(draft, path), workspaceId);
				store.insertFileIntoComposer(draft, path, attachment.directory);
			} catch (error) {
				if (error instanceof CancelledError) composerUploads.remove(upload.id);
				else {
					const message = uploadErrorMessage(error);
					composerUploads.update(upload.id, { state: "error", error: message });
					store.toast("error", `上传「${attachment.name}」失败：${message}`);
				}
			}
		}
		store.bumpFiles(workspaceId);
	};
	const next = (queues.get(workspaceId) ?? Promise.resolve()).then(run);
	const tail = next.catch(() => {});
	queues.set(workspaceId, tail);
	void tail.then(() => {
		if (queues.get(workspaceId) === tail) queues.delete(workspaceId);
	});
	return tail;
}

/** Upload one file or folder under a free name; resolves to its workspace path. */
async function uploadOne(
	connection: TransferConnection,
	workspaceId: string,
	names: AttachmentNames,
	attachment: LocalAttachment,
	id: number,
	createsFolders: boolean,
): Promise<string> {
	/** A folder with some of its files in it, to remove when the rest does not get there. */
	let partial: string | undefined;
	try {
		return await uploadAttachment(names, attachment.name, attachment.directory, async (path) => {
			if (attachment.directory && createsFolders) {
				const client = connection.current();
				if (!client) throw new Error("主机未连接");
				await client.request("workspace.createDirectory", { workspaceId, path });
				partial = path;
			}
			let done = 0;
			for (const [index, { file, path: inner }] of attachment.files.entries()) {
				const target = attachment.directory ? `${path}/${inner}` : path;
				try {
					await uploadBlob(connection, { workspaceId }, target, file, {
						onProgress: (sent) => composerUploads.update(id, { done: done + sent }),
					});
				} catch (error) {
					// Only the first file of a folder that was not created first can find the name
					// taken; a later conflict is a real failure.
					if ((index > 0 || partial) && isPathTaken(error)) throw new Error(transferErrorMessage(error));
					throw error;
				}
				if (attachment.directory) partial = path;
				done += file.size;
				composerUploads.update(id, { done });
			}
			partial = undefined;
		});
	} catch (error) {
		if (partial) {
			const folder = partial;
			void connection
				.current()
				?.request("workspace.deletePath", { workspaceId, path: folder })
				.catch(() => {});
		}
		throw error;
	}
}

function uploadErrorMessage(error: unknown): string {
	if (isPathTaken(error)) return "附件文件夹中的同名文件过多，请稍后重试";
	return transferErrorMessage(error);
}
