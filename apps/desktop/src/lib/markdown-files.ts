import { ATTACHMENTS_DIR } from "@pier/chat-state";
import { defaultUrlTransform } from "react-markdown";

const AGENT_IMAGE = /^(?:sandbox|attachment):/i;
const SCHEME = /^[a-zA-Z][\w+.-]*:/;
const DRIVE = /^[a-zA-Z]:[\\/]/;

/** File links in agent replies can be paths, file URLs, or source references with line numbers. */
export function markdownFilePath(url: string | undefined, basePath = "", hostName?: string): string | undefined {
	if (!url) return undefined;
	let path = url.trim();
	if (!path || path.startsWith("#") || path.startsWith("//") || path.startsWith("\\\\")) return undefined;
	const fileUrl = /^file:/i.test(path);
	const agentImage = AGENT_IMAGE.test(path);
	if (fileUrl) {
		try {
			const file = new URL(path);
			// A file URL can name the conversation's computer, never select a different computer.
			if (file.hostname && file.hostname !== "localhost" && file.hostname !== hostName?.toLowerCase()) return undefined;
			path = file.pathname;
		} catch {
			return undefined;
		}
	} else if (agentImage) {
		// Keep the original path for the conversation's Host. Three slashes mean an empty authority.
		path = path.replace(AGENT_IMAGE, "").replace(/[?#].*$/, "");
		if (path.startsWith("///")) path = path.slice(2);
	} else if (SCHEME.test(path) && !DRIVE.test(path)) {
		return undefined;
	} else {
		path = path.replace(/#.*$/, "");
	}
	try {
		path = decodeURIComponent(path);
	} catch {
		return undefined;
	}
	if (agentImage && SCHEME.test(path) && !DRIVE.test(path)) return undefined;
	path = path.replace(/\\/g, "/").replace(/:\d+(?::\d+)?$/, "");
	if (!path || path.includes("\0") || path.startsWith("//")) return undefined;
	if ((fileUrl || agentImage) && /^\/[a-zA-Z]:\//.test(path)) path = path.slice(1);
	return path.startsWith("/") || DRIVE.test(path) || !basePath ? path : `${basePath}/${path}`;
}

/** Check Pier's uploads only for a bare attachment name missing beside the document. */
export function markdownAttachmentFallback(url: string | undefined, error: unknown): string | undefined {
	if ((error as { code?: string })?.code !== "NOT_FOUND" || !url || !/^attachment:/i.test(url)) return undefined;
	const name = markdownFilePath(url);
	if (!name || name.includes("/") || name === "." || name === "..") return undefined;
	return `${ATTACHMENTS_DIR}/${name}`;
}

/** Preserve local paths for our components while retaining react-markdown's scheme filtering. */
export function markdownUrlTransform(url: string, key: string, hostName?: string): string {
	if (key !== "src" && AGENT_IMAGE.test(url.trim())) return "";
	if (markdownFilePath(url, "", key === "src" ? hostName : undefined) !== undefined) return url;
	if (key === "src" && /^data:image\/(png|jpe?g|gif|webp|bmp|ico|avif);base64,[a-zA-Z0-9+/=\s]+$/i.test(url)) {
		return url;
	}
	return defaultUrlTransform(url);
}

export function filePreviewError(error: unknown, platform?: string): string {
	const code = (error as { code?: string })?.code;
	const data = (error as { data?: { reason?: string } })?.data;
	const message = error instanceof Error ? error.message : "";
	if (code === "NOT_FOUND") return "文件不存在，可能已被移动或删除";
	if (data?.reason === "PREVIEW_TARGET_CHANGED") return "文件指向的实际路径已改变，请重新打开文件";
	if (code === "FORBIDDEN") {
		if (data?.reason === "FILESYSTEM_PERMISSION_DENIED" || /^Permission denied:/.test(message)) {
			return platform === "darwin"
				? "macOS 拒绝读取。请在文件所在电脑的「系统设置 → 隐私与安全性 → 文件与文件夹」中允许 Pier 访问对应目录；若仍受限，可检查「完全磁盘访问权限」，然后重启 Pier 并重试。"
				: "系统拒绝读取该文件，请检查文件和所在目录的读取权限后重试";
		}
		if (data?.reason === "OUTSIDE_ALLOWED_ROOTS" || /outside the workspace/.test(message)) {
			return "文件所在电脑的 Pier 版本过旧，请更新后再预览工作区外的文件";
		}
		return "没有权限读取该文件";
	}
	if (code === "BAD_REQUEST" || code === "UNSUPPORTED") return "无法预览该文件，请确认路径正确且 Pier Host 已更新";
	return error instanceof Error ? error.message : "文件读取失败";
}
