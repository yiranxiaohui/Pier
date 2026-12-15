import {
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { clampZoom, wheelZoomFactor } from "../lib/document-preview.ts";
import { canEditImage } from "../lib/image-library.ts";
import {
	doubleClickZoom,
	fitImageScale,
	imageMaxZoom,
	imageMinZoom,
	PIXELATED_ZOOM,
	stepImageZoom,
} from "../lib/image-zoom.ts";
import { useStore } from "../lib/store.tsx";
import { DocumentToolbar, ZoomControls } from "./DocumentToolbar.tsx";
import { IconImage } from "./Icons.tsx";

function EditInStudio({ src }: { src: string }) {
	const store = useStore();
	return (
		<button
			type="button"
			className="ghost icon"
			title="在图片工作室中编辑"
			aria-label="在图片工作室中编辑"
			onClick={() => store.openImageStudio(src)}
		>
			<IconImage size={15} />
		</button>
	);
}

/** The space around the image, as `.image-preview-canvas` pads it. */
const GUTTER = 16;

/** "fit" follows the preview's size; "actual" is 100%; undefined is any other zoom. */
type ZoomMode = "fit" | "actual" | undefined;

interface Size {
	width: number;
	height: number;
}

interface Drag {
	pointer: number;
	x: number;
	y: number;
	left: number;
	top: number;
}

/** A point on screen, in client coordinates. */
interface Point {
	x: number;
	y: number;
}

const overflows = (element: HTMLElement) =>
	element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1;

/**
 * An image in the file preview, on a checkerboard that shows transparency. It opens fitted into
 * the preview (at most at its real size) and follows the preview's size until zoomed: with the
 * toolbar's − / + and presets, Ctrl/⌘ + wheel or a trackpad pinch around the pointer, a
 * double-click (100% at the pointer, and back), or + / − / 0 / 1 once focused. A zoomed-in image
 * scrolls, and can be dragged around with the mouse.
 */
export function ImagePreview({ src, alt, actions }: { src: string; alt: string; actions?: ReactNode }) {
	const scroller = useRef<HTMLDivElement>(null);
	const image = useRef<HTMLImageElement>(null);
	/** The image's own size in pixels, known once it has loaded. */
	const [size, setSize] = useState<Size>();
	const [scale, setScale] = useState(1);
	/** The scale that shows the whole image; undefined while the preview has no size. */
	const [fitScale, setFitScale] = useState<number>();
	const [mode, setMode] = useState<ZoomMode>("fit");
	const [pannable, setPannable] = useState(false);
	const [dragging, setDragging] = useState(false);
	const drag = useRef<Drag | undefined>(undefined);
	const sizeRef = useRef(size);
	sizeRef.current = size;
	const scaleRef = useRef(scale);
	scaleRef.current = scale;
	const fitRef = useRef(fitScale);
	fitRef.current = fitScale;
	const modeRef = useRef(mode);
	modeRef.current = mode;

	const min = imageMinZoom(fitScale);
	const max = size ? imageMaxZoom(size.width, size.height) : 1;

	const changeMode = useCallback((next: ZoomMode) => {
		modeRef.current = next;
		setMode(next);
	}, []);

	const updatePannable = useCallback(() => {
		const element = scroller.current;
		if (element) setPannable(overflows(element));
	}, []);

	/** Measure the fitting scale for the preview's current size, and apply it when fitting. */
	const refit = useCallback(() => {
		const element = scroller.current;
		const natural = sizeRef.current;
		if (!element || !natural) return;
		const fitted = fitImageScale(
			element.clientWidth - 2 * GUTTER,
			element.clientHeight - 2 * GUTTER,
			natural.width,
			natural.height,
		);
		if (fitted === undefined) return;
		fitRef.current = fitted;
		setFitScale(fitted);
		if (modeRef.current === "fit") {
			scaleRef.current = fitted;
			setScale(fitted);
		}
	}, []);

	/**
	 * Zoom to `target`, keeping the image point under `anchor` (by default the middle of the preview)
	 * in place; false when the zoom stays as it is.
	 */
	const zoomTo = useCallback((target: number, anchor?: Point): boolean => {
		const element = scroller.current;
		const img = image.current;
		const natural = sizeRef.current;
		if (!element || !img || !natural) return false;
		const next = clampZoom(target, imageMinZoom(fitRef.current), imageMaxZoom(natural.width, natural.height));
		const current = scaleRef.current;
		if (next === current) return false;
		const box = element.getBoundingClientRect();
		const x = anchor?.x ?? box.left + element.clientWidth / 2;
		const y = anchor?.y ?? box.top + element.clientHeight / 2;
		const before = img.getBoundingClientRect();
		const imageX = (x - before.left) / current;
		const imageY = (y - before.top) / current;
		// Resize now rather than on the next render, so that the scroll position set below fits it.
		img.style.width = `${natural.width * next}px`;
		img.style.height = `${natural.height * next}px`;
		scaleRef.current = next;
		const after = img.getBoundingClientRect();
		element.scrollLeft += after.left + imageX * next - x;
		element.scrollTop += after.top + imageY * next - y;
		setScale(next);
		return true;
	}, []);

	const fit = useCallback(() => {
		changeMode("fit");
		refit();
	}, [changeMode, refit]);

	const actualSize = useCallback(
		(anchor?: Point) => {
			changeMode("actual");
			zoomTo(1, anchor);
		},
		[changeMode, zoomTo],
	);

	const step = (direction: 1 | -1) => {
		const next = stepImageZoom(scaleRef.current, direction, min, max);
		if (next === undefined) return;
		changeMode(undefined);
		zoomTo(next);
	};

	const onLoad = useCallback(() => {
		const img = image.current;
		if (!img) return;
		// An SVG without a size of its own reports none; show it as laid out (300 × 150 by default).
		const width = img.naturalWidth || img.offsetWidth || 300;
		const height = img.naturalHeight || img.offsetHeight || 150;
		setSize((previous) => (previous?.width === width && previous.height === height ? previous : { width, height }));
	}, []);

	// A data: URL may already have loaded before React listens.
	useLayoutEffect(() => {
		if (src && image.current?.complete) onLoad();
	}, [src, onLoad]);

	useLayoutEffect(() => {
		if (size) refit();
	}, [size, refit]);

	// The image's laid-out size, and so whether it overflows, changes with the zoom.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `scale` resizes the image.
	useLayoutEffect(() => {
		if (size && fitScale !== undefined) updatePannable();
	}, [size, scale, fitScale, updatePannable]);

	// Fitting follows the preview's size, e.g. when the panel is resized or shown again.
	useEffect(() => {
		const element = scroller.current;
		if (!element) return;
		const resize = new ResizeObserver(() => {
			refit();
			updatePannable();
		});
		resize.observe(element);
		return () => resize.disconnect();
	}, [refit, updatePannable]);

	// Ctrl/⌘ + wheel (and trackpad pinches) zoom around the pointer.
	useEffect(() => {
		const element = scroller.current;
		if (!element) return;
		const onWheel = (event: WheelEvent) => {
			if (!(event.ctrlKey || event.metaKey)) return;
			event.preventDefault();
			if (!sizeRef.current || fitRef.current === undefined) return;
			const zoomed = zoomTo(scaleRef.current * wheelZoomFactor(event.deltaY, event.deltaMode), {
				x: event.clientX,
				y: event.clientY,
			});
			if (zoomed) changeMode(undefined);
		};
		element.addEventListener("wheel", onWheel, { passive: false });
		return () => element.removeEventListener("wheel", onWheel);
	}, [changeMode, zoomTo]);

	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		const element = event.currentTarget;
		if (event.button !== 0 || event.pointerType === "touch") return;
		element.focus({ preventScroll: true });
		// Leave the scroll bars to the browser.
		const box = element.getBoundingClientRect();
		if (event.clientX - box.left >= element.clientWidth || event.clientY - box.top >= element.clientHeight) return;
		if (!overflows(element)) return;
		event.preventDefault();
		element.setPointerCapture(event.pointerId);
		drag.current = {
			pointer: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			left: element.scrollLeft,
			top: element.scrollTop,
		};
		setDragging(true);
	};
	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const current = drag.current;
		if (!current || current.pointer !== event.pointerId) return;
		event.currentTarget.scrollLeft = current.left - (event.clientX - current.x);
		event.currentTarget.scrollTop = current.top - (event.clientY - current.y);
	};
	const endDrag = (event: PointerEvent<HTMLDivElement>) => {
		if (drag.current?.pointer !== event.pointerId) return;
		drag.current = undefined;
		setDragging(false);
	};

	const onDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
		const fitted = fitRef.current;
		if (!sizeRef.current || fitted === undefined) return;
		const next = doubleClickZoom(modeRef.current === "fit", fitted);
		if (next === "fit") fit();
		else {
			changeMode(next === 1 ? "actual" : undefined);
			zoomTo(next, { x: event.clientX, y: event.clientY });
		}
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.altKey || !size || fitScale === undefined) return;
		if (event.key === "+" || event.key === "=") step(1);
		else if (event.key === "-" || event.key === "_") step(-1);
		else if (event.key === "0") fit();
		else if (event.key === "1") actualSize();
		else return;
		event.preventDefault();
	};

	const ready = !!size && fitScale !== undefined;
	const imageClass = !size ? "loading" : scale >= PIXELATED_ZOOM ? "pixelated" : undefined;
	return (
		<div className="document-preview image-preview">
			<DocumentToolbar>
				<span className="image-preview-size">{size ? `${size.width} × ${size.height}` : null}</span>
				{actions ?? (canEditImage(src) ? <EditInStudio src={src} /> : null)}
				<span className="document-toolbar-spacer" />
				<ZoomControls
					scale={scale}
					min={min}
					max={max}
					disabled={!ready}
					onZoom={step}
					presets={[
						{
							label: "适应窗口",
							title: "完整显示图片，最大 100%（0）",
							active: mode === "fit",
							onSelect: fit,
						},
						{
							label: "原始大小",
							title: "按图片的实际像素显示（1）",
							active: mode === "actual",
							onSelect: () => actualSize(),
						},
					]}
				/>
			</DocumentToolbar>
			<div className="document-stage">
				{/* biome-ignore lint/a11y/noStaticElementInteractions: the image is dragged, zoomed and scrolled here. */}
				<div
					ref={scroller}
					className={`image-preview-scroll${pannable ? " pannable" : ""}${dragging ? " dragging" : ""}`}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the image scrolls and zooms with the keyboard once focused.
					tabIndex={0}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={endDrag}
					onPointerCancel={endDrag}
					onLostPointerCapture={endDrag}
					onDoubleClick={onDoubleClick}
					onKeyDown={onKeyDown}
				>
					<div className="image-preview-canvas">
						<img
							ref={image}
							src={src}
							alt={alt}
							draggable={false}
							className={imageClass}
							style={size ? { width: size.width * scale, height: size.height * scale } : undefined}
							onLoad={onLoad}
						/>
					</div>
				</div>
			</div>
		</div>
	);
}
