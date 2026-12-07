/**
 * Files attached to a message from the user's device, other than the images sent with it, are
 * uploaded into the workspace, where every agent can read them, and the message refers to them by
 * path, as to a file picked from the file panel (see `file-refs.ts`). They all go into one hidden
 * folder, `.pier/attachments`, whose own `.gitignore` keeps them out of Git without touching the
 * project's ignore files. Names stay readable for the agent: characters that some file systems do
 * not allow become "_", and a name that is taken gets a number (`report-2.pdf`).
 */
import { PierProtocolError } from "@pier/protocol";
import { fileRefMarkdown } from "./file-refs.ts";

/** Where attachments are uploaded, relative to the workspace root. */
export const ATTACHMENTS_DIR = ".pier/attachments";
/** Ignores everything in the attachments folder, itself included. */
export const ATTACHMENTS_IGNORE_FILE = `${ATTACHMENTS_DIR}/.gitignore`;
export const ATTACHMENTS_IGNORE_TEXT = "# Files attached to messages in Pier\n*\n";
/** Files and folders one pick, drop or paste attaches at most. */
export const MAX_ATTACHMENTS = 20;
/** Files one attached folder holds at most. */
export const MAX_ATTACHED_FOLDER_FILES = 1000;

const UNSAFE = /[\\/:*?"<>|\p{Cc}]/gu;
/** Device names Windows will not create, with or without an extension. */
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
const MAX_NAME = 120;
const MAX_EXTENSION = 16;
/** How many taken names one attachment tries before giving up. */
const ATTEMPTS = 5;

/** Split `name.ext` (not for folders, nor for a leading dot such as `.env`). */
function splitExtension(name: string, directory: boolean): [string, string] {
	const dot = directory ? -1 : name.lastIndexOf(".");
	return dot > 0 && name.length - dot <= MAX_EXTENSION ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}

/** `name` as a file or folder name every system accepts, kept as close to the original as possible. */
export function attachmentName(name: string, directory = false): string {
	let clean = name
		.normalize("NFC")
		.replace(/\s+/g, " ")
		.replace(UNSAFE, "_")
		.trim()
		.replace(/[. ]+$/, "")
		// A leading "-" reads as an option to the commands an agent runs on the file.
		.replace(/^-/, "_");
	if (!clean) clean = directory ? "folder" : "file";
	if (RESERVED.test(clean)) clean = `_${clean}`;
	const chars = [...clean];
	if (chars.length > MAX_NAME) {
		const [stem, extension] = splitExtension(clean, directory);
		clean = [...stem].slice(0, MAX_NAME - [...extension].length).join("") + extension;
	}
	return clean;
}

/** Compare names as case-insensitive file systems (Windows, macOS) do. */
function nameKey(name: string): string {
	return name.normalize("NFC").toLowerCase();
}

/** The names in the attachments folder, so that new attachments get free ones. */
export class AttachmentNames {
	private readonly taken = new Set<string>();

	constructor(existing: Iterable<string> = []) {
		for (const name of existing) this.taken.add(nameKey(name));
	}

	has(name: string): boolean {
		return this.taken.has(nameKey(name));
	}

	/** A free name for `name` (made safe), reserved so that it is not handed out again. */
	take(name: string, directory = false): string {
		const safe = attachmentName(name, directory);
		const [stem, extension] = splitExtension(safe, directory);
		for (let n = 1; ; n++) {
			const candidate = n === 1 ? safe : `${stem}-${n}${extension}`;
			if (!this.has(candidate)) {
				this.taken.add(nameKey(candidate));
				return candidate;
			}
		}
	}
}

/** Whether a host refused a path because something is already there (`workspace.uploadStart`). */
export function isPathTaken(error: unknown): boolean {
	if (!(error instanceof PierProtocolError) || error.code !== "CONFLICT") return false;
	const kind = (error.data as { kind?: unknown } | undefined)?.kind;
	return kind === "file" || kind === "directory" || kind === "other";
}

/** What uploading attachments needs from the workspace's computer. */
export interface AttachmentFolder {
	/** The names in a workspace directory; rejects with `NOT_FOUND` when it does not exist. */
	list(path: string): Promise<readonly string[]>;
	/** Create a small text file, never replacing one (rejects as `isPathTaken` then). */
	create(path: string, text: string): Promise<void>;
}

/** Get the attachments folder ready, ignored by Git, and read the names already in it. */
export async function prepareAttachments(folder: AttachmentFolder): Promise<AttachmentNames> {
	let existing: readonly string[] = [];
	try {
		existing = await folder.list(ATTACHMENTS_DIR);
	} catch (error) {
		if (!(error instanceof PierProtocolError && error.code === "NOT_FOUND")) throw error;
	}
	const names = new AttachmentNames(existing);
	if (!names.has(".gitignore")) {
		try {
			await folder.create(ATTACHMENTS_IGNORE_FILE, ATTACHMENTS_IGNORE_TEXT);
		} catch (error) {
			if (!isPathTaken(error)) throw error;
		}
		names.take(".gitignore");
	}
	return names;
}

/**
 * Upload one attachment (a file, or a folder of files) under a free name. `upload` writes it at the
 * given workspace path without replacing anything; when the name turned out to be taken (by an
 * upload from somewhere else) it is retried under the next one. Resolves to the path used.
 */
export async function uploadAttachment(
	names: AttachmentNames,
	name: string,
	directory: boolean,
	upload: (path: string) => Promise<void>,
): Promise<string> {
	for (let attempt = 1; ; attempt++) {
		const path = `${ATTACHMENTS_DIR}/${names.take(name, directory)}`;
		try {
			await upload(path);
			return path;
		} catch (error) {
			if (!isPathTaken(error) || attempt >= ATTEMPTS) throw error;
		}
	}
}

/**
 * A message with uploaded attachments referred to after its text, as file references the transcript
 * shows as chips (folders end with "/").
 */
export function withAttachments(text: string, paths: readonly string[]): string {
	if (!paths.length) return text;
	const refs = paths.map((path) => fileRefMarkdown(path)).join(" ");
	return text ? `${text}\n\n${refs}` : refs;
}
