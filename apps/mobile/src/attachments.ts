/**
 * Files attached to a message on the phone: uploaded into the workspace's `.pier/attachments` (see
 * `@pier/chat-state`'s `attachments.ts`) and referred to after the message's text, where the agent
 * reads them by path and the transcript shows them as file chips.
 */
import { type AttachmentNames, MAX_ATTACHMENTS, prepareAttachments, uploadAttachment } from "@pier/chat-state";
import { PierProtocolError } from "@pier/protocol";
import type { MobileStore, UploadSource } from "./store.ts";
import type { PickedFile } from "./transfers.ts";

/** A file attached in the composer: being uploaded, in the workspace, or failed. */
export interface PhoneAttachment {
	id: number;
	name: string;
	size: number;
	sent: number;
	state: "uploading" | "done" | "error";
	/** Workspace path, once uploaded. */
	path?: string;
	error?: string;
}

let nextId = 1;

/** New attachment entries for picked files, at most `MAX_ATTACHMENTS` at once. */
export function phoneAttachments(files: readonly PickedFile[]): PhoneAttachment[] {
	return files
		.slice(0, MAX_ATTACHMENTS)
		.map((file) => ({ id: nextId++, name: file.name, size: file.size, sent: 0, state: "uploading" }));
}

function textSource(text: string): UploadSource {
	const bytes = new TextEncoder().encode(text);
	let offset = 0;
	return {
		size: bytes.length,
		read: (length) => {
			const part = bytes.subarray(offset, offset + length);
			offset += part.length;
			return part;
		},
	};
}

class Removed extends Error {}

function errorText(error: unknown): string {
	if (error instanceof PierProtocolError && error.code === "FORBIDDEN") return "没有权限，或路径位于工作区之外";
	return error instanceof Error ? error.message : String(error);
}

/**
 * Upload picked files (paired with their entries from `phoneAttachments`) one at a time, reporting
 * each one's progress and result through `update`. An entry for which `removed` returns true stops
 * after its current chunk.
 */
export async function uploadPhoneAttachments(
	store: MobileStore,
	workspaceId: string,
	files: ReadonlyArray<{ file: PickedFile; attachment: PhoneAttachment }>,
	update: (id: number, patch: Partial<PhoneAttachment>) => void,
	removed: (id: number) => boolean,
): Promise<void> {
	let names: AttachmentNames | undefined;
	for (const { file, attachment } of files) {
		if (removed(attachment.id)) continue;
		try {
			names ??= await prepareAttachments({
				list: async (path) => (await store.listFiles(workspaceId, path)).entries.map((entry) => entry.name),
				create: async (path, text) => {
					await store.uploadFile(workspaceId, path, textSource(text));
				},
			});
			const path = await uploadAttachment(names, file.name, false, async (path) => {
				const source = file.open();
				try {
					await store.uploadFile(workspaceId, path, source, {
						onProgress: (sent) => {
							if (removed(attachment.id)) throw new Removed();
							update(attachment.id, { sent });
						},
					});
				} finally {
					source.close();
				}
			});
			update(attachment.id, { state: "done", sent: attachment.size, path });
		} catch (error) {
			if (!(error instanceof Removed)) update(attachment.id, { state: "error", error: errorText(error) });
		}
	}
}
