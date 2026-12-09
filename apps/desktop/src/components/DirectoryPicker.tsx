import { canListDrives, type DirectoryPage, type DirectoryTarget, WINDOWS_DRIVES } from "@pier/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppState, useStore } from "../lib/store.tsx";
import { IconArrowUp, IconFolder, IconHardDrive, IconHome, IconLoader, IconMonitor, IconRefresh } from "./Icons.tsx";
import { Modal } from "./Modal.tsx";

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function baseName(path: string, separator: string): string {
	const trimmed = path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
	return trimmed.split(separator).pop() || trimmed;
}

/**
 * Browse the directories of a paired computer and pick one, e.g. as a workspace.
 * Opened with `store.pickNodeDirectory()`; this computer uses the system dialog instead.
 */
export function DirectoryPicker() {
	const store = useStore();
	const picker = useAppState((s) => s.directoryPicker);
	const node = picker?.node;
	const online = useAppState((s) => !!node && s.nodes[node]?.connection === "open");
	const hasDrives = useAppState((s) => !!node && canListDrives(s.nodes[node]?.hostInfo));
	const [page, setPage] = useState<DirectoryPage>();
	const listing = page?.directory;
	const showingDrives = !!page && !listing;
	const [input, setInput] = useState("");
	const [error, setError] = useState<string>();
	const [loading, setLoading] = useState(false);
	const [showHidden, setShowHidden] = useState(false);
	const request = useRef(0);
	useAppState((s) => s.peers);
	const name = node ? store.nodeName(node) : "";

	const load = useCallback(
		async (target?: DirectoryTarget) => {
			const id = ++request.current;
			setLoading(true);
			setError(undefined);
			if (target === WINDOWS_DRIVES) {
				setPage({ entries: [] });
				setInput("");
			}
			try {
				const result = await store.listDirectories(target, node);
				if (request.current !== id) return;
				setPage(result);
				setInput(result.directory?.path ?? "");
			} catch (e) {
				if (request.current === id) setError(errorText(e));
			} finally {
				if (request.current === id) setLoading(false);
			}
		},
		[store, node],
	);

	useEffect(() => {
		setPage(undefined);
		setError(undefined);
		setInput("");
		if (picker) void load();
		return () => {
			request.current++;
		};
	}, [picker, load]);

	if (!picker) return null;
	const close = () => store.resolveDirectoryPicker(null);
	const entries = (page?.entries ?? []).filter((e) => showHidden || !e.name.startsWith("."));
	const hiddenCount = (page?.entries.length ?? 0) - entries.length;

	return (
		<Modal title={`${picker.title} · ${name}`} onClose={close} className="directory-picker">
			<p className="muted small directory-picker-intro">
				浏览 {name} 上的目录。Agent 会在所选目录中读写文件、运行命令。
			</p>
			<form
				className="directory-picker-bar"
				onSubmit={(e) => {
					e.preventDefault();
					const path = input.trim();
					if (path) void load(path);
				}}
			>
				<button
					type="button"
					className="ghost icon"
					title="上一级目录"
					disabled={!page?.parent || loading || !online}
					onClick={() => void load(page?.parent)}
				>
					<IconArrowUp size={15} />
				</button>
				<button
					type="button"
					className="ghost icon"
					title="主目录"
					disabled={loading || !online}
					onClick={() => void load(listing?.home)}
				>
					<IconHome size={15} />
				</button>
				{hasDrives ? (
					<button
						type="button"
						className="subtle"
						title="查看这台电脑的驱动器"
						disabled={!online || (showingDrives && loading)}
						onClick={() => void load(WINDOWS_DRIVES)}
					>
						<IconMonitor size={15} /> 此电脑
					</button>
				) : null}
				<input
					className="mono"
					value={input}
					spellCheck={false}
					placeholder={showingDrives ? "此电脑" : "输入绝对路径后按回车"}
					onChange={(e) => setInput(e.target.value)}
				/>
				<button
					type="button"
					className="ghost icon"
					title="刷新"
					disabled={loading || !online}
					onClick={() => void load(showingDrives ? WINDOWS_DRIVES : listing?.path)}
				>
					{loading ? <IconLoader size={15} className="spin" /> : <IconRefresh size={15} />}
				</button>
			</form>
			<div className="directory-picker-list">
				{error ? (
					<div className="directory-picker-empty error-text" role="alert">
						{error}
					</div>
				) : null}
				{(!error || showingDrives) &&
					entries.map((entry) => (
						<button
							type="button"
							key={entry.path}
							className="directory-picker-item"
							title={entry.path}
							disabled={!online || (loading && !showingDrives)}
							onClick={() => void load(entry.path)}
						>
							{showingDrives ? <IconHardDrive size={14} /> : <IconFolder size={14} />}
							<span className="directory-picker-name">{entry.name}</span>
							{entry.symlink ? <span className="mini-tag">链接</span> : null}
						</button>
					))}
				{!entries.length && !error ? (
					<div className="directory-picker-empty muted">
						{loading || !page ? "正在读取…" : showingDrives ? "没有可用的驱动器" : "没有子目录"}
					</div>
				) : null}
				{listing?.truncated ? (
					<div className="directory-picker-empty muted">
						只显示前 {listing.entries.length} 个（共 {listing.total} 个），可以直接输入路径。
					</div>
				) : null}
			</div>
			{!showingDrives && (
				<label className="directory-picker-hidden muted small">
					<input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
					显示隐藏目录{hiddenCount > 0 ? `（${hiddenCount}）` : ""}
				</label>
			)}
			<div className="modal-actions">
				<button type="button" onClick={close}>
					取消
				</button>
				<button
					type="button"
					className="primary"
					disabled={!listing || loading || !online || !!error}
					title={listing?.path}
					onClick={() => listing && store.resolveDirectoryPicker(listing.path)}
				>
					{listing ? `选择「${baseName(listing.path, listing.separator)}」` : "选择目录"}
				</button>
			</div>
		</Modal>
	);
}
