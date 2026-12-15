import { STUDIO_IMAGE_PIXELS, type StudioImage, type StudioRequest } from "@pier/protocol";
import { parseDataUrl } from "./image-clipboard.ts";

export interface Artwork {
	id: string;
	createdAt: number;
	width: number;
	height: number;
	thumbnail: string;
	kind: "导入" | "生成" | "AI 编辑" | "局部重绘" | "本地调整";
	title: string;
	recipe?: Pick<StudioRequest, "prompt" | "model" | "providerId" | "size" | "quality">;
}

export type OpenArtwork = Artwork & { src: string };
export type ArtworkDetails = Pick<Artwork, "kind" | "title" | "recipe">;

const MAX_LOCAL_BYTES = 20 * 1024 * 1024;

export function canEditImage(src: string): boolean {
	return /^data:image\/(png|jpeg|webp);base64,/i.test(src);
}

export function studioImage(src: string): StudioImage {
	const image = parseDataUrl(src);
	if (
		!image ||
		(image.mimeType !== "image/png" && image.mimeType !== "image/jpeg" && image.mimeType !== "image/webp")
	) {
		throw new Error("请选择 PNG、JPEG 或 WebP 图片");
	}
	if (image.base64.length > Math.ceil(MAX_LOCAL_BYTES / 3) * 4) throw new Error("本地图片不能超过 20 MiB");
	return { data: image.base64, mimeType: image.mimeType };
}

export async function readStudioFile(file: File): Promise<string> {
	if (file.size > MAX_LOCAL_BYTES) throw new Error("本地图片不能超过 20 MiB");
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(new Error("无法读取图片文件"));
		reader.readAsDataURL(file);
	});
}

export async function loadArtwork(src: string): Promise<HTMLImageElement> {
	studioImage(src);
	const image = new Image();
	image.src = src;
	try {
		await image.decode();
	} catch {
		throw new Error("无法解码图片，请检查文件内容");
	}
	const { naturalWidth: width, naturalHeight: height } = image;
	if (!width || !height || width * height > STUDIO_IMAGE_PIXELS || Math.max(width, height) > 16384) {
		throw new Error("请先缩小图片，画布最多支持 1,677 万像素，单边不超过 16,384 像素");
	}
	return image;
}

export function canvasContext(width: number, height: number) {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("无法创建图片画布");
	return ctx;
}

export async function prepareArtwork(src: string, details: ArtworkDetails): Promise<OpenArtwork> {
	const image = await loadArtwork(src);
	const { naturalWidth: width, naturalHeight: height } = image;
	const scale = Math.min(1, 160 / Math.max(width, height));
	const ctx = canvasContext(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
	ctx.drawImage(image, 0, 0, ctx.canvas.width, ctx.canvas.height);
	const thumbnail = ctx.canvas.toDataURL("image/webp", 0.8);
	return { ...details, id: crypto.randomUUID(), createdAt: Date.now(), width, height, thumbnail, src };
}

// Keep original bytes separate from thumbnails. Loading the gallery must never decode every full image.
// Changes to both stores commit together. No service addresses, credentials or edit masks are saved.
async function transaction<T>(mode: IDBTransactionMode, apply: (tx: IDBTransaction) => IDBRequest<T>): Promise<T> {
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const open = indexedDB.open("pier-image-studio", 1);
		open.onupgradeneeded = () => {
			open.result.createObjectStore("artwork", { keyPath: "id" });
			open.result.createObjectStore("sources");
		};
		open.onerror = () => reject(open.error);
		open.onsuccess = () => resolve(open.result);
	});
	try {
		return await new Promise<T>((resolve, reject) => {
			const tx = db.transaction(["artwork", "sources"], mode);
			tx.onabort = () => reject(tx.error);
			try {
				const request = apply(tx);
				tx.oncomplete = () => resolve(request.result);
			} catch (error) {
				tx.abort();
				reject(error);
			}
		});
	} finally {
		db.close();
	}
}

export async function listArtworks(): Promise<Artwork[]> {
	const rows: Artwork[] = await transaction("readonly", (tx) => tx.objectStore("artwork").getAll());
	return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function openArtwork(item: Artwork): Promise<OpenArtwork> {
	const src: unknown = await transaction("readonly", (tx) => tx.objectStore("sources").get(item.id));
	if (typeof src !== "string") throw new Error("找不到这张图片，请刷新作品列表");
	return { ...item, src };
}

export async function addArtwork({ src, ...item }: OpenArtwork): Promise<Artwork> {
	await transaction("readwrite", (tx) => {
		tx.objectStore("sources").add(src, item.id);
		return tx.objectStore("artwork").add(item);
	});
	return item;
}

export function deleteArtwork(id: string) {
	return transaction("readwrite", (tx) => {
		tx.objectStore("sources").delete(id);
		return tx.objectStore("artwork").delete(id);
	});
}
