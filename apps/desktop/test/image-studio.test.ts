import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../src/lib/bridge.ts";
import {
	adjustPixels,
	centeredCrop,
	DEFAULT_ADJUSTMENTS,
	editHistory,
	orientation,
	outputSize,
	transformArtwork,
} from "../src/lib/image-edit.ts";
import { canEditImage, studioImage } from "../src/lib/image-library.ts";
import { isSensitiveFile } from "../src/lib/sensitive-files.ts";
import { PierStore } from "../src/lib/store.tsx";

afterEach(() => vi.unstubAllGlobals());

describe("image studio", () => {
	it("opens exclusively and consumes a pending import once", () => {
		vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
		const store = new PierStore({ kind: "browser" } as Bridge);
		store.openStudio();
		store.openImageStudio("data:image/png;base64,YWJj");
		expect(store.getState()).toMatchObject({ studioOpen: false, imageStudioOpen: true, hostHubOpen: false });
		expect(store.takeImageStudioInput()).toBe("data:image/png;base64,YWJj");
		expect(store.takeImageStudioInput()).toBeUndefined();
		store.openSettings("general");
		expect(store.getState().imageStudioOpen).toBe(false);
		store.openImageStudio();
		store.closeSettings();
		expect(store.getState().imageStudioOpen).toBe(false);
	});

	it("accepts only editable raster data and flags the private provider file", () => {
		for (const type of ["png", "jpeg", "webp"]) {
			const src = `data:image/${type};base64,YWJj`;
			expect(canEditImage(src)).toBe(true);
			expect(studioImage(src)).toEqual({ mimeType: `image/${type}`, data: "YWJj" });
		}
		for (const src of [
			"https://example.org/test.png",
			"data:text/plain;base64,YWJj",
			"data:image/svg+xml;base64,YWJj",
		]) {
			expect(canEditImage(src)).toBe(false);
			expect(() => studioImage(src)).toThrow("PNG");
		}
		expect(isSensitiveFile(".pier/image-studio.json")).toBe(true);
	});

	it("keeps any crop on the same pixels across all rotations and reflections", () => {
		const size = { width: 370, height: 240 };
		const rect = { x: 70, y: 20, width: 150, height: 90 };
		let edit = { ...DEFAULT_ADJUSTMENTS, crop: rect } as typeof DEFAULT_ADJUSTMENTS;
		for (const op of [
			"rotate",
			"rotate",
			"rotate",
			"rotate",
			"flip",
			"rotate",
			"rotate",
			"rotate",
			"rotate",
			"flip",
		] as const) {
			edit = transformArtwork(size, edit, op);
			const {
				matrix: [a, b, c, d, e, f],
				width,
				height,
			} = orientation(size, edit);
			const points = [rect.x, rect.x + rect.width].flatMap((x) =>
				[rect.y, rect.y + rect.height].map((y) => ({ x: a * x + c * y + e, y: b * x + d * y + f })),
			);
			const xs = points.map((p) => p.x);
			const ys = points.map((p) => p.y);
			expect(edit.crop).toEqual({
				x: Math.min(...xs),
				y: Math.min(...ys),
				width: Math.max(...xs) - Math.min(...xs),
				height: Math.max(...ys) - Math.min(...ys),
			});
			expect(Math.max(...xs)).toBeLessThanOrEqual(width);
			expect(Math.max(...ys)).toBeLessThanOrEqual(height);
		}
		expect(edit.crop).toEqual(rect);
	});

	it("fits preset ratios and never rounds tiny exports to zero", () => {
		expect(centeredCrop({ width: 400, height: 200 }, 1)).toEqual({ x: 100, y: 0, width: 200, height: 200 });
		expect(centeredCrop({ width: 120, height: 160 }, 1.5)).toEqual({ x: 0, y: 40, width: 120, height: 80 });
		expect(outputSize({ width: 98, height: 1 }, 25)).toEqual({ width: 25, height: 1 });
	});

	it("adjusts brightness, contrast and saturation without changing alpha", () => {
		const data = new Uint8ClampedArray([200, 100, 0, 70, 255, 255, 255, 255]);
		adjustPixels(data, { ...DEFAULT_ADJUSTMENTS, brightness: 50 });
		expect(Array.from(data)).toEqual([100, 50, 0, 70, 128, 128, 128, 255]);
		adjustPixels(data, { ...DEFAULT_ADJUSTMENTS, saturation: 0 });
		expect(Array.from(data.slice(0, 4))).toEqual([57, 57, 57, 70]);
		adjustPixels(data, { ...DEFAULT_ADJUSTMENTS, contrast: 0 });
		expect(Array.from(data)).toEqual([128, 128, 128, 70, 128, 128, 128, 255]);
	});

	it("groups slider changes into one undo and drops redo when branching", () => {
		const initial = editHistory({ steps: [], index: -1 }, DEFAULT_ADJUSTMENTS);
		const moving = editHistory(initial, { ...DEFAULT_ADJUSTMENTS, brightness: 105 });
		const moved = editHistory(moving, { ...DEFAULT_ADJUSTMENTS, brightness: 110 });
		const back = editHistory(moved, "undo");
		expect(back.index).toBe(0);
		expect(editHistory(back, "redo").steps[1]?.brightness).toBe(110);
		const branch = editHistory(back, { ...DEFAULT_ADJUSTMENTS, flip: true });
		expect(branch.steps).toHaveLength(2);
		expect(editHistory(branch, "redo").index).toBe(1);
		expect(editHistory(branch, "close").steps).toEqual([]);
	});
});
