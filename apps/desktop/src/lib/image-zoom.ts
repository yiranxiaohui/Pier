/** Pure helpers of the image preview's zoom (components/ImagePreview.tsx). */
import { clampZoom, stepZoom, ZOOM_STEPS } from "./document-preview.ts";

/**
 * Zoom levels the − / + buttons step through: the documents' steps, plus smaller ones for large
 * photos and screenshots and larger ones for looking at single pixels.
 */
export const IMAGE_ZOOM_STEPS = [0.05, 0.1, 0.15, 0.2, ...ZOOM_STEPS, 5, 6, 8, 12, 16];
export const IMAGE_MIN_ZOOM = IMAGE_ZOOM_STEPS[0] as number;
export const IMAGE_MAX_ZOOM = IMAGE_ZOOM_STEPS[IMAGE_ZOOM_STEPS.length - 1] as number;

/** The longest side, in CSS pixels, a zoomed image may be laid out at. */
export const MAX_IMAGE_EXTENT = 32_768;

/** From this zoom on, pixels show as squares instead of being smoothed, as in VS Code. */
export const PIXELATED_ZOOM = 3;

/**
 * The scale that shows a `width` × `height` image whole in `availableWidth` × `availableHeight`
 * pixels, at most at its real size; undefined before the preview has been laid out.
 */
export function fitImageScale(
	availableWidth: number,
	availableHeight: number,
	width: number,
	height: number,
): number | undefined {
	if (availableWidth <= 0 || availableHeight <= 0 || width <= 0 || height <= 0) return undefined;
	return Math.min(1, availableWidth / width, availableHeight / height);
}

/** The smallest zoom: the smallest step, or the fitting scale of an image too large even for that. */
export function imageMinZoom(fitScale: number | undefined): number {
	return Math.min(IMAGE_MIN_ZOOM, fitScale ?? IMAGE_MIN_ZOOM);
}

/** The largest zoom: the largest step, unless the image would grow beyond `MAX_IMAGE_EXTENT`. */
export function imageMaxZoom(width: number, height: number): number {
	const extent = Math.max(width, height);
	if (extent <= 0) return IMAGE_MAX_ZOOM;
	return Math.max(1, Math.min(IMAGE_MAX_ZOOM, MAX_IMAGE_EXTENT / extent));
}

/**
 * The zoom a − / + step (`direction`) moves to from `scale`, within `min`…`max`; undefined when
 * the step would not move that way (already at the end, or below the smallest step and zooming out).
 */
export function stepImageZoom(scale: number, direction: 1 | -1, min: number, max: number): number | undefined {
	const next = clampZoom(stepZoom(scale, direction, IMAGE_ZOOM_STEPS), min, max);
	return (next - scale) * direction > 1e-9 ? next : undefined;
}

/**
 * What double-clicking does: from the fitted view, zoom in to the real size (twice that for an
 * image already shown at its real size); from any other zoom, fit the image again.
 */
export function doubleClickZoom(fitted: boolean, fitScale: number): number | "fit" {
	if (!fitted) return "fit";
	return fitScale < 0.99 ? 1 : 2;
}
