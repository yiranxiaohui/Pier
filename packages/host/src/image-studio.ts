import { existsSync, readFileSync } from "node:fs";
import {
	PierProtocolError,
	STUDIO_IMAGE_BYTES,
	STUDIO_IMAGE_PIXELS,
	STUDIO_MASK_BYTES,
	STUDIO_TIMEOUT_MS,
	type StudioImage,
	type StudioModelOption,
	type StudioModelQuery,
	type StudioProvider,
	StudioProviderSchema,
	type StudioRequest,
} from "@pier/protocol";
import { z } from "zod";
import { writePrivateFile } from "./config.ts";
import { imageDimensions } from "./transcript-view.ts";

type Settings = z.infer<typeof StudioProviderSchema>;
const Providers = StudioProviderSchema.array().max(50);
const Result = z.object({
	data: z.array(z.object({ b64_json: z.string().nullish(), url: z.string().nullish() })).min(1),
});

function invalid(message: string): never {
	throw new PierProtocolError("BAD_REQUEST", message);
}

/** Enforce byte limits while streaming, even for an untrusted Content-Length or compressed response. */
async function readBody(response: Response, limit: number, kind: "image" | "models" = "image"): Promise<Buffer> {
	if (!response.ok) {
		await response.body?.cancel();
		const hint =
			kind === "models" && (response.status === 404 || response.status === 405)
				? "请检查 Base URL，或手动填写模型 ID"
				: response.status === 401 || response.status === 403
					? "请检查 API Key 和模型权限"
					: response.status === 429
						? "请检查额度或稍后再试"
						: "请检查服务地址、模型和所选参数";
		invalid(`图片服务返回 HTTP ${response.status}，${hint}`);
	}
	const reader = response.body?.getReader();
	if (!reader) invalid("图片服务返回了空内容");
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel();
			invalid(kind === "models" ? "模型列表超过 4 MiB，请手动填写模型 ID" : "图片服务返回内容过大，请选择较小的尺寸");
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

const IMAGE_NAME =
	/(?:^|[/:._-])(?:image|imagen|dall-?e|flux|sdxl|stable-diffusion|recraft|ideogram|seedream|nano-banana)(?=$|[/:._-])/i;
const IMAGE_ENDPOINTS = new Set([
	"image-generation",
	"image-edit",
	"/images/generations",
	"/images/edits",
	"/v1/images/generations",
	"/v1/images/edits",
]);
const RANK = { declared: 0, name: 1, unknown: 2 };

function includesAny(list: unknown, match: (item: string) => boolean): boolean {
	return Array.isArray(list) && list.some((value) => typeof value === "string" && match(value.toLowerCase()));
}

/** NewAPI advertises image-generation among the endpoint types. OpenAI usually only lists IDs.
 * Keep every selectable alias, including IDs without a recognizable name or advertised capability. */
function parseModels(body: unknown, key?: string): StudioModelOption[] {
	const rows = Array.isArray(body) ? body : (body as { data?: unknown } | null)?.data;
	if (!Array.isArray(rows)) invalid("未收到兼容的模型列表，请检查 Base URL 或手动填写模型 ID");
	const found = new Map<string, StudioModelOption>();
	for (const row of rows) {
		const raw = typeof row === "string" ? row : row?.id;
		if (typeof raw !== "string") continue;
		const id = raw.trim();
		if (!id || id.length > 256 || /[,，\r\n]/.test(id) || (key && id.includes(key))) continue;
		const declared =
			includesAny(row.supported_endpoint_types, (type) => IMAGE_ENDPOINTS.has(type)) ||
			includesAny(row.architecture?.output_modalities ?? row.output_modalities, (type) => type === "image");
		const hint = declared ? "declared" : IMAGE_NAME.test(id) && !/embedding/i.test(id) ? "name" : "unknown";
		const existing = found.get(id);
		if (!existing || RANK[hint] < RANK[existing.hint]) found.set(id, { id, hint });
		// A response containing many short IDs can expand considerably in the protocol frame.
		if (found.size > 20_000) invalid("模型列表过长，请缩小密钥的模型范围或手动填写");
	}
	if (rows.length && !found.size) invalid("列表没有可识别的模型 ID，请检查服务格式或手动填写");
	return [...found.values()].sort((a, b) => RANK[a.hint] - RANK[b.hint]);
}

// Inspect the actual bytes, not a service-supplied content type or file extension.
function inspect(data: string, limit = STUDIO_IMAGE_BYTES) {
	const bytes = Buffer.from(data, "base64");
	if (!bytes.length || bytes.length > limit || bytes.toString("base64") !== data) {
		invalid("图片数据无效或过大，图片最多 10 MiB，蒙版需小于 4 MiB");
	}
	const mimeType = bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
		? "image/png"
		: bytes[0] === 0xff && bytes[1] === 0xd8
			? "image/jpeg"
			: bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP"
				? "image/webp"
				: undefined;
	const dimensions = imageDimensions(data);
	if (!dimensions || !mimeType) invalid("仅支持有效的 PNG、JPEG 和 WebP 图片");
	if (dimensions.width * dimensions.height > STUDIO_IMAGE_PIXELS) invalid("图片分辨率过高，请先缩小图片");
	return { bytes, mimeType, ...dimensions } as const;
}

function requestBody(provider: Settings, request: StudioRequest) {
	const { model, prompt, size, quality, source } = request;
	const fields = {
		model,
		prompt,
		...(size !== "auto" && { size }),
		...(quality !== "auto" && { quality }),
		...(provider.requestBase64 && { response_format: "b64_json" }),
	};
	if (!source) return JSON.stringify(fields);
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	const image = inspect(source.data);
	if (image.mimeType !== source.mimeType) invalid("图片格式与文件内容不一致");
	const extension = image.mimeType === "image/jpeg" ? "jpg" : image.mimeType.slice(6);
	form.set("image", new Blob([image.bytes], { type: image.mimeType }), `image.${extension}`);
	if (source.mask) {
		const mask = inspect(source.mask, STUDIO_MASK_BYTES);
		if (mask.mimeType !== "image/png" || image.width !== mask.width || image.height !== mask.height) {
			invalid("蒙版必须是与原图同尺寸的 PNG");
		}
		form.set("mask", new Blob([mask.bytes], { type: mask.mimeType }), "mask.png");
	}
	return form;
}

/** Local-only OpenAI-compatible Images API. Only service settings are written to the Host. */
export class ImageStudioService {
	private readonly pending = new Map<string, { id: string; controller: AbortController }>();

	constructor(
		private readonly file: string,
		private readonly fetcher: typeof fetch = fetch,
	) {}

	// A damaged optional settings file must not keep the Host or unrelated sessions from starting.
	private read(): Settings[] {
		try {
			return existsSync(this.file) ? Providers.parse(JSON.parse(readFileSync(this.file, "utf8"))) : [];
		} catch {
			invalid("无法读取 image-studio.json，请检查图片服务配置文件");
		}
	}

	providers(): StudioProvider[] {
		return this.read().map(({ apiKey, ...provider }) => ({ ...provider, hasApiKey: !!apiKey }));
	}

	/** Read-only discovery. Only the exact saved address can receive a stored key, never a redirect. */
	async listModels(input: StudioModelQuery): Promise<StudioModelOption[]> {
		const baseUrl = input.baseUrl.replace(/\/+$/, "");
		const saved =
			input.providerId && input.apiKey === undefined
				? this.read().find((p) => p.id === input.providerId && p.baseUrl === baseUrl)
				: undefined;
		const key = input.apiKey ?? saved?.apiKey;
		const signal = AbortSignal.timeout(15_000);
		try {
			const response = await this.fetcher(`${baseUrl}/models`, {
				method: "GET",
				signal,
				redirect: "error",
				headers: { Accept: "application/json", ...(key && { Authorization: `Bearer ${key}` }) },
			});
			const body = await readBody(response, 4 * 1024 * 1024, "models");
			return parseModels(JSON.parse(body.toString("utf8")), key);
		} catch (cause) {
			if (cause instanceof PierProtocolError) throw cause;
			invalid(
				signal.aborted
					? "获取模型超时，请稍后重试或手动填写"
					: "获取模型失败，请检查网络、Base URL 和 /models 接口格式",
			);
		}
	}

	private write(settings: Settings[]) {
		if (settings.length > 50) invalid("最多保存 50 个图片服务");
		writePrivateFile(this.file, `${JSON.stringify(settings, null, 2)}\n`);
		return this.providers();
	}

	saveProvider(input: Settings): StudioProvider[] {
		const providers = this.read();
		const next = StudioProviderSchema.parse(input);
		next.baseUrl = next.baseUrl.replace(/\/+$/, "");
		next.models = [...new Set(next.models)];
		const index = providers.findIndex((p) => p.id === next.id);
		const previous = providers[index];
		if (next.apiKey === undefined && previous?.baseUrl === next.baseUrl) next.apiKey = previous.apiKey;
		if (!next.apiKey) delete next.apiKey;
		if (previous) providers[index] = next;
		else providers.push(next);
		return this.write(providers);
	}

	removeProvider(id: string): StudioProvider[] {
		return this.write(this.read().filter((p) => p.id !== id));
	}

	cancel(connectionId: string, id?: string): boolean {
		const job = this.pending.get(connectionId);
		if (!job || (id !== undefined && job.id !== id)) return false;
		job.controller.abort();
		return true;
	}

	shutdown(): void {
		for (const job of this.pending.values()) job.controller.abort();
	}

	async create(connectionId: string, input: StudioRequest): Promise<StudioImage> {
		const provider = this.read().find((p) => p.id === input.providerId);
		if (!provider?.models.includes(input.model) || provider.baseUrl !== input.baseUrl) {
			invalid("图片服务配置已变更，请重新选择模型");
		}
		if (this.pending.has(connectionId) || this.pending.size >= 4) invalid("图片正在生成，请稍后重试");
		const body = requestBody(provider, input);
		const url = `${provider.baseUrl}/images/${input.source ? "edits" : "generations"}`;
		const controller = new AbortController();
		const { signal } = controller;
		const timer = setTimeout(() => controller.abort("timeout"), STUDIO_TIMEOUT_MS);
		this.pending.set(connectionId, { id: input.id, controller });
		try {
			const response = await this.fetcher(url, {
				method: "POST",
				body,
				signal,
				redirect: "error",
				headers: {
					...(provider.apiKey && { Authorization: `Bearer ${provider.apiKey}` }),
					...(typeof body === "string" && { "Content-Type": "application/json" }),
				},
			});
			const json = await readBody(response, Math.ceil(STUDIO_IMAGE_BYTES / 3) * 4 + 512 * 1024);
			const item = Result.parse(JSON.parse(json.toString("utf8"))).data[0];
			let data = item?.b64_json;
			if (!data && item?.url) {
				if (item.url.startsWith("data:")) data = item.url;
				else {
					// Never let a returned URL probe arbitrary hosts or carry the provider key.
					const target = new URL(item.url, url);
					if (target.origin !== new URL(url).origin || target.username || target.password) {
						invalid("图片链接来自其他站点，请在模型设置中启用 Base64 返回或更换服务");
					}
					const file = await this.fetcher(target, { signal, redirect: "error" });
					data = (await readBody(file, STUDIO_IMAGE_BYTES)).toString("base64");
				}
			}
			if (!data) invalid("图片服务未返回图片，请检查模型是否支持图片生成");
			data = data.replace(/^data:image\/(png|jpeg|webp);base64,/i, "");
			const { mimeType } = inspect(data);
			signal.throwIfAborted();
			return { data, mimeType };
		} catch (error) {
			if (signal.aborted) invalid(signal.reason === "timeout" ? "图片请求超时，请稍后重试" : "图片请求已取消");
			if (error instanceof PierProtocolError) throw error;
			// Headers, signed URLs, provider bodies and transport errors can contain credentials.
			invalid("图片请求失败，请检查网络连接和服务的 Images API 返回格式");
		} finally {
			clearTimeout(timer);
			this.pending.delete(connectionId);
		}
	}
}
