/**
 * File uploads into workspaces (`workspace.upload*`, 1.21).
 *
 * An upload is written to a hidden temporary file next to its destination and moved into place
 * only once every byte arrived, so an interrupted upload never leaves a half-written file under
 * the real name. Only the current connection may write, finish or cancel. Opt-in uploads can
 * transfer ownership to another connection of the same device presenting the original key.
 */
import { randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { lstat, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PierProtocolError, type WorkspaceFileWriteResult, type WorkspaceUploadStart } from "@pier/protocol";
import {
	ensureWorkspaceDirectory,
	fsError,
	normalizeRelativePath,
	resolveInside,
	workspaceRealRoot,
} from "./workspace-files.ts";

/** Largest decoded `data` of one `workspace.uploadChunk`. */
export const MAX_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
/** Largest file accepted by `workspace.uploadStart`. */
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024 * 1024;
/** Uploads in progress per connection. */
export const MAX_UPLOADS_PER_CONNECTION = 8;
/** An upload that receives nothing for this long is cancelled. */
export const UPLOAD_IDLE_MS = 5 * 60 * 1000;

const TEMP_SUFFIX = ".pier-upload";
const MAX_RECEIPTS = 1024;

interface UploadResume {
	/** From the authenticated connection, never from request parameters. */
	peer: string;
	key: string;
	uploadId?: string;
}

interface UploadRequest {
	owner: string | undefined;
	workspaceRoot: string;
	relPath: string;
	size: number;
	overwrite: boolean;
	resume?: UploadResume;
}

interface Upload extends UploadRequest {
	id: string;
	/** Real path of the destination's directory. */
	dir: string;
	name: string;
	temp: string;
	handle: FileHandle;
	received: number;
	busy?: "writing" | "finishing";
	timer: ReturnType<typeof setTimeout>;
}

function busy(): never {
	throw new PierProtocolError("CONFLICT", "Upload is busy with another request", { reason: "UPLOAD_BUSY" });
}

function missing(): never {
	throw new PierProtocolError("NOT_FOUND", "Upload not found; it may have expired or been cancelled");
}

function sameKey(a: UploadRequest, b: UploadRequest): boolean {
	return !!a.resume && a.resume.peer === b.resume?.peer && a.resume.key === b.resume.key;
}

function checkTarget(a: UploadRequest, b: UploadRequest): void {
	if (
		a.workspaceRoot !== b.workspaceRoot ||
		a.relPath !== b.relPath ||
		a.size !== b.size ||
		a.overwrite !== b.overwrite
	) {
		throw new PierProtocolError("CONFLICT", "Upload target changed");
	}
}

export interface WorkspaceUploadsOptions {
	idleMs?: number;
	log?: (message: string) => void;
}

/** What is at `path` now, without following a final symlink's target kind for files. */
async function existing(path: string): Promise<"none" | "directory" | "file"> {
	try {
		const info = await stat(path);
		return info.isDirectory() ? "directory" : "file";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			// A dangling symlink still occupies the name.
			try {
				await lstat(path);
				return "file";
			} catch {
				return "none";
			}
		}
		throw error;
	}
}

export class WorkspaceUploads {
	private readonly uploads = new Map<string, Upload>();
	private readonly starting = new Set<UploadRequest>();
	/** A lost finish reply must not cause another rename, even with overwrite enabled. */
	private readonly receipts = new Map<
		string,
		{ request: UploadRequest; result: WorkspaceFileWriteResult; target: string; expires: number }
	>();
	private readonly idleMs: number;
	private readonly log: (message: string) => void;
	private closed = false;

	constructor(options: WorkspaceUploadsOptions = {}) {
		this.idleMs = options.idleMs ?? UPLOAD_IDLE_MS;
		this.log = options.log ?? (() => {});
	}

	get count(): number {
		return this.uploads.size;
	}

	async start(
		owner: string,
		workspaceRoot: string,
		path: string,
		size: number,
		overwrite = false,
		resume?: UploadResume,
	): Promise<WorkspaceUploadStart> {
		if (this.closed) throw new PierProtocolError("CONFLICT", "Host is shutting down");
		const relPath = normalizeRelativePath(path);
		if (!relPath) throw new PierProtocolError("BAD_REQUEST", "Not a file: .");
		if (!Number.isSafeInteger(size) || size < 0) throw new PierProtocolError("BAD_REQUEST", "Invalid size");
		if (size > MAX_UPLOAD_BYTES) {
			throw new PierProtocolError("BAD_REQUEST", `File is larger than ${MAX_UPLOAD_BYTES} bytes`);
		}
		const request = { owner, workspaceRoot, relPath, size, overwrite, resume };
		if (resume?.uploadId) {
			const receipt = this.receipts.get(resume.uploadId);
			if (receipt && receipt.expires > Date.now() && sameKey(request, receipt.request)) {
				checkTarget(request, receipt.request);
				// A move can delete its source after this response. Never acknowledge a stale copy.
				const info = await lstat(receipt.target).catch(() => undefined);
				if (!info?.isFile() || info.size !== size || info.mtime.toISOString() !== receipt.result.modifiedAt) {
					throw new PierProtocolError("CONFLICT", "Upload target changed");
				}
				return {
					uploadId: resume.uploadId,
					path: relPath,
					chunkBytes: MAX_UPLOAD_CHUNK_BYTES,
					received: size,
					finished: receipt.result,
				};
			}
			const upload = this.uploads.get(resume.uploadId);
			if (!upload || !sameKey(request, upload)) missing();
			return this.reattach(upload, request);
		}
		let mine = 0;
		// A retry can arrive while the first start is still opening the file, or after its
		// reply was lost. Reserve the slot before awaiting I/O and never create a second file.
		for (const upload of this.starting) {
			if (sameKey(request, upload)) busy();
			if (upload.owner === owner || (resume && resume.peer === upload.resume?.peer)) mine++;
		}
		for (const upload of this.uploads.values()) {
			if (sameKey(request, upload)) return this.reattach(upload, request);
			if (upload.owner === owner || (resume && resume.peer === upload.resume?.peer)) mine++;
		}
		if (mine >= MAX_UPLOADS_PER_CONNECTION) {
			throw new PierProtocolError("CONFLICT", `At most ${MAX_UPLOADS_PER_CONNECTION} uploads at a time`);
		}
		this.starting.add(request);
		try {
			return await this.create(request);
		} finally {
			this.starting.delete(request);
		}
	}

	private reattach(upload: Upload, request: UploadRequest): WorkspaceUploadStart {
		checkTarget(upload, request);
		if (upload.busy) busy();
		upload.owner = request.owner;
		clearTimeout(upload.timer);
		upload.timer = this.idleTimer(upload.id);
		return { uploadId: upload.id, path: upload.relPath, chunkBytes: MAX_UPLOAD_CHUNK_BYTES, received: upload.received };
	}

	private async create(request: UploadRequest): Promise<WorkspaceUploadStart> {
		const { workspaceRoot, relPath, overwrite } = request;
		const segments = relPath.split("/");
		const name = segments.pop() as string;
		const root = await workspaceRealRoot(workspaceRoot);
		const dir = await ensureWorkspaceDirectory(root, segments);
		const target = join(dir, name);
		let kind: Awaited<ReturnType<typeof existing>>;
		try {
			kind = await existing(target);
		} catch (error) {
			fsError(error, relPath);
		}
		if (kind === "directory") throw new PierProtocolError("CONFLICT", `A directory exists at ${relPath}`, { kind });
		if (kind === "file" && !overwrite) throw new PierProtocolError("CONFLICT", `File exists: ${relPath}`, { kind });
		const id = randomUUID();
		const temp = join(dir, `.${name.slice(0, 80)}.${id.slice(0, 8)}${TEMP_SUFFIX}`);
		let handle: FileHandle;
		try {
			handle = await open(temp, "wx");
		} catch (error) {
			fsError(error, relPath);
		}
		const upload: Upload = {
			...request,
			id,
			dir,
			name,
			temp,
			handle,
			received: 0,
			timer: this.idleTimer(id),
		};
		this.uploads.set(id, upload);
		if (this.closed || !this.starting.has(request)) {
			await this.discard(upload);
			missing();
		}
		return {
			uploadId: id,
			path: relPath,
			chunkBytes: MAX_UPLOAD_CHUNK_BYTES,
			...(request.resume ? { received: 0 } : {}),
		};
	}

	async chunk(owner: string, uploadId: string, offset: number, data: string): Promise<{ received: number }> {
		const upload = this.take(owner, uploadId);
		try {
			if (offset !== upload.received) {
				throw new PierProtocolError("CONFLICT", `Expected offset ${upload.received}`, { received: upload.received });
			}
			const bytes = Buffer.from(data, "base64");
			if (bytes.length > MAX_UPLOAD_CHUNK_BYTES) {
				throw new PierProtocolError("BAD_REQUEST", `Chunk is larger than ${MAX_UPLOAD_CHUNK_BYTES} bytes`);
			}
			if (upload.received + bytes.length > upload.size) {
				throw new PierProtocolError("BAD_REQUEST", "More data than the announced size");
			}
			let written = 0;
			while (written < bytes.length) {
				const { bytesWritten } = await upload.handle.write(bytes, written, bytes.length - written, offset + written);
				if (!bytesWritten) throw new Error("Could not write upload chunk");
				written += bytesWritten;
			}
			upload.received += bytes.length;
			return { received: upload.received };
		} catch (error) {
			if (error instanceof PierProtocolError) throw error;
			await this.discard(upload);
			fsError(error, upload.relPath);
		} finally {
			upload.busy = undefined;
		}
	}

	async finish(owner: string, uploadId: string): Promise<WorkspaceFileWriteResult> {
		const upload = this.take(owner, uploadId);
		if (upload.received !== upload.size) {
			upload.busy = undefined;
			throw new PierProtocolError("BAD_REQUEST", `Received ${upload.received} of ${upload.size} bytes`, {
				received: upload.received,
			});
		}
		upload.busy = "finishing";
		clearTimeout(upload.timer);
		const target = join(upload.dir, upload.name);
		try {
			// The destination directory (including a symlink) may have changed while offline.
			const root = await workspaceRealRoot(upload.workspaceRoot);
			const parent = await resolveInside(root, dirname(upload.relPath), "directory");
			if (parent !== upload.dir) throw new PierProtocolError("CONFLICT", "Upload target changed");
			const temp = await lstat(upload.temp);
			const file = await upload.handle.stat();
			if (!temp.isFile() || temp.dev !== file.dev || temp.ino !== file.ino || file.size !== upload.size) {
				throw new PierProtocolError("CONFLICT", "Upload temporary file changed");
			}
			await upload.handle.close();
			const kind = await existing(target);
			if (kind === "directory") {
				throw new PierProtocolError("CONFLICT", `A directory exists at ${upload.relPath}`, { kind });
			}
			if (kind === "file" && !upload.overwrite) {
				throw new PierProtocolError("CONFLICT", `File exists: ${upload.relPath}`, { kind });
			}
			await rename(upload.temp, target);
			const info = await stat(target);
			const result = { path: upload.relPath, size: info.size, modifiedAt: info.mtime.toISOString() };
			if (upload.resume && !this.closed) {
				const { owner, workspaceRoot, relPath, size, overwrite, resume } = upload;
				const request = { owner, workspaceRoot, relPath, size, overwrite, resume };
				const now = Date.now();
				for (const [id, receipt] of this.receipts) {
					if (receipt.expires > now && this.receipts.size < MAX_RECEIPTS) break;
					this.receipts.delete(id);
				}
				this.receipts.set(uploadId, { request, result, target, expires: now + this.idleMs });
			}
			return result;
		} catch (error) {
			await upload.handle.close().catch(() => {});
			await rm(upload.temp, { force: true }).catch(() => {});
			if (error instanceof PierProtocolError) throw error;
			fsError(error, upload.relPath);
		} finally {
			this.forget(upload);
		}
	}

	async cancel(owner: string, uploadId: string): Promise<{ cancelled: boolean }> {
		const upload = this.uploads.get(uploadId);
		if (!upload || upload.owner !== owner || upload.busy === "finishing") return { cancelled: false };
		await this.discard(upload);
		return { cancelled: true };
	}

	/** Legacy uploads die with the connection. Resumable ones keep their idle deadline. */
	connectionClosed(owner: string): void {
		for (const request of this.starting) {
			if (request.owner === owner && !request.resume) this.starting.delete(request);
		}
		for (const upload of [...this.uploads.values()]) {
			if (upload.owner !== owner) continue;
			if (upload.resume) upload.owner = undefined;
			else void this.discard(upload);
		}
	}

	async shutdown(): Promise<void> {
		this.closed = true;
		this.receipts.clear();
		await Promise.all([...this.uploads.values()].map((upload) => this.discard(upload)));
	}

	/** Look up an upload for `owner` and mark it busy (one request at a time per upload). */
	private take(owner: string, uploadId: string): Upload {
		const upload = this.uploads.get(uploadId);
		if (!upload || upload.owner !== owner) missing();
		if (upload.busy) busy();
		upload.busy = "writing";
		clearTimeout(upload.timer);
		upload.timer = this.idleTimer(upload.id);
		return upload;
	}

	private idleTimer(id: string): ReturnType<typeof setTimeout> {
		const timer = setTimeout(() => {
			const upload = this.uploads.get(id);
			if (!upload) return;
			this.log(`Upload of ${upload.relPath} expired after ${Math.round(this.idleMs / 1000)}s without data`);
			void this.discard(upload);
		}, this.idleMs);
		timer.unref?.();
		return timer;
	}

	private forget(upload: Upload): void {
		clearTimeout(upload.timer);
		this.uploads.delete(upload.id);
	}

	private async discard(upload: Upload): Promise<void> {
		if (!this.uploads.has(upload.id) || upload.busy === "finishing") return;
		this.forget(upload);
		await upload.handle.close().catch(() => {});
		await rm(upload.temp, { force: true }).catch(() => {});
	}
}
