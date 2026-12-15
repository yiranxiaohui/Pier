import {
	type Adjustments,
	centeredCrop,
	DEFAULT_ADJUSTMENTS,
	type Mask,
	orientation,
	outputSize,
	transformArtwork,
} from "../lib/image-edit.ts";
import type { OpenArtwork } from "../lib/image-library.ts";
import { BrowserAnnotator } from "./BrowserAnnotator.tsx";
import { IconArrowLeft, IconEraser, IconPencil, IconRefresh, IconSave, IconUndo } from "./Icons.tsx";
import { Select } from "./Select.tsx";

const EMPTY_MASK: Mask = { tool: "draw", brush: 36, strokes: [] };

export function MaskControls({ mask, onChange }: { mask?: Mask; onChange(value?: Mask): void }) {
	return (
		<div className="im-field">
			<div className="im-segments">
				<button type="button" aria-pressed={!mask} onClick={() => onChange()}>
					整图编辑
				</button>
				<button type="button" aria-pressed={!!mask} onClick={() => onChange(mask ?? EMPTY_MASK)}>
					局部重绘
				</button>
			</div>
			{mask ? (
				<>
					<div className="im-row">
						<button
							type="button"
							className={mask.tool === "draw" ? "subtle" : "ghost"}
							aria-pressed={mask.tool === "draw"}
							onClick={() => onChange({ ...mask, tool: "draw" })}
						>
							<IconPencil size={14} />
							涂抹
						</button>
						<button
							type="button"
							className={mask.tool === "erase" ? "subtle" : "ghost"}
							aria-pressed={mask.tool === "erase"}
							onClick={() => onChange({ ...mask, tool: "erase" })}
						>
							<IconEraser size={14} />
							擦除
						</button>
						<button
							type="button"
							className="ghost icon"
							title="撤销最后一笔"
							aria-label="撤销最后一笔"
							disabled={!mask.strokes.length}
							onClick={() => onChange({ ...mask, strokes: mask.strokes.slice(0, -1) })}
						>
							<IconUndo size={15} />
						</button>
						<button
							type="button"
							className="ghost"
							disabled={!mask.strokes.length}
							onClick={() => onChange({ ...mask, strokes: [] })}
						>
							清空
						</button>
					</div>
					<label className="im-slider">
						笔刷
						<input
							type="range"
							min={4}
							max={120}
							value={mask.brush}
							onChange={(event) => onChange({ ...mask, brush: Number(event.target.value) })}
						/>
						<span>{mask.brush} px</span>
					</label>
					<small>在图上涂出要修改的区域。模型也可能调整区域外的细节。</small>
				</>
			) : null}
		</div>
	);
}

interface EditorProps {
	item: OpenArtwork;
	edit: Adjustments;
	onEdit(value: Adjustments): void;
}

export function EditPreview({
	item,
	edit,
	onEdit,
	mask,
	onMask,
}: EditorProps & { mask?: Mask; onMask(value: Mask): void }) {
	const { width, height, matrix } = orientation(item, edit);
	const preview = (
		<image
			href={item.src}
			width={item.width}
			height={item.height}
			transform={`matrix(${matrix.join(" ")})`}
			style={{ filter: `brightness(${edit.brightness}%) contrast(${edit.contrast}%) saturate(${edit.saturation}%)` }}
		/>
	);
	return (
		<div className={`im-overlay${mask ? " im-mask" : ""}`}>
			<BrowserAnnotator
				shot={{ width, height, preview }}
				tool={mask?.tool ?? "region"}
				brushSize={mask?.brush}
				region={edit.crop}
				strokes={mask?.strokes ?? []}
				onRegion={(crop) => onEdit({ ...edit, crop })}
				onStrokes={(strokes) => {
					if (mask) onMask({ ...mask, strokes });
				}}
			/>
		</div>
	);
}

const ADJUST = [
	["brightness", "亮度"],
	["contrast", "对比度"],
	["saturation", "饱和度"],
	["scale", "缩放"],
] as const;

export function LocalControls({
	item,
	edit,
	onEdit,
	onCancel,
	onApply,
	undo,
	redo,
	busy,
}: EditorProps & { onCancel(): void; onApply(): void; undo?: () => void; redo?: () => void; busy: boolean }) {
	const size = orientation(item, edit);
	const crop = edit.crop ?? size;
	const output = outputSize(crop, edit.scale);
	return (
		<fieldset className="im-control-stack" disabled={busy}>
			<div className="im-row">
				<button type="button" className="ghost icon" title="取消调整" aria-label="取消调整" onClick={onCancel}>
					<IconArrowLeft />
				</button>
				<strong>本地调整</strong>
				<button
					type="button"
					className="ghost icon im-end"
					title="撤销"
					aria-label="撤销"
					disabled={!undo}
					onClick={undo}
				>
					<IconUndo size={15} />
				</button>
				<button type="button" className="ghost icon" title="重做" aria-label="重做" disabled={!redo} onClick={redo}>
					<IconUndo size={15} style={{ transform: "scaleX(-1)" }} />
				</button>
				<button type="button" className="ghost" onClick={() => onEdit(DEFAULT_ADJUSTMENTS)}>
					重置
				</button>
			</div>
			<div className="im-field">
				<div className="im-row">
					<span>裁剪</span>
					<small className="im-end">
						{Math.max(1, Math.round(crop.width))} × {Math.max(1, Math.round(crop.height))}
					</small>
				</div>
				<div className="im-row im-flex">
					<button type="button" onClick={() => onEdit({ ...edit, crop: undefined })}>
						原图
					</button>
					{(
						[
							["1:1", 1],
							["3:2", 1.5],
							["2:3", 2 / 3],
							["16:9", 16 / 9],
						] as const
					).map(([label, ratio]) => (
						<button key={label} type="button" onClick={() => onEdit({ ...edit, crop: centeredCrop(size, ratio) })}>
							{label}
						</button>
					))}
				</div>
				<small>在画布上拖出要保留的部分，点击图片可清除选区。</small>
			</div>
			<div className="im-row im-flex">
				<button type="button" onClick={() => onEdit(transformArtwork(item, edit, "rotate"))}>
					<IconRefresh size={14} />
					旋转 90°
				</button>
				<button type="button" onClick={() => onEdit(transformArtwork(item, edit, "flip"))}>
					水平翻转
				</button>
			</div>
			<div className="im-levels">
				{ADJUST.map(([key, label]) => (
					<label className="im-slider" key={key}>
						{label}
						<input
							type="range"
							min={key === "scale" ? 5 : 0}
							max={key === "scale" ? 100 : 200}
							value={edit[key]}
							onChange={(event) => onEdit({ ...edit, [key]: Number(event.target.value) })}
						/>
						<span>{edit[key]}%</span>
					</label>
				))}
			</div>
			<div className="im-field">
				<div className="im-row">
					副本格式
					<small className="im-end">
						{output.width} × {output.height}
					</small>
				</div>
				<Select<Adjustments["format"]>
					value={edit.format}
					ariaLabel="副本格式"
					onChange={(format) => onEdit({ ...edit, format })}
					options={[
						{ value: "png", label: "PNG · 保留透明度" },
						{ value: "jpeg", label: "JPEG · 白色背景" },
					]}
				/>
			</div>
			<div className="im-submit">
				<small>在本机处理，保留原图。</small>
				<button type="button" className="primary" onClick={onApply}>
					<IconSave />
					保存副本
				</button>
				<button type="button" className="ghost" onClick={onCancel}>
					取消调整
				</button>
			</div>
		</fieldset>
	);
}
