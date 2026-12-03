import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { CUSTOM_PROVIDER_APIS, type CustomModel, type CustomProvider, type CustomProviderApi } from "@pier/protocol";
import { sameThinkingFamily } from "./model-capabilities.ts";

/**
 * Reading and editing pi's `models.json` for custom endpoints.
 *
 * Only the fields Pier's form knows about are changed; everything else in the file
 * (other providers, headers, compat, modelOverrides, extra model fields) is kept.
 */

type Json = Record<string, unknown>;

export interface ModelsJsonDocument {
	providers: Record<string, Json>;
	[key: string]: unknown;
}

/** Strip `//` line comments and trailing commas, leaving string literals untouched (same as pi). */
export function stripJsonComments(input: string): string {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail: string | undefined) => tail ?? (m[0] === '"' ? m : ""));
}

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface LoadedModelsJson {
	doc: ModelsJsonDocument;
	/** Original file text, or undefined when the file does not exist. */
	raw: string | undefined;
	/** The file uses comments or trailing commas, which a rewrite drops. */
	hasComments: boolean;
}

/** Load models.json. Throws a readable error when it exists but cannot be parsed. */
export function loadModelsJson(path: string): LoadedModelsJson {
	if (!existsSync(path)) return { doc: { providers: {} }, raw: undefined, hasComments: false };
	const raw = readFileSync(path, "utf8");
	const text = raw.replace(/^\uFEFF/, "");
	if (!text.trim()) return { doc: { providers: {} }, raw, hasComments: false };
	const stripped = stripJsonComments(text);
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripped);
	} catch (error) {
		throw new Error(
			`models.json 不是有效的 JSON（${error instanceof Error ? error.message : String(error)}），请先手动修复：${path}`,
		);
	}
	if (!isObject(parsed)) throw new Error(`models.json 的顶层必须是对象：${path}`);
	const providers = parsed.providers;
	if (providers !== undefined && !isObject(providers)) throw new Error(`models.json 的 providers 必须是对象：${path}`);
	const doc: ModelsJsonDocument = { ...parsed, providers: {} };
	for (const [id, value] of Object.entries(providers ?? {})) {
		if (isObject(value)) doc.providers[id] = value;
	}
	return { doc, raw, hasComments: stripped !== text };
}

/** Write models.json atomically (0600, since it may contain API keys). Backs up files with comments first. */
export function writeModelsJson(path: string, loaded: LoadedModelsJson, doc: ModelsJsonDocument): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	if (loaded.raw !== undefined && loaded.hasComments) {
		const backup = `${path}.bak`;
		if (!existsSync(backup)) copyFileSync(path, backup);
	}
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
	try {
		chmodSync(tmp, 0o600);
	} catch {
		// Best effort (e.g. Windows).
	}
	renameSync(tmp, path);
}

/** Restore models.json to `raw` (removing it when it did not exist before). */
export function restoreModelsJson(path: string, raw: string | undefined): void {
	if (raw === undefined) {
		rmSync(path, { force: true });
		return;
	}
	writeFileSync(path, raw, { mode: 0o600 });
}

function asCustomApi(value: unknown): CustomProviderApi | undefined {
	return (CUSTOM_PROVIDER_APIS as readonly string[]).includes(value as string)
		? (value as CustomProviderApi)
		: undefined;
}

/**
 * Base URL for calling a model with `api` on the endpoint the provider reaches at `baseUrl` with
 * `providerApi`. The wire APIs differ in the version path pi expects: OpenAI-compatible APIs
 * append their paths to `…/v1`, Anthropic Messages appends `/v1/messages` itself, and Google
 * uses `…/v1beta`. Relays such as NewAPI serve all of them under one root.
 */
export function modelBaseUrl(baseUrl: string, providerApi: CustomProviderApi, api: CustomProviderApi): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	if (api === providerApi) return trimmed;
	const root =
		providerApi === "anthropic-messages" ? trimmed.replace(/\/v1$/i, "") : trimmed.replace(/\/v1(?:beta)?$/i, "");
	switch (api) {
		case "anthropic-messages":
			return root;
		case "google-generative-ai":
			return `${root}/v1beta`;
		default:
			return `${root}/v1`;
	}
}

/** pi applies modelOverrides after resolving custom, built-in and extension models. */
function windowOverride(entry: Json, id: string): Json | undefined {
	const overrides = entry.modelOverrides;
	if (!isObject(overrides)) return undefined;
	const override = overrides[id];
	return isObject(override) ? override : undefined;
}

/** Edit only the chosen window. Prefer the same custom row the provider form edits. */
export function withModelWindow(entry: Json, id: string, contextWindow: number): Json {
	const models = Array.isArray(entry.models) ? entry.models : [];
	const row = models.find((m) => isObject(m) && m.id === id && (!m.type || m.type === "chat"));
	const override = windowOverride(entry, id);
	if (row && override?.contextWindow === undefined) {
		return { ...entry, models: models.map((m) => (m === row ? { ...m, contextWindow } : m)) };
	}
	return {
		...entry,
		modelOverrides: {
			...(isObject(entry.modelOverrides) ? entry.modelOverrides : {}),
			[id]: { ...override, contextWindow },
		},
	};
}

/**
 * The editable view of a models.json provider, or undefined when it is not a plain custom
 * endpoint (no base URL, an unsupported API, or no models). Models may use another supported
 * API than the provider (see `CustomModel.api`).
 */
export function toCustomProvider(
	id: string,
	entry: Json,
): (CustomProvider & { hasConfiguredKey: boolean }) | undefined {
	const api = asCustomApi(entry.api);
	const baseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl : undefined;
	const rawModels = Array.isArray(entry.models) ? entry.models.filter(isObject) : [];
	if (!api || !baseUrl || !rawModels.length) return undefined;
	const models: CustomModel[] = [];
	for (const model of rawModels) {
		if (typeof model.id !== "string" || !model.id) continue;
		const modelApi = model.api === undefined ? api : asCustomApi(model.api);
		if (!modelApi) return undefined;
		const contextWindow = windowOverride(entry, model.id)?.contextWindow ?? model.contextWindow;
		models.push({
			id: model.id,
			...(typeof model.name === "string" && model.name !== model.id ? { name: model.name } : {}),
			...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
			...(Array.isArray(model.input) ? { images: model.input.includes("image") } : {}),
			...(typeof contextWindow === "number" ? { contextWindow } : {}),
			...(typeof model.maxTokens === "number" ? { maxTokens: model.maxTokens } : {}),
			...(modelApi !== api ? { api: modelApi } : {}),
		});
	}
	if (!models.length) return undefined;
	return {
		id,
		...(typeof entry.name === "string" ? { name: entry.name } : {}),
		api,
		baseUrl,
		models,
		hasConfiguredKey: entry.apiKey !== undefined,
	};
}

/** Merge a custom provider from the form into an existing models.json entry. */
export function mergeCustomProvider(previous: Json | undefined, provider: CustomProvider): Json {
	const next: Json = { ...(previous ?? {}) };
	if (provider.name && provider.name !== provider.id) next.name = provider.name;
	else delete next.name;
	const previousApi = asCustomApi(previous?.api);
	next.api = provider.api;
	next.baseUrl = provider.baseUrl.replace(/\/+$/, "");
	const oldModels = new Map<string, Json>();
	for (const model of Array.isArray(previous?.models) ? previous.models : []) {
		if (isObject(model) && typeof model.id === "string") oldModels.set(model.id, model);
	}
	const seen = new Set<string>();
	next.models = provider.models
		.filter((model) => {
			if (seen.has(model.id)) return false;
			seen.add(model.id);
			return true;
		})
		.map((model) => {
			const out: Json = { ...(oldModels.get(model.id) ?? {}), id: model.id };
			const oldApi = out.api === undefined ? previousApi : asCustomApi(out.api);
			// Thinking values are wire values of the old API: they are filled in again for the new one.
			const newApi = model.api ?? provider.api;
			if (out.thinkingLevelMap !== undefined && !sameThinkingFamily(oldApi, newApi)) delete out.thinkingLevelMap;
			if (model.api && model.api !== provider.api) {
				// The model's Base URL follows the provider's, adjusted for its own API.
				out.api = model.api;
				out.baseUrl = modelBaseUrl(provider.baseUrl, provider.api, model.api);
			} else {
				delete out.api;
				// Drop a Base URL that was derived for another API.
				if (oldApi !== undefined && oldApi !== previousApi) delete out.baseUrl;
			}
			if (model.name && model.name !== model.id) out.name = model.name;
			else delete out.name;
			// `false` is kept so a model the user marked as non-reasoning is not filled in again.
			if (model.reasoning !== undefined) out.reasoning = model.reasoning;
			else delete out.reasoning;
			out.input = model.images ? ["text", "image"] : ["text"];
			const override = windowOverride(next, model.id);
			if (override?.contextWindow !== undefined && isObject(next.modelOverrides)) {
				const updated = { ...override };
				if (model.contextWindow) updated.contextWindow = model.contextWindow;
				else delete updated.contextWindow;
				next.modelOverrides = { ...next.modelOverrides, [model.id]: updated };
			}
			if (model.contextWindow) out.contextWindow = model.contextWindow;
			else delete out.contextWindow;
			if (model.maxTokens) out.maxTokens = model.maxTokens;
			else delete out.maxTokens;
			return out;
		});
	return next;
}
