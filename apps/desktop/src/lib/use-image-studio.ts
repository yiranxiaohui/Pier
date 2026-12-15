import { STUDIO_TIMEOUT_MS, type StudioProvider, type StudioRequest } from "@pier/protocol";
import { useEffect, useEffectEvent, useReducer, useRef, useState } from "react";
import { DEFAULT_ADJUSTMENTS, editHistory, editSource, type Mask, renderAdjustment } from "./image-edit.ts";
import {
	type Artwork,
	type ArtworkDetails,
	addArtwork,
	deleteArtwork,
	listArtworks,
	type OpenArtwork,
	openArtwork,
	prepareArtwork,
	readStudioFile,
} from "./image-library.ts";
import { hostSpeaksMinor } from "./settings-target.ts";
import { LOCAL_NODE, useAppState, useStore } from "./store.tsx";

export type StudioMode = "generate" | "edit";
const MODEL_KEY = "pier.imageStudio.model";
export const modelKey = (id: string, model: string) => JSON.stringify([id, model]);

function selectedModel() {
	try {
		return localStorage.getItem(MODEL_KEY) ?? "";
	} catch {
		return "";
	}
}

function message(error: unknown) {
	return error instanceof Error ? error.message : "图片处理失败，请重试";
}

export function useImageStudio(active: boolean) {
	const store = useStore();
	const connection = useAppState((s) => s.localConnection);
	const input = useAppState((s) => s.imageStudioInput);
	const client = connection === "open" ? store.nodeClient(LOCAL_NODE) : undefined;
	const [providers, setProviders] = useState<StudioProvider[]>([]);
	const [providerError, setProviderError] = useState("");
	const [selection, setSelection] = useState(selectedModel);
	const [mode, setMode] = useState<StudioMode>("generate");
	const [prompts, setPrompts] = useState({ generate: "", edit: "" });
	const [size, setSize] = useState<StudioRequest["size"]>("auto");
	const [quality, setQuality] = useState<StudioRequest["quality"]>("auto");
	const [mask, setMask] = useState<Mask>();
	const [history, setEdit] = useReducer(editHistory, { steps: [], index: -1 });
	const edit = history.steps[history.index];
	const [current, setCurrent] = useState<OpenArtwork>();
	const [library, setLibrary] = useState<Artwork[]>([]);
	const [storageError, setStorageError] = useState("");
	const [error, setError] = useState("");
	const [saving, setSaving] = useState(false);
	const [job, setJob] = useState<{ id: string; started: number }>();
	const [cancelling, setCancelling] = useState(false);
	const cancelled = useRef(false);
	const busy = saving || !!job;
	const models = providers.flatMap((p) =>
		p.models.map((model) => ({ provider: p, model, key: modelKey(p.id, model) })),
	);
	const chosen = models.find((entry) => entry.key === selection) ?? models[0];

	function choose(value: string) {
		setSelection(value);
		try {
			localStorage.setItem(MODEL_KEY, value);
		} catch {
			/* In-memory selection still works. */
		}
	}

	useEffect(() => {
		if (!active) return;
		if (!client || !hostSpeaksMinor(client.host, 89)) {
			setProviderError(
				client ? "请更新本机 Pier，图片模型需要协议 1.89 或更高版本。" : "未连接到本机 Host，仍可导入和调整图片。",
			);
			setProviders([]);
			return;
		}
		let stale = false;
		setProviderError("");
		void client.request("imageStudio.providers").then(
			(result) => {
				if (!stale) setProviders(result);
			},
			(cause: unknown) => {
				if (!stale) {
					setProviders([]);
					setProviderError(message(cause));
				}
			},
		);
		return () => {
			stale = true;
		};
	}, [active, client]);

	// Stay mounted between pages. Read only thumbnails on the first visit.
	const [loaded, setLoaded] = useState(false);
	useEffect(() => {
		if (!active || loaded) return;
		let stale = false;
		void listArtworks()
			.then(
				(items) => {
					if (!stale) setLibrary(items);
				},
				() => {
					if (!stale) setStorageError("无法读取本机作品记录，请及时保存图片到文件。");
				},
			)
			.finally(() => {
				if (!stale) setLoaded(true);
			});
		return () => {
			stale = true;
		};
	}, [active, loaded]);

	function show(item?: OpenArtwork) {
		setCurrent(item);
		setMask(undefined);
		setEdit("close");
		setError("");
		if (!item) setMode("generate");
	}

	async function record(src: string, details: ArtworkDetails) {
		const item = await prepareArtwork(src, details);
		try {
			const summary = await addArtwork(item);
			setLibrary((items) => [summary, ...items]);
			setStorageError("");
		} catch {
			setStorageError("本机存储不可用或空间不足，这张图片未写入作品记录。请先保存到文件。");
		}
		show(item);
	}

	async function change(action: () => Promise<void>) {
		if (busy) return;
		setSaving(true);
		setError("");
		try {
			await action();
		} catch (cause) {
			setError(message(cause));
		} finally {
			setSaving(false);
		}
	}

	function importImage(source: File | string) {
		if (edit || busy) return;
		void change(async () => {
			const src = typeof source === "string" ? source : await readStudioFile(source);
			await record(src, { kind: "导入", title: typeof source === "string" ? "来自 Pier 的图片" : source.name });
			setMode("edit");
			setPrompts((p) => ({ ...p, edit: "" }));
		});
	}

	const importIncoming = useEffectEvent(importImage);
	useEffect(() => {
		if (!active || !input || busy || !loaded || edit) return;
		const src = store.takeImageStudioInput();
		if (src) importIncoming(src);
	}, [active, input, busy, loaded, store, edit]);

	function select(item: Artwork) {
		void change(async () => show(await openArtwork(item)));
	}

	function remove() {
		if (!current) return;
		void change(async () => {
			await deleteArtwork(current.id);
			setLibrary((items) => items.filter((entry) => entry.id !== current.id));
			setStorageError("");
			show();
		});
	}

	function apply() {
		if (!current || !edit) return;
		void change(async () => {
			const src = await renderAdjustment(current, edit);
			await record(src, { title: current.title, kind: "本地调整", recipe: current.recipe });
		});
	}

	function setPrompt(value: string) {
		setPrompts((p) => ({ ...p, [mode]: value }));
	}

	function reuse() {
		const recipe = current?.recipe;
		if (!recipe) return;
		const key = modelKey(recipe.providerId, recipe.model);
		if (models.some((entry) => entry.key === key)) choose(key);
		setSize(recipe.size);
		setQuality(recipe.quality);
		setPrompt(recipe.prompt);
	}

	async function create() {
		const prompt = prompts[mode].trim();
		const source = mode === "edit" ? current : undefined;
		if (
			busy ||
			!client ||
			!chosen ||
			!prompt ||
			edit ||
			(mode === "edit" && (!source || (mask && !mask.strokes.length)))
		)
			return;
		const id = crypto.randomUUID();
		const recipe = { prompt, model: chosen.model, providerId: chosen.provider.id, size, quality };
		cancelled.current = false;
		setError("");
		setJob({ id, started: Date.now() });
		try {
			const image = source ? await editSource(source, mask?.strokes ?? []) : undefined;
			if (cancelled.current) return;
			const result = await client.request(
				"imageStudio.create",
				{
					...recipe,
					id,
					baseUrl: chosen.provider.baseUrl,
					source: image,
				},
				{ timeoutMs: STUDIO_TIMEOUT_MS + 15_000 },
			);
			await record(`data:${result.mimeType};base64,${result.data}`, {
				title: prompt,
				kind: source ? (mask ? "局部重绘" : "AI 编辑") : "生成",
				recipe,
			});
			if (!store.getState().imageStudioOpen) store.toast("info", "图片已完成，可在图片工作室查看");
		} catch (cause) {
			if (!cancelled.current) {
				setError(message(cause));
				if (!store.getState().imageStudioOpen) store.toast("error", message(cause));
			}
		} finally {
			setJob(undefined);
			setCancelling(false);
		}
	}

	async function cancel() {
		if (!job || cancelling) return;
		cancelled.current = true;
		setCancelling(true);
		try {
			await client?.request("imageStudio.cancel", { id: job.id });
		} catch (cause) {
			cancelled.current = false;
			setCancelling(false);
			setError(message(cause));
		}
	}

	return {
		client,
		providers,
		providerError,
		providerName(provider: StudioProvider) {
			const matches = providers.filter((p) => p.name === provider.name);
			return matches.length > 1 ? `${provider.name} (${matches.indexOf(provider) + 1})` : provider.name;
		},
		pendingImport: !!input,
		models,
		chosen,
		choose,
		configure(entries: StudioProvider[], id: string) {
			setProviders(entries);
			setProviderError("");
			const provider = entries.find((p) => p.id === id) ?? entries[0];
			const first = provider?.models[0];
			if (provider && first)
				choose(
					modelKey(
						provider.id,
						chosen?.provider.id === id && provider.models.includes(chosen.model) ? chosen.model : first,
					),
				);
		},
		mode,
		switchMode(value: StudioMode) {
			setMode(value);
			setError("");
		},
		prompt: prompts[mode],
		setPrompt,
		size,
		setSize,
		quality,
		setQuality,
		mask,
		setMask,
		edit,
		setEdit,
		undo: history.index > 0 ? () => setEdit("undo") : undefined,
		redo: history.index < history.steps.length - 1 ? () => setEdit("redo") : undefined,
		adjust: () => setEdit(DEFAULT_ADJUSTMENTS),
		apply,
		current,
		library,
		select,
		remove,
		importImage,
		reuse,
		fresh() {
			show();
			setPrompts({ generate: "", edit: "" });
		},
		job,
		busy: busy || !loaded,
		cancelling,
		create,
		cancel,
		error,
		storageError,
	};
}

export type ImageStudio = ReturnType<typeof useImageStudio>;
