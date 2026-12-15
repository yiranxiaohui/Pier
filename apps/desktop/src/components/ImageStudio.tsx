import { STUDIO_PROMPT_LIMIT, type StudioRequest } from "@pier/protocol";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { relativeTime } from "../lib/format.ts";
import { imageFileName } from "../lib/image-clipboard.ts";
import { DEFAULT_ADJUSTMENTS } from "../lib/image-edit.ts";
import { type Artwork, studioImage } from "../lib/image-library.ts";
import { useStore } from "../lib/store.tsx";
import { type ImageStudio, useImageStudio } from "../lib/use-image-studio.ts";
import {
	IconArrowUp,
	IconClock,
	IconCopy,
	IconDownload,
	IconImage,
	IconLayers,
	IconLoader,
	IconMessagePlus,
	IconPlus,
	IconSettings,
	IconSliders,
	IconSparkles,
	IconStop,
	IconTrash,
	IconUpload,
} from "./Icons.tsx";
import { EditPreview, LocalControls, MaskControls } from "./ImageEditor.tsx";
import { ImageModels } from "./ImageModels.tsx";
import { ImagePreview } from "./ImagePreview.tsx";
import { Modal } from "./Modal.tsx";
import { Select } from "./Select.tsx";

const SIZES: [StudioRequest["size"], string][] = [
	["auto", "自动"],
	["1024x1024", "1:1"],
	["1536x1024", "3:2"],
	["1024x1536", "2:3"],
	["1536x864", "16:9"],
	["864x1536", "9:16"],
];
const QUALITY: [StudioRequest["quality"], string][] = [
	["auto", "自动"],
	["low", "低"],
	["medium", "中"],
	["high", "高"],
];

const IDEAS = [
	{
		art: "lake",
		label: "雪山日落",
		prompt:
			"复古旅行版画，珊瑚色落日映照着远处的雪山，蓝绿色湖面上飘着一叶小舟，近处松枝剪影，层叠的山峦与细碎波光，温暖而宁静，留白构图。",
	},
	{
		art: "arch",
		label: "海岸光影",
		prompt:
			"地中海边一座极简建筑，奶油色的拱廊框住碧蓝的海面，暖色台阶延伸到清澈的泳池，棕榈叶投下清晰的影子。正午阳光，几何构图，清爽的建筑插画。",
	},
	{
		art: "orbit",
		label: "星际航行",
		prompt:
			"复古科幻海报，一艘小小的白色飞船掠过橙红色的环形行星，深靛蓝星空里散落着闪耀的星星，远处有淡紫色的月亮。丝网印刷质感，强烈的尺度对比，画面不要文字。",
	},
];

function Progress({ started }: { started: number }) {
	const [seconds, setSeconds] = useState(0);
	useEffect(() => {
		const tick = () => setSeconds(Math.floor((Date.now() - started) / 1000));
		tick();
		const timer = setInterval(tick, 1000);
		return () => clearInterval(timer);
	}, [started]);
	return (
		<span role="status">
			<IconLoader className="spin" />
			正在生成 · {seconds} 秒
		</span>
	);
}

function CreateControls({
	studio: s,
	onSettings,
	onImport,
}: {
	studio: ImageStudio;
	onSettings(): void;
	onImport(): void;
}) {
	const editing = s.mode === "edit";
	const ready = !!s.chosen && !!s.prompt.trim() && (!editing || (!!s.current && (!s.mask || !!s.mask.strokes.length)));
	return (
		<form
			className="im-form"
			onSubmit={(event) => {
				event.preventDefault();
				if (ready) void s.create();
			}}
		>
			<fieldset className="im-control-stack" disabled={s.busy}>
				<div className="im-segments im-tabs">
					<button type="button" aria-pressed={!editing} onClick={() => s.switchMode("generate")}>
						<IconSparkles size={15} />
						图片生成
					</button>
					<button type="button" aria-pressed={editing} onClick={() => s.switchMode("edit")}>
						<IconLayers size={15} />
						AI 编辑
					</button>
				</div>
				{editing && !s.current ? (
					<button type="button" className="im-import" onClick={onImport}>
						<IconUpload size={15} />
						导入要编辑的图片
					</button>
				) : null}
				{editing && s.current ? <MaskControls mask={s.mask} onChange={s.setMask} /> : null}
				<div className="im-field">
					<div className="im-row">
						<span>图片模型</span>
						{s.chosen ? <small className="im-end">{s.providerName(s.chosen.provider)}</small> : null}
					</div>
					{s.chosen ? (
						<Select
							ariaLabel="图片模型"
							value={s.chosen.key}
							onChange={s.choose}
							options={s.providers.map((p) => ({
								label: s.providerName(p),
								options: s.models
									.filter((entry) => entry.provider === p)
									.map((entry) => ({ value: entry.key, label: entry.model })),
							}))}
						/>
					) : (
						<button type="button" className="im-import" disabled={!s.client || !!s.providerError} onClick={onSettings}>
							<IconPlus size={15} />
							添加图片模型
						</button>
					)}
					{s.providerError ? <small role="status">{s.providerError}</small> : null}
				</div>
				<label className="im-field im-prompt">
					<span className="im-row">
						{editing ? "编辑指令" : "提示词"}
						<small className="im-end">
							{s.prompt.length} / {STUDIO_PROMPT_LIMIT.toLocaleString("en-US")}
						</small>
					</span>
					<textarea
						rows={5}
						maxLength={STUDIO_PROMPT_LIMIT}
						aria-label={editing ? "编辑指令" : "提示词"}
						value={s.prompt}
						onChange={(e) => s.setPrompt(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey) && ready) {
								e.preventDefault();
								void s.create();
							}
						}}
						placeholder={
							editing
								? "描述要修改的内容，例如把天空换成晚霞，保留建筑和光影…"
								: "描述画面中的主体、环境、光线和风格，或点击右侧灵感示例…"
						}
					/>
				</label>
				<div className="im-field">
					<div className="im-row">
						画面比例<small className="im-end">{s.size === "auto" ? "由模型决定" : s.size.replace("x", " × ")}</small>
					</div>
					<div className="im-sizes">
						{SIZES.map(([size, label]) => {
							const [width = 1, height = 1] = size.split("x").map(Number);
							return (
								<button
									type="button"
									key={size}
									aria-pressed={s.size === size}
									onClick={() => s.setSize(size)}
									title={size === "auto" ? "使用服务默认尺寸" : size.replace("x", " × ")}
								>
									{size === "auto" ? (
										<IconSparkles size={14} />
									) : (
										<i
											style={{
												width: Math.round((15 * width) / Math.max(width, height)),
												height: Math.round((15 * height) / Math.max(width, height)),
											}}
										/>
									)}
									{label}
								</button>
							);
						})}
					</div>
				</div>
				<div className="im-field">
					画质
					<div className="im-segments">
						{QUALITY.map(([value, label]) => (
							<button
								type="button"
								key={value}
								aria-label={`画质${label}`}
								aria-pressed={s.quality === value}
								onClick={() => s.setQuality(value)}
							>
								{label}
							</button>
						))}
					</div>
				</div>
			</fieldset>
			<div className="im-submit">
				{s.job ? (
					<>
						<Progress started={s.job.started} />
						<button type="button" className="danger" onClick={() => void s.cancel()} disabled={s.cancelling}>
							<IconStop />
							{s.cancelling ? "正在取消…" : "取消生成"}
						</button>
					</>
				) : (
					<>
						<small>
							{editing && s.current
								? "提交后将把当前图片和指令发送给所选服务"
								: s.chosen
									? "每次生成 1 张，费用由所选服务收取"
									: "支持 OpenAI 兼容的 Images API"}
						</small>
						<button type="submit" className="primary" disabled={!ready || s.busy} title="Ctrl / ⌘ + Enter">
							<IconSparkles />
							{editing ? (s.mask ? "重绘选区" : "应用 AI 编辑") : "生成图片"}
						</button>
					</>
				)}
			</div>
		</form>
	);
}

function Inspiration({ studio: s, onImport }: { studio: ImageStudio; onImport(): void }) {
	if (s.mode === "edit") {
		return (
			<div className="im-start">
				<IconImage size={40} />
				<h2>选择一张图片</h2>
				<p>从作品记录中选择，或将图片拖到这里</p>
				<button type="button" onClick={onImport} disabled={s.busy}>
					<IconUpload />
					导入图片
				</button>
			</div>
		);
	}
	return (
		<div className="im-ideas">
			<div className="im-row">
				<IconSparkles size={17} />
				<h2>创作灵感</h2>
				<small className="im-end">点击示例填入提示词</small>
			</div>
			<div className="im-examples">
				{IDEAS.map((idea) => (
					<button
						type="button"
						key={idea.art}
						className="im-idea"
						title={idea.prompt}
						disabled={s.busy}
						onClick={() => s.setPrompt(idea.prompt)}
					>
						<img src={`/studio/${idea.art}.svg`} alt="" draggable={false} />
						<span>
							{idea.label}
							<IconArrowUp size={15} />
						</span>
					</button>
				))}
			</div>
			<button type="button" className="ghost im-drop-hint" onClick={onImport} disabled={s.busy}>
				<IconUpload size={15} />
				拖入、粘贴或选择图片开始编辑
			</button>
		</div>
	);
}

function Gallery({ items, onSelect, onClose }: { items: Artwork[]; onSelect(item: Artwork): void; onClose(): void }) {
	const [query, setQuery] = useState("");
	const matching = items.filter((item) =>
		[item.title, item.kind, item.recipe?.model].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
	);
	return (
		<Modal title="作品记录" wide onClose={onClose}>
			<div className="im-row im-search">
				<input
					type="search"
					value={query}
					placeholder="搜索提示词、文件名或模型"
					aria-label="搜索作品"
					onChange={(e) => setQuery(e.target.value)}
				/>
				<small>仅保存在本机 · {matching.length} 张</small>
			</div>
			<div className="im-gallery">
				{matching.map((item) => (
					<button key={item.id} type="button" title={item.title} onClick={() => onSelect(item)}>
						<img loading="lazy" src={item.thumbnail} alt="" />
						<span>{item.title}</span>
						<small>
							{item.kind} · {relativeTime(item.createdAt)}
						</small>
					</button>
				))}
			</div>
			{!matching.length ? <p className="muted">没有匹配的图片</p> : null}
		</Modal>
	);
}

export function ImageStudioPage({
	active,
	composerKey,
	footer,
}: {
	active: boolean;
	composerKey?: string;
	footer: ReactNode;
}) {
	const store = useStore();
	const s = useImageStudio(active);
	const [dialog, setDialog] = useState<"settings" | "gallery" | "delete">();
	const file = useRef<HTMLInputElement>(null);
	const strip = useRef<HTMLDivElement>(null);
	const [drag, setDrag] = useState(false);
	const current = s.current;
	const editing = s.mode === "edit";
	const drawing = editing && s.mask && current;
	const blocked = s.busy || !!s.edit;
	const paste = useEffectEvent((event: ClipboardEvent) => {
		if (blocked || dialog || document.querySelector(".modal-backdrop")) return;
		const image = [...(event.clipboardData?.files ?? [])].find((item) => item.type.startsWith("image/"));
		if (!image) return;
		event.preventDefault();
		s.importImage(image);
	});
	useEffect(() => {
		if (!active) {
			setDialog(undefined);
			setDrag(false);
			return;
		}
		const onPaste = (event: ClipboardEvent) => paste(event);
		window.addEventListener("paste", onPaste);
		return () => window.removeEventListener("paste", onPaste);
	}, [active]);
	useEffect(() => {
		if (strip.current && current)
			strip.current.querySelector('[aria-current="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
	}, [current]);
	if (!active) return null;
	const onImport = () => file.current?.click();
	const onSettings = () => setDialog("settings");
	const close = () => setDialog(undefined);

	function attach() {
		if (!current || !composerKey) return;
		if (store.draft(composerKey).images.length >= 16) {
			store.toast("warning", "会话草稿已有 16 张图片，请先移除一张");
			return;
		}
		const image = studioImage(current.src);
		store.attachToComposer(composerKey, { images: [{ ...image, name: imageFileName(image.mimeType) }] });
		store.closeSettings();
	}

	const recent = s.library.slice(0, 32);
	if (current && s.library.findIndex((item) => item.id === current.id) >= 32) recent.push(current);
	const actions = current ? (
		<div className="im-row im-preview-actions">
			<button type="button" className="ghost" disabled={s.busy} onClick={s.adjust}>
				<IconSliders size={15} />
				本地调整
			</button>
			{!editing ? (
				<button type="button" className="ghost" disabled={s.busy} onClick={() => s.switchMode("edit")}>
					<IconSparkles size={15} />
					AI 编辑
				</button>
			) : null}
			<button
				type="button"
				title="复制图片"
				aria-label="复制图片"
				className="ghost icon"
				onClick={() => void store.copyImage(current.src)}
			>
				<IconCopy size={15} />
			</button>
			{composerKey ? (
				<button
					type="button"
					className="ghost icon"
					title="加入当前会话草稿"
					aria-label="加入当前会话草稿"
					onClick={attach}
				>
					<IconMessagePlus size={16} />
				</button>
			) : null}
			<button
				type="button"
				title="保存图片到文件"
				aria-label="保存图片到文件"
				className="ghost icon"
				onClick={() => void store.saveImage(current.src)}
			>
				<IconDownload size={16} />
			</button>
			<button
				type="button"
				className="ghost icon"
				title="删除这张图片"
				aria-label="删除这张图片"
				disabled={s.busy}
				onClick={() => setDialog("delete")}
			>
				<IconTrash size={15} />
			</button>
		</div>
	) : null;
	return (
		<section
			className="im-page"
			aria-label="图片工作室"
			onDragOver={(event) => {
				if (blocked || dialog || !event.dataTransfer.types.includes("Files")) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "copy";
				setDrag(true);
			}}
			onDragLeave={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrag(false);
			}}
			onDrop={(event) => {
				event.preventDefault();
				setDrag(false);
				const dropped = event.dataTransfer.files[0];
				if (!blocked && !dialog && dropped) s.importImage(dropped);
			}}
		>
			<div className="im-workbench">
				<header className="im-header">
					<h1>图片工作室</h1>
					<div className="im-row">
						{current ? (
							<button type="button" className="ghost" disabled={blocked} onClick={s.fresh}>
								<IconPlus size={15} />
								新建
							</button>
						) : null}
						<button type="button" disabled={blocked} onClick={onImport}>
							<IconUpload size={15} />
							导入图片
						</button>
						<button type="button" onClick={onSettings} disabled={!s.client || s.busy || !!s.providerError}>
							<IconSettings size={15} />
							模型设置
						</button>
					</div>
					<input
						ref={file}
						type="file"
						aria-label="导入图片文件"
						hidden
						accept="image/png,image/jpeg,image/webp"
						onChange={(e) => {
							const picked = e.target.files?.[0];
							e.target.value = "";
							if (picked) s.importImage(picked);
						}}
					/>
				</header>
				<aside className="im-panel">
					{current && s.edit ? (
						<LocalControls
							item={current}
							edit={s.edit}
							onEdit={s.setEdit}
							onApply={s.apply}
							onCancel={() => s.setEdit("close")}
							undo={s.undo}
							redo={s.redo}
							busy={s.busy}
						/>
					) : (
						<CreateControls studio={s} onSettings={onSettings} onImport={onImport} />
					)}
				</aside>
				<main className="im-main">
					{s.pendingImport && s.edit ? (
						<div className="im-notice" role="status">
							已有新图片等候导入。请先保存副本或取消当前调整。
						</div>
					) : null}
					{s.storageError ? (
						<div className="im-notice im-warning" role="alert">
							{s.storageError}
						</div>
					) : null}
					{s.error ? (
						<div className="im-notice im-error" role="alert">
							{s.error}
						</div>
					) : null}
					<div className="im-stage">
						{!current ? (
							<Inspiration studio={s} onImport={onImport} />
						) : s.edit || drawing ? (
							<EditPreview
								item={current}
								edit={s.edit ?? DEFAULT_ADJUSTMENTS}
								onEdit={s.setEdit}
								mask={s.edit ? undefined : s.mask}
								onMask={s.setMask}
							/>
						) : (
							<ImagePreview key={current.id} src={current.src} alt={current.title} actions={actions} />
						)}
						{s.job ? (
							<div className="im-working">
								<IconLoader size={26} className="spin" />
								<strong>{editing ? "正在编辑图片" : "正在生成图片"}</strong>
								<small>可以切换到其他页面，完成后会通知你</small>
							</div>
						) : null}
					</div>
					{current && !s.edit ? (
						<div className="im-caption im-row">
							<span>
								{current.kind}
								{current.recipe ? ` · ${current.recipe.model}` : ""}
							</span>
							<span className="im-truncate" title={current.title}>
								{current.title}
							</span>
							{current.recipe ? (
								<button
									type="button"
									className="ghost"
									disabled={s.busy}
									onClick={s.reuse}
									title="填入这张图片的提示词、模型、尺寸和画质"
								>
									复用参数
								</button>
							) : null}
						</div>
					) : null}
					{!s.edit && s.library.length ? (
						<div className="im-history">
							<button type="button" className="ghost" disabled={blocked} onClick={() => setDialog("gallery")}>
								<IconClock size={15} />
								作品记录 <span>{s.library.length}</span>
							</button>
							<div className="im-strip" ref={strip}>
								{recent.map((item) => (
									<button
										type="button"
										key={item.id}
										title={`${item.kind} · ${item.title}`}
										disabled={s.busy}
										aria-current={item.id === current?.id ? "true" : undefined}
										onClick={() => s.select(item)}
									>
										<img src={item.thumbnail} alt={item.title} />
									</button>
								))}
							</div>
						</div>
					) : null}
				</main>
				{drag ? (
					<div className="im-dropping">
						<IconUpload size={24} />
						松开以导入图片
					</div>
				) : null}
			</div>
			{footer}
			{dialog === "settings" && s.client ? (
				<ImageModels
					client={s.client}
					providers={s.providers}
					providerName={s.providerName}
					selected={s.chosen?.provider.id}
					onChange={(providers, id) => {
						s.configure(providers, id);
						close();
					}}
					onClose={close}
				/>
			) : null}
			{dialog === "gallery" ? (
				<Gallery
					items={s.library}
					onSelect={(item) => {
						s.select(item);
						close();
					}}
					onClose={close}
				/>
			) : null}
			{dialog === "delete" && current ? (
				<Modal title="删除这张图片？" onClose={close}>
					<p>图片和对应的提示词会从本机作品记录中删除。已导出的文件和其他副本会保留。</p>
					<div className="modal-actions">
						<button type="button" onClick={close}>
							取消
						</button>
						<button
							type="button"
							className="danger"
							onClick={() => {
								s.remove();
								close();
							}}
						>
							确认删除
						</button>
					</div>
				</Modal>
			) : null}
		</section>
	);
}
