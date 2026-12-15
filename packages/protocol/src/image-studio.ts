import { z } from "zod";

// Leave space for the base64 encoding inside the connection's 16 MiB send buffer.
export const STUDIO_IMAGE_BYTES = 10 * 1024 * 1024;
export const STUDIO_IMAGE_PIXELS = 16_777_216;
export const STUDIO_MASK_BYTES = 4 * 1024 * 1024 - 1;
export const STUDIO_TIMEOUT_MS = 5 * 60_000;
export const STUDIO_PROMPT_LIMIT = 32_000;
export const STUDIO_MODEL_LIMIT = 100;

const Id = z.string().min(1).max(128);
const Model = z.string().trim().min(1).max(256);
const BaseUrl = z
	.string()
	.trim()
	.max(2048)
	.refine((value) => {
		try {
			const url = new URL(value);
			return /^https?:\/\//i.test(value) && !url.username && !url.password && !/[?#]/.test(value);
		} catch {
			return false;
		}
	}, "请填写不含凭据、查询参数或片段的 HTTP(S) 地址");

export const StudioProviderSchema = z.object({
	id: Id,
	name: z.string().trim().min(1).max(80),
	baseUrl: BaseUrl,
	models: z.array(Model).min(1).max(STUDIO_MODEL_LIMIT),
	/** Only for APIs that require an explicit response_format. */
	requestBase64: z.boolean(),
	/** Omission preserves a key only for an unchanged address. Empty removes it. */
	apiKey: z
		.string()
		.trim()
		.max(4096)
		.regex(/^[^\r\n]*$/)
		.optional(),
});

export type StudioProvider = Omit<z.infer<typeof StudioProviderSchema>, "apiKey"> & { hasApiKey: boolean };

const encoded = (max: number) =>
	z
		.string()
		.min(4)
		.max(Math.ceil(max / 3) * 4)
		.regex(/^[A-Za-z0-9+/]+={0,2}$/)
		.refine((value) => value.length % 4 === 0);

const StudioImageSchema = z.object({
	mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
	data: encoded(STUDIO_IMAGE_BYTES),
});
export type StudioImage = z.infer<typeof StudioImageSchema>;

/** A draft connection can fetch its model list before saving a name or any model IDs. */
export const StudioModelQuerySchema = StudioProviderSchema.pick({ baseUrl: true, apiKey: true }).extend({
	providerId: Id.optional(),
});
export type StudioModelQuery = z.infer<typeof StudioModelQuerySchema>;
export interface StudioModelOption {
	id: string;
	/** Only a hint for ordering the picker. Listing a model does not verify an edit or generation. */
	hint: "declared" | "name" | "unknown";
}

export const ImageStudioMethodSchemas = {
	"imageStudio.listModels": StudioModelQuerySchema,
	"imageStudio.providers": z.object({}).optional(),
	"imageStudio.saveProvider": StudioProviderSchema,
	"imageStudio.removeProvider": z.object({ id: Id }),
	"imageStudio.create": z.object({
		id: Id,
		providerId: Id,
		baseUrl: BaseUrl,
		model: Model,
		prompt: z.string().trim().min(1).max(STUDIO_PROMPT_LIMIT),
		size: z.enum(["auto", "1024x1024", "1536x1024", "1024x1536", "1536x864", "864x1536"]),
		quality: z.enum(["auto", "low", "medium", "high"]),
		source: StudioImageSchema.extend({ mask: encoded(STUDIO_MASK_BYTES).optional() }).optional(),
	}),
	"imageStudio.cancel": z.object({ id: Id }),
};
export type StudioRequest = z.infer<(typeof ImageStudioMethodSchemas)["imageStudio.create"]>;
