/** Chunked file transfers shared by the desktop and phone. Only retry idempotent requests. */
import { randomBytes, toBase64Url } from "@pier/crypto";
import {
	PierProtocolError,
	parseProtocolVersion,
	type WorkspaceFileBytes,
	type WorkspaceFileWriteResult,
	type WorkspaceUploadStart,
} from "@pier/protocol";
import { isConnectionLost, type PierClient } from "./client.ts";

export interface TransferConnection {
	/** Resolve the original computer again, even when editing addresses replaced its client. */
	current: () => PierClient | undefined;
	/** Wait for a manual resume or throw on cancellation. */
	checkpoint?: () => void | Promise<void>;
	onWaiting?: (waiting: boolean) => void;
}

type FileLocation = { workspaceId: string; preview?: boolean; expectedRealPath?: string } | { directory: string };

export const TRANSFER_IDLE_MS = 5 * 60_000;

function retryable(error: unknown): boolean {
	if (isConnectionLost(error)) return true;
	if (!(error instanceof PierProtocolError)) return false;
	return (
		error.code === "TIMEOUT" ||
		(error.code === "CONFLICT" && (error.data as { reason?: string } | undefined)?.reason === "UPLOAD_BUSY")
	);
}

/** Bound each interruption separately. A healthy large file can take much longer than this. */
async function retry<T>(
	connection: TransferConnection,
	request: (client: PierClient, retrying: boolean) => Promise<T>,
): Promise<T> {
	let deadline = 0;
	let delay = 200;
	for (;;) {
		await connection.checkpoint?.();
		if (deadline && Date.now() >= deadline) throw new Error("等待重连超时，请重新传输");
		const client = connection.current();
		if (client?.terminalClose) throw new Error("这台电脑已解除配对，无法继续传输");
		if (client?.state === "open") {
			try {
				const result = await request(client, !!deadline);
				if (deadline) connection.onWaiting?.(false);
				return result;
			} catch (error) {
				if (!retryable(error)) throw error;
			}
		}
		if (!deadline) {
			deadline = Date.now() + TRANSFER_IDLE_MS;
			connection.onWaiting?.(true);
		}
		if (Date.now() >= deadline) throw new Error("等待重连超时，请重新传输");
		await new Promise((resolve) => setTimeout(resolve, delay));
		delay = Math.min(1000, delay * 2);
	}
}

export function base64Bytes(data: string): number {
	return (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}

/** Retry just the range read. The caller writes the returned bytes exactly once. */
export function transferReader(connection: TransferConnection, location: FileLocation, path: string) {
	let version: string | undefined;
	return async (offset: number, length: number): Promise<WorkspaceFileBytes> => {
		const range = { path, offset, length };
		const part = await retry(connection, (client) =>
			"directory" in location
				? client.request("host.readBytes", { ...location, ...range })
				: client.request("workspace.readBytes", { ...location, ...range }),
		);
		const stamp = `${part.size}@${part.modifiedAt}`;
		if (version !== undefined && stamp !== version) throw new Error("文件在下载过程中被修改，请重新下载");
		version = stamp;
		const bytes = base64Bytes(part.data);
		const end = offset + bytes;
		if (
			part.offset !== offset ||
			!Number.isSafeInteger(bytes) ||
			bytes > length ||
			end > part.size ||
			(!bytes && !part.eof) ||
			part.eof !== (end === part.size)
		) {
			throw new Error("下载的文件分块不完整，请重试");
		}
		return part;
	};
}

interface UploadOptions {
	location: { workspaceId: string } | { directory: string };
	path: string;
	size: number;
	overwrite?: boolean;
	chunkBytes: number;
	/** Returns base64. Read only once per chunk so streaming sources need no seek. */
	read: (offset: number, length: number) => string | Promise<string>;
	onProgress?: (received: number) => void;
	onCommitting?: () => void;
}

/**
 * Keep at most one unacknowledged chunk. A reconnect can find either the previous
 * offset or the end of that chunk. Anything else would splice different files.
 */
export async function uploadChunks(
	connection: TransferConnection,
	options: UploadOptions,
): Promise<WorkspaceFileWriteResult> {
	const { location, path, size, overwrite } = options;
	let key: string | undefined;
	let uploadId: string | undefined;
	let owner: string | undefined;
	let offset = 0;

	const start = async (client: PierClient): Promise<WorkspaceUploadStart> => {
		const version = parseProtocolVersion(client.host?.protocolVersion ?? "");
		const supported = version?.major === 1 && version.minor >= 93;
		if ((uploadId && !key) || (key && !supported)) throw new Error("连接已中断，接收端的 Pier 版本过旧，不支持续传");
		if (supported) key ??= toBase64Url(randomBytes(16));
		const params = {
			path,
			size,
			...(overwrite ? { overwrite } : {}),
			...(key ? { resume: { key, ...(uploadId ? { uploadId } : {}) } } : {}),
		};
		owner = client.connectionId;
		const started = await ("directory" in location
			? client.request("host.uploadStart", { ...location, ...params })
			: client.request("workspace.uploadStart", { ...location, ...params })
		).catch((error: unknown) => {
			// A legacy start is not idempotent. Do not create another temp file on timeout.
			if (!key && retryable(error)) throw new Error("连接已中断，接收端的 Pier 版本过旧，不支持续传");
			throw error;
		});
		if (uploadId && started.uploadId !== uploadId) throw new Error("上传已失效，请重新上传");
		uploadId = started.uploadId;
		return started;
	};

	try {
		const initial = await retry(connection, start);
		if ((initial.received ?? 0) !== 0 || initial.finished) throw new Error("上传起始位置异常，请重试");
		const chunkBytes = Math.min(options.chunkBytes, initial.chunkBytes);
		if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) throw new Error("上传分块大小异常，请重试");
		while (offset < size) {
			await connection.checkpoint?.();
			const length = Math.min(chunkBytes, size - offset);
			const data = await options.read(offset, length);
			const bytes = base64Bytes(data);
			if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > length) throw new Error("无法读取源文件，请重试");
			const end = offset + bytes;
			let sent = false;
			await retry(connection, async (client, retrying) => {
				if (retrying || owner !== client.connectionId) {
					const resumed = await start(client);
					if (resumed.finished) throw new Error("上传状态异常，请重试");
					if (sent && resumed.received === end) return;
					if (resumed.received !== offset) throw new Error("续传位置不一致，请重新上传");
					await connection.checkpoint?.();
				}
				sent = true;
				const result = await client.request("workspace.uploadChunk", { uploadId: initial.uploadId, offset, data });
				if (result.received !== end) throw new Error("目标电脑收到的字节数不一致，请重试");
			});
			offset = end;
			options.onProgress?.(offset);
		}
		return await retry(connection, async (client, retrying) => {
			if (retrying || owner !== client.connectionId) {
				const resumed = await start(client);
				if (resumed.received !== size) throw new Error("续传位置不一致，请重新上传");
				if (resumed.finished) return resumed.finished;
				await connection.checkpoint?.();
			}
			options.onCommitting?.();
			return client.request("workspace.uploadFinish", { uploadId: initial.uploadId });
		});
	} catch (error) {
		if (uploadId) {
			// Best effort only. A removed or unreachable host reaps the file on its idle timer.
			const cancel = async (id: string) => {
				const client = connection.current();
				if (client?.state !== "open") return;
				if (owner !== client.connectionId && (await start(client)).finished) return;
				await client.request("workspace.uploadCancel", { uploadId: id });
			};
			void cancel(uploadId).catch(() => {});
		}
		throw error;
	}
}
