import { type ImagePart, resolveImage } from "@pier/chat-state";
import { isImageRef, type SessionImage } from "@pier/protocol";
import { type CSSProperties, createContext, useContext, useEffect, useRef, useState } from "react";
import { IconImage, IconLoader } from "./Icons.tsx";
import { ImageThumb } from "./ImageLightbox.tsx";

/** Loads an image a transcript message carries as a reference (1.85), from the session's computer. */
export type LoadImage = (ref: string) => Promise<SessionImage>;

export const TranscriptImagesContext = createContext<LoadImage | undefined>(undefined);

/** The loader of the transcript being rendered, if it has one. */
export function useLoadImage(): LoadImage | undefined {
	return useContext(TranscriptImagesContext);
}

/** Images inline or loaded from the session's computer, with their data (for editing a message). */
export function resolveImages(
	images: readonly ImagePart[],
	load: LoadImage | undefined,
): Promise<Array<{ data: string; mimeType: string }>> {
	return Promise.all(
		images.map((image) =>
			resolveImage(image, (ref) => (load ? load(ref) : Promise.reject(new Error("无法读取这张图片")))),
		),
	);
}

/** Largest thumbnail, by where the image is: as the stylesheet sizes `.message-image img`. */
const BOUNDS = { message: { width: 240, height: 160 }, tool: { width: 720, height: 360 } } as const;

/** Box of a thumbnail before its image is there, so the transcript does not jump when it arrives. */
function placeholderStyle(image: ImagePart, where: keyof typeof BOUNDS): CSSProperties {
	const bounds = BOUNDS[where];
	const { width, height } = image;
	if (!width || !height) return { width: Math.min(bounds.width, 200), height: Math.min(bounds.height, 120) };
	const scale = Math.min(1, bounds.width / width, bounds.height / height);
	return { width: Math.max(24, Math.round(width * scale)), aspectRatio: `${width} / ${height}` };
}

function formatSize(bytes: number | undefined): string {
	if (!bytes) return "";
	return bytes >= 1024 * 1024
		? `${(bytes / 1024 / 1024).toFixed(1)} MB`
		: `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * A transcript image: shown at once when the message carries it, otherwise loaded from the session's
 * computer when it comes near the visible part of the transcript.
 */
export function TranscriptImage({
	image,
	alt,
	where = "message",
}: {
	image: ImagePart;
	alt: string;
	where?: keyof typeof BOUNDS;
}) {
	if (!isImageRef(image)) return <ImageThumb src={`data:${image.mimeType};base64,${image.data}`} alt={alt} />;
	return <ReferencedImage key={image.ref} image={image} imageRef={image.ref} alt={alt} where={where} />;
}

function ReferencedImage({
	image,
	imageRef,
	alt,
	where,
}: {
	image: ImagePart;
	imageRef: string;
	alt: string;
	where: keyof typeof BOUNDS;
}) {
	const load = useLoadImage();
	const box = useRef<HTMLSpanElement>(null);
	const [near, setNear] = useState(false);
	const [src, setSrc] = useState<string>();
	const [error, setError] = useState<string>();
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		const el = box.current;
		if (!el || near) return;
		if (typeof IntersectionObserver === "undefined") {
			setNear(true);
			return;
		}
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((e) => e.isIntersecting)) {
					setNear(true);
					observer.disconnect();
				}
			},
			{ rootMargin: "800px 0px" },
		);
		observer.observe(el);
		return () => observer.disconnect();
	}, [near]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` retries after a failure.
	useEffect(() => {
		if (!near) return;
		if (!load) {
			setError("无法读取这张图片");
			return;
		}
		let cancelled = false;
		setError(undefined);
		load(imageRef).then(
			(loaded) => {
				if (!cancelled) setSrc(`data:${loaded.mimeType || image.mimeType};base64,${loaded.data}`);
			},
			(failure: unknown) => {
				if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
			},
		);
		return () => {
			cancelled = true;
		};
	}, [near, load, imageRef, image.mimeType, attempt]);

	if (src) return <ImageThumb src={src} alt={alt} />;
	const size = formatSize(image.size);
	return (
		<span
			ref={box}
			className={`message-image image-pending${error ? " failed" : ""}`}
			style={placeholderStyle(image, where)}
			title={error ? `图片加载失败：${error}` : `正在加载图片${size ? `（${size}）` : ""}`}
		>
			{error ? (
				<button type="button" className="ghost" onClick={() => setAttempt((n) => n + 1)}>
					<IconImage size={14} />
					重试
				</button>
			) : (
				<IconLoader size={14} className="spin" />
			)}
		</span>
	);
}
