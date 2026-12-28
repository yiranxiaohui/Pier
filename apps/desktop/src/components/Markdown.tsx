import { remarkGfmCjk } from "@pier/chat-state/markdown";
import {
	type ComponentProps,
	createContext,
	memo,
	type ReactNode,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import {
	filePreviewError,
	markdownAttachmentFallback,
	markdownFilePath,
	markdownUrlTransform,
} from "../lib/markdown-files.ts";
import { isSensitiveFile } from "../lib/sensitive-files.ts";
import { useAppState, useStore } from "../lib/store.tsx";
import { IconCheck, IconCopy } from "./Icons.tsx";

interface MarkdownFileContext {
	workspaceId: string;
	basePath?: string;
	hostName?: string;
}

const FileContext = createContext<MarkdownFileContext | undefined>(undefined);

/** Resolve references against this conversation's host, even when another computer is selected. */
export function MarkdownFiles({
	workspaceId,
	basePath,
	children,
}: {
	workspaceId: string;
	basePath?: string;
	children: ReactNode;
}) {
	const hostName = useAppState((s) => {
		const node = s.workspaceNodes[workspaceId];
		return node ? s.nodes[node]?.hostInfo?.hostName : undefined;
	});
	const value = useMemo(() => ({ workspaceId, basePath, hostName }), [workspaceId, basePath, hostName]);
	return <FileContext.Provider value={value}>{children}</FileContext.Provider>;
}

/** The conversation whose files the surrounding `MarkdownFiles` resolves references against. */
export function useMarkdownFiles(): MarkdownFileContext | undefined {
	return useContext(FileContext);
}

function textOf(node: ReactNode): string {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textOf).join("");
	if (node && typeof node === "object" && "props" in node) {
		return textOf((node as { props: { children?: ReactNode } }).props.children);
	}
	return "";
}

export function CopyButton({
	text,
	label = "复制",
	iconOnly,
	disabled,
}: {
	/** The text, or a function that reads it when clicked (e.g. from an editor). */
	text: string | (() => string);
	label?: string;
	iconOnly?: boolean;
	disabled?: boolean;
}) {
	const [copied, setCopied] = useState(false);
	return (
		<button
			type="button"
			className={`copy-button${iconOnly ? " icon-only" : ""}${copied ? " copied" : ""}`}
			disabled={disabled}
			title={iconOnly ? label : undefined}
			aria-label={iconOnly ? label : undefined}
			onClick={() => {
				void navigator.clipboard.writeText(typeof text === "function" ? text() : text).then(() => {
					setCopied(true);
					setTimeout(() => setCopied(false), 1500);
				});
			}}
		>
			{copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
			{iconOnly ? null : <span>{copied ? "已复制" : label}</span>}
		</button>
	);
}

function languageOf(node: ReactNode): string | undefined {
	const child = Array.isArray(node) ? node[0] : node;
	if (child && typeof child === "object" && "props" in child) {
		const className = (child as { props: { className?: unknown } }).props.className;
		const match = typeof className === "string" ? /language-([\w+#-]+)/.exec(className) : null;
		return match?.[1];
	}
	return undefined;
}

function Pre(props: ComponentProps<"pre">) {
	const text = textOf(props.children);
	const language = languageOf(props.children);
	return (
		<div className="code-block">
			<div className="code-block-header">
				<span className="code-lang">{language ?? "code"}</span>
				<CopyButton text={text.replace(/\n$/, "")} />
			</div>
			<pre {...props} />
		</div>
	);
}

const InsideLink = createContext(false);

function Link({ href, children }: ComponentProps<"a">) {
	const store = useStore();
	const files = useContext(FileContext);
	const label = <InsideLink.Provider value={true}>{children}</InsideLink.Provider>;
	if (href?.startsWith("#")) return <a href={href}>{label}</a>;
	if (href && /^https?:\/\//i.test(href)) {
		return (
			<a
				href={href}
				onClick={(event) => {
					event.preventDefault();
					void store.openWorkspaceUrl(href, files?.workspaceId);
				}}
			>
				{label}
			</a>
		);
	}
	// File URLs belong to the conversation's Host. Never let the webview navigate to them.
	const path = markdownFilePath(href, files?.basePath, files?.hostName);
	const error = !path ? "链接地址为空或不受支持" : !files ? "缺少工作区，无法打开文件" : undefined;
	return (
		<button
			type="button"
			className="markdown-link"
			title={error ?? path}
			onClick={() => {
				if (files && path) store.openMarkdownFilePreview(files.workspaceId, path, markdownAttachmentFallback(href));
				else if (error) store.toast("warning", error);
			}}
		>
			{label}
		</button>
	);
}

function Image({ src, alt, title }: ComponentProps<"img">) {
	const store = useStore();
	const files = useContext(FileContext);
	const insideLink = useContext(InsideLink);
	const url = typeof src === "string" ? src : undefined;
	const path = markdownFilePath(url, files?.basePath, files?.hostName);
	const attachmentPath = markdownAttachmentFallback(url);
	const workspaceId = files?.workspaceId;
	const [image, setImage] = useState<{ path?: string; src?: string; error?: string }>();
	const [failed, setFailed] = useState(false);
	const sensitive = !!path && isSensitiveFile(path);
	useEffect(() => {
		let active = true;
		setImage(undefined);
		setFailed(false);
		if (workspaceId && path && !sensitive) {
			void store.previewFile(workspaceId, path, attachmentPath).then(
				(file) => {
					if (!active) return;
					if (file.kind !== "image") setImage({ error: "该文件不是可预览的图片" });
					else if (file.tooLarge || !file.data) setImage({ error: "图片太大，无法预览（上限 8 MiB）" });
					else {
						const target = file.path === attachmentPath ? attachmentPath : path;
						setImage({ path: target, src: `data:${file.mimeType};base64,${file.data}` });
					}
				},
				(error: unknown) => active && setImage({ error: filePreviewError(error) }),
			);
		}
		return () => {
			active = false;
		};
	}, [store, workspaceId, path, attachmentPath, sensitive]);

	const imageSrc = path ? image?.src : src;
	const error = failed ? "图片无法显示" : !src ? "图片地址为空或不受支持" : image?.error;
	const content =
		imageSrc && !error ? (
			<img src={imageSrc} alt={alt ?? "图片"} title={title} loading="lazy" onError={() => setFailed(true)} />
		) : (
			<span className="markdown-image-placeholder">
				{alt ? <strong>{alt}</strong> : null}
				<span>
					{error ??
						(sensitive ? "点击预览文件" : path && workspaceId ? "正在读取图片…" : "缺少工作区，无法读取本地图片")}
				</span>
			</span>
		);
	return path && workspaceId && !insideLink ? (
		<button
			type="button"
			className="markdown-image"
			title={error ?? "查看图片"}
			onClick={() => {
				if (image?.path) store.openMarkdownFilePreview(workspaceId, image.path);
				else store.openMarkdownFilePreview(workspaceId, path, attachmentPath);
			}}
		>
			{content}
		</button>
	) : (
		<span className="markdown-image">{content}</span>
	);
}

const components = { pre: Pre, a: Link, img: Image };
const remarkPlugins = [remarkGfmCjk];
const rehypePlugins = [[rehypeHighlight, { detect: false, ignoreMissing: true }]] as ComponentProps<
	typeof ReactMarkdown
>["rehypePlugins"];

export const Markdown = memo(function Markdown({ text }: { text: string }) {
	const files = useContext(FileContext);
	return (
		<div className="markdown">
			<ReactMarkdown
				remarkPlugins={remarkPlugins}
				rehypePlugins={rehypePlugins}
				components={components}
				urlTransform={(url, key) => markdownUrlTransform(url, key, files?.hostName)}
			>
				{text}
			</ReactMarkdown>
		</div>
	);
});
