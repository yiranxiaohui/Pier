import { STUDIO_IMAGE_BYTES, STUDIO_MASK_BYTES, type StudioRequest } from "@pier/protocol";
import type { Rect } from "./browser-context.ts";
import { canvasContext, loadArtwork, type OpenArtwork, studioImage } from "./image-library.ts";
import { drawStrokes, type Stroke } from "./image-strokes.ts";

export interface Mask {
	tool: "draw" | "erase";
	brush: number;
	strokes: Stroke[];
}

export interface Adjustments {
	scale: number;
	turns: number;
	flip: boolean;
	brightness: number;
	contrast: number;
	saturation: number;
	crop?: Rect;
	format: "png" | "jpeg";
}

export const DEFAULT_ADJUSTMENTS: Adjustments = {
	scale: 100,
	turns: 0,
	flip: false,
	brightness: 100,
	contrast: 100,
	saturation: 100,
	format: "png",
};

// Only edit parameters are versioned. Even long undo histories hold no full-size bitmap copies.
interface EditHistory {
	steps: Adjustments[];
	index: number;
	slider?: string;
}

export function editHistory(state: EditHistory, action: Adjustments | "undo" | "redo" | "close"): EditHistory {
	const { steps, index } = state;
	if (action === "close") return { steps: [], index: -1 };
	if (action === "undo" || action === "redo") {
		const next = index + (action === "undo" ? -1 : 1);
		return steps[next] ? { steps, index: next } : state;
	}
	const last = steps[index];
	const changed = last
		? (Object.keys({ ...last, ...action }) as (keyof Adjustments)[]).filter((key) => action[key] !== last[key])
		: [];
	if (last && !changed.length) return state;
	const slider =
		changed.length === 1 && ["brightness", "contrast", "saturation", "scale"].includes(changed[0] ?? "")
			? changed[0]
			: undefined;
	const keep = steps.slice(0, slider && slider === state.slider ? index : index + 1).slice(-50);
	return { steps: [...keep, action], index: keep.length, slider };
}

type Size = Pick<Rect, "width" | "height">;

export function outputSize(crop: Size, scale: number) {
	return {
		width: Math.max(1, Math.round((crop.width * scale) / 100)),
		height: Math.max(1, Math.round((crop.height * scale) / 100)),
	};
}

/** The same affine transform for SVG preview, crop coordinates and the final canvas. */
export function orientation({ width: w, height: h }: Size, { turns, flip }: Adjustments) {
	const width = turns % 2 ? h : w;
	const height = turns % 2 ? w : h;
	const cos = turns === 0 ? 1 : turns === 2 ? -1 : 0;
	const sin = turns === 1 ? 1 : turns === 3 ? -1 : 0;
	const x = flip ? -1 : 1;
	const a = x * cos;
	const b = sin;
	const c = -x * sin;
	const d = cos;
	const matrix: [number, number, number, number, number, number] = [
		a,
		b,
		c,
		d,
		(width - a * w - c * h) / 2,
		(height - b * w - d * h) / 2,
	];
	return { width, height, matrix };
}

export function transformArtwork(size: Size, edit: Adjustments, op: "rotate" | "flip"): Adjustments {
	const { width, height } = orientation(size, edit);
	const r = edit.crop;
	if (op === "flip") {
		return { ...edit, flip: !edit.flip, crop: r && { ...r, x: width - r.x - r.width } };
	}
	return {
		...edit,
		turns: (edit.turns + (edit.flip ? 3 : 1)) % 4,
		crop: r && { x: height - r.y - r.height, y: r.x, width: r.height, height: r.width },
	};
}

export function centeredCrop({ width, height }: Size, ratio: number): Rect {
	const w = Math.min(width, height * ratio);
	const h = Math.min(height, width / ratio);
	return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h };
}

// Canvas filters aren't available in every desktop WebView. Match CSS brightness, contrast
// and saturation in sRGB, leaving alpha untouched.
export function adjustPixels(data: Uint8ClampedArray, edit: Adjustments) {
	const contrast = edit.contrast / 100;
	const gain = (edit.brightness / 100) * contrast;
	const offset = 127.5 * (1 - contrast);
	const s = edit.saturation / 100;
	for (let i = 0; i < data.length; i += 4) {
		const r = (data[i] ?? 0) * gain + offset;
		const g = (data[i + 1] ?? 0) * gain + offset;
		const b = (data[i + 2] ?? 0) * gain + offset;
		const gray = (0.213 * r + 0.715 * g + 0.072 * b) * (1 - s);
		data[i] = gray + r * s;
		data[i + 1] = gray + g * s;
		data[i + 2] = gray + b * s;
	}
}

export async function renderAdjustment(item: OpenArtwork, edit: Adjustments): Promise<string> {
	const image = await loadArtwork(item.src);
	const layout = orientation(item, edit);
	const crop = edit.crop ?? { x: 0, y: 0, width: layout.width, height: layout.height };
	const { width, height } = outputSize(crop, edit.scale);
	const ctx = canvasContext(width, height);
	ctx.imageSmoothingQuality = "high";
	ctx.scale(width / Math.max(1, Math.round(crop.width)), height / Math.max(1, Math.round(crop.height)));
	ctx.translate(-Math.round(crop.x), -Math.round(crop.y));
	ctx.transform(...layout.matrix);
	ctx.drawImage(image, 0, 0);
	if (edit.brightness !== 100 || edit.contrast !== 100 || edit.saturation !== 100) {
		const pixels = ctx.getImageData(0, 0, width, height);
		adjustPixels(pixels.data, edit);
		ctx.putImageData(pixels, 0, 0);
	}
	if (edit.format === "jpeg") {
		ctx.resetTransform();
		ctx.globalCompositeOperation = "destination-over";
		ctx.fillStyle = "white";
		ctx.fillRect(0, 0, width, height);
	}
	return ctx.canvas.toDataURL(`image/${edit.format}`, 0.94);
}

/** Red areas are editing hints on screen. The API needs those same pixels fully transparent. */
export async function editSource(item: OpenArtwork, strokes: Stroke[]): Promise<StudioRequest["source"]> {
	const { width, height } = item;
	// Re-encode locally to bake in EXIF orientation and omit private photo metadata.
	const ctx = canvasContext(width, height);
	ctx.drawImage(await loadArtwork(item.src), 0, 0);
	const source = studioImage(
		ctx.canvas.toDataURL(strokes.length || !item.src.startsWith("data:image/jpeg") ? "image/png" : "image/jpeg", 0.95),
	);
	if (source.data.length > Math.ceil(STUDIO_IMAGE_BYTES / 3) * 4) {
		throw new Error("编辑原图超过 10 MiB，请先裁剪或保存较小的副本");
	}
	if (!strokes.length) return source;
	ctx.fillStyle = "#fff";
	ctx.fillRect(0, 0, width, height);
	ctx.globalCompositeOperation = "destination-out";
	drawStrokes(ctx, strokes);
	const mask = studioImage(ctx.canvas.toDataURL("image/png")).data;
	if (mask.length > Math.ceil(STUDIO_MASK_BYTES / 3) * 4) throw new Error("蒙版过大，请减少涂抹范围");
	return { ...source, mask };
}
