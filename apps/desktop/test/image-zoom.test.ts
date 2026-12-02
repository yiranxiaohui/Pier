import { describe, expect, it } from "vitest";
import { clampZoom, MAX_ZOOM, MIN_ZOOM, stepZoom } from "../src/lib/document-preview.ts";
import {
	doubleClickZoom,
	fitImageScale,
	IMAGE_MAX_ZOOM,
	IMAGE_MIN_ZOOM,
	IMAGE_ZOOM_STEPS,
	imageMaxZoom,
	imageMinZoom,
	MAX_IMAGE_EXTENT,
	stepImageZoom,
} from "../src/lib/image-zoom.ts";

describe("image zoom steps", () => {
	it("extend the documents' steps both ways, in ascending order", () => {
		expect(IMAGE_MIN_ZOOM).toBeLessThan(MIN_ZOOM);
		expect(IMAGE_MAX_ZOOM).toBeGreaterThan(MAX_ZOOM);
		expect([...IMAGE_ZOOM_STEPS].sort((a, b) => a - b)).toEqual(IMAGE_ZOOM_STEPS);
		expect(new Set(IMAGE_ZOOM_STEPS).size).toBe(IMAGE_ZOOM_STEPS.length);
	});

	it("step through other zoom levels than the documents' when given them", () => {
		expect(stepZoom(4, 1, IMAGE_ZOOM_STEPS)).toBe(5);
		expect(stepZoom(0.25, -1, IMAGE_ZOOM_STEPS)).toBe(0.2);
		expect(stepZoom(16, 1, IMAGE_ZOOM_STEPS)).toBe(16);
		expect(stepZoom(4, 1)).toBe(MAX_ZOOM);
		expect(clampZoom(0.01, 0.05, 16)).toBe(0.05);
		expect(clampZoom(20, 0.05, 16)).toBe(16);
	});
});

describe("fitImageScale", () => {
	it("shows the whole image, at most at its real size", () => {
		expect(fitImageScale(400, 300, 800, 400)).toBe(0.5);
		expect(fitImageScale(800, 200, 800, 400)).toBe(0.5);
		expect(fitImageScale(1600, 1200, 800, 400)).toBe(1);
		expect(fitImageScale(100, 100, 20_000, 100)).toBe(0.005);
	});

	it("waits for the preview and the image to have a size", () => {
		expect(fitImageScale(0, 300, 800, 400)).toBeUndefined();
		expect(fitImageScale(400, -32, 800, 400)).toBeUndefined();
		expect(fitImageScale(400, 300, 0, 400)).toBeUndefined();
	});
});

describe("image zoom range", () => {
	it("zooms out to the smallest step, or further when that still does not fit", () => {
		expect(imageMinZoom(undefined)).toBe(IMAGE_MIN_ZOOM);
		expect(imageMinZoom(0.5)).toBe(IMAGE_MIN_ZOOM);
		expect(imageMinZoom(0.005)).toBe(0.005);
	});

	it("zooms in to the largest step, unless the image would grow too large", () => {
		expect(imageMaxZoom(64, 64)).toBe(IMAGE_MAX_ZOOM);
		expect(imageMaxZoom(4096, 1024)).toBe(MAX_IMAGE_EXTENT / 4096);
		expect(imageMaxZoom(1024, 40_000)).toBe(1);
		expect(imageMaxZoom(0, 0)).toBe(IMAGE_MAX_ZOOM);
	});
});

describe("stepImageZoom", () => {
	it("moves to the next step within the range", () => {
		expect(stepImageZoom(1, 1, 0.05, 16)).toBe(1.1);
		expect(stepImageZoom(0.37, 1, 0.05, 16)).toBe(0.5);
		expect(stepImageZoom(0.37, -1, 0.05, 16)).toBe(0.33);
		expect(stepImageZoom(7, 1, 0.05, 8)).toBe(8);
		expect(stepImageZoom(7.5, 1, 0.05, 7.8)).toBe(7.8);
	});

	it("stays put at either end of the range", () => {
		expect(stepImageZoom(16, 1, 0.05, 16)).toBeUndefined();
		expect(stepImageZoom(8, 1, 0.05, 8)).toBeUndefined();
		expect(stepImageZoom(0.05, -1, 0.05, 16)).toBeUndefined();
	});

	it("never zooms in when zooming out of a huge image fitted below the smallest step", () => {
		expect(stepImageZoom(0.01, -1, 0.01, 16)).toBeUndefined();
		expect(stepImageZoom(0.01, 1, 0.01, 16)).toBe(0.05);
	});
});

describe("doubleClickZoom", () => {
	it("zooms a fitted image in to its real size, or twice that when it already shows at it", () => {
		expect(doubleClickZoom(true, 0.4)).toBe(1);
		expect(doubleClickZoom(true, 1)).toBe(2);
	});

	it("fits the image again from any other zoom", () => {
		expect(doubleClickZoom(false, 0.4)).toBe("fit");
		expect(doubleClickZoom(false, 1)).toBe("fit");
	});
});
