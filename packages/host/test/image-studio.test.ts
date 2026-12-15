import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageStudioMethodSchemas, LOCAL_ONLY_METHODS, STUDIO_TIMEOUT_MS, type StudioRequest } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageStudioService } from "../src/image-studio.ts";
import { noisePng, startTestHost } from "./helpers.ts";

const provider = {
	id: "one",
	name: "Studio",
	baseUrl: "https://studio.example/v1",
	models: ["test", "custom"],
	apiKey: "test-secret",
	requestBase64: false,
};
const request: StudioRequest = {
	id: "job",
	providerId: provider.id,
	baseUrl: provider.baseUrl,
	model: "custom",
	prompt: "山与海",
	size: "1024x1024",
	quality: "auto",
};
const image = { mimeType: "image/png" as const, data: noisePng(20, 30) };
const upstream = () => Response.json({ data: [{ b64_json: image.data }] });
let root: string;
let file: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pier-image-studio-"));
	file = join(root, "image-studio.json");
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	vi.useRealTimers();
});

function service(fetcher: typeof fetch) {
	const studio = new ImageStudioService(file, fetcher);
	studio.saveProvider(provider);
	return studio;
}

describe("image studio", () => {
	it("only exposes redacted settings to local clients and supports multiple providers", async () => {
		for (const name of Object.keys(ImageStudioMethodSchemas))
			expect(LOCAL_ONLY_METHODS.has(name as keyof typeof ImageStudioMethodSchemas)).toBe(true);
		const host = await startTestHost();
		try {
			const client = await host.connect();
			expect(await client.request("imageStudio.providers")).toEqual([]);
			const saved = await client.request("imageStudio.saveProvider", provider);
			expect(saved[0]?.hasApiKey).toBe(true);
			expect(saved[0]).not.toHaveProperty("apiKey");
			expect(await client.request("imageStudio.providers")).toEqual(saved);
			await client.request("imageStudio.saveProvider", { ...provider, id: "two" });
			expect(await client.request("imageStudio.removeProvider", { id: "two" })).toEqual(saved);
			expect(await client.request("imageStudio.cancel", { id: "no-job" })).toEqual({ cancelled: false });
		} finally {
			await host.close();
		}
	});

	it("discovers NewAPI and OpenAI model IDs without changing saved settings or exposing the key", async () => {
		const fetcher = vi.fn<typeof fetch>(async () =>
			Response.json({
				object: "list",
				data: [
					{ id: "chat" },
					{ id: "gpt-image-2" },
					{ id: "alias", supported_endpoint_types: ["openai"] },
					{ id: "alias", supported_endpoint_types: ["openai", "image-generation"] },
					{ id: "custom", architecture: { output_modalities: ["image"] } },
					{ id: " DALL-E-3 " },
					{ id: "image-embedding" },
					"gpt-image-2",
					null,
					3,
					{ id: " " },
					{ id: provider.apiKey },
					{ id: "invalid,model" },
				],
			}),
		);
		const studio = service(fetcher);
		const before = readFileSync(file, "utf8");
		expect(await studio.listModels({ providerId: provider.id, baseUrl: `${provider.baseUrl}/` })).toEqual([
			{ id: "alias", hint: "declared" },
			{ id: "custom", hint: "declared" },
			{ id: "gpt-image-2", hint: "name" },
			{ id: "DALL-E-3", hint: "name" },
			{ id: "chat", hint: "unknown" },
			{ id: "image-embedding", hint: "unknown" },
		]);
		expect(fetcher).toHaveBeenCalledExactlyOnceWith(
			`${provider.baseUrl}/models`,
			expect.objectContaining({
				method: "GET",
				redirect: "error",
				headers: expect.objectContaining({ Authorization: "Bearer test-secret" }),
			}),
		);
		expect(readFileSync(file, "utf8")).toEqual(before);
	});

	it("uses a draft key but never forwards a saved key to a changed address or a cleared draft", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => Response.json(["custom-alias"]));
		const studio = service(fetcher);
		const lookup = { providerId: provider.id, baseUrl: provider.baseUrl };
		expect(await studio.listModels({ baseUrl: provider.baseUrl, apiKey: "unsaved" })).toEqual([
			{ id: "custom-alias", hint: "unknown" },
		]);
		await studio.listModels({ ...lookup, apiKey: "replacement" });
		await studio.listModels({ ...lookup, apiKey: "" });
		await studio.listModels({ ...lookup, baseUrl: `${provider.baseUrl}/other` });
		await studio.listModels({ ...lookup, baseUrl: "https://different.example/v1" });
		await studio.listModels({ ...lookup, providerId: "other" });
		await studio.listModels(lookup);
		expect(fetcher.mock.calls.map(([, opts]) => new Headers(opts?.headers).get("Authorization"))).toEqual([
			"Bearer unsaved",
			"Bearer replacement",
			null,
			null,
			null,
			null,
			"Bearer test-secret",
		]);
	});

	it("handles empty, oversized, failed and malformed model lists without echoing upstream data", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ data: [] }))
			.mockResolvedValueOnce(new Response(provider.apiKey, { status: 401 }))
			.mockResolvedValueOnce(new Response(provider.apiKey, { status: 404 }))
			.mockResolvedValueOnce(new Response("x".repeat(4 * 1024 * 1024 + 1)))
			.mockResolvedValueOnce(Response.json({ error: provider.apiKey }))
			.mockResolvedValueOnce(new Response(provider.apiKey))
			.mockRejectedValueOnce(new Error(provider.apiKey));
		const studio = service(fetcher);
		const lookup = { providerId: provider.id, baseUrl: provider.baseUrl };
		expect(await studio.listModels(lookup)).toEqual([]);
		for (const expected of ["HTTP 401", "HTTP 404", "4 MiB", "兼容的模型列表", "获取模型失败", "获取模型失败"]) {
			const error = await studio.listModels(lookup).catch((e: Error) => e.message);
			expect(error).toContain(expected);
			expect(error).not.toContain(provider.apiKey);
		}
		expect(
			ImageStudioMethodSchemas["imageStudio.listModels"].safeParse({ baseUrl: "https://host/v1?key=private" }).success,
		).toBe(false);
	});

	it("keeps a private key only for the original address, rejecting stale selections", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => upstream());
		const studio = service(fetcher);
		if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
		const omitted = { ...provider, apiKey: undefined };
		expect(studio.saveProvider({ ...omitted, baseUrl: `${provider.baseUrl}/` })[0]?.hasApiKey).toBe(true);
		expect(studio.saveProvider({ ...omitted, baseUrl: "https://other.example/v1" })[0]?.hasApiKey).toBe(false);
		expect(readFileSync(file, "utf8")).not.toContain(provider.apiKey);
		await expect(studio.create("a", request)).rejects.toThrow("重新选择");
		expect(fetcher).not.toHaveBeenCalled();
		studio.saveProvider(provider);
		expect(studio.saveProvider({ ...provider, apiKey: "" })[0]?.hasApiKey).toBe(false);
		writeFileSync(file, "{");
		expect(() => studio.providers()).toThrow("配置文件");
	});

	it("sends generation JSON and multipart edits with the original image and a matching PNG mask", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => upstream());
		const studio = service(fetcher);
		expect(await studio.create("a", request)).toEqual(image);
		const [url, init] = fetcher.mock.calls[0] ?? [];
		expect(url).toBe(`${provider.baseUrl}/images/generations`);
		expect(init).toMatchObject({
			method: "POST",
			redirect: "error",
			headers: { Authorization: "Bearer test-secret", "Content-Type": "application/json" },
		});
		expect(JSON.parse(String(init?.body))).toEqual({ model: "custom", prompt: request.prompt, size: request.size });
		studio.saveProvider({ ...provider, requestBase64: true });
		const mask = noisePng(20, 30, 5);
		await studio.create("a", { ...request, source: { ...image, mask }, size: "auto", quality: "high" });
		expect(fetcher.mock.calls[1]?.[0]).toBe(`${provider.baseUrl}/images/edits`);
		const form = fetcher.mock.calls[1]?.[1]?.body as FormData;
		expect(form.get("quality")).toBe("high");
		expect(form.has("size")).toBe(false);
		expect(form.get("response_format")).toBe("b64_json");
		for (const [field, data] of [
			["image", image.data],
			["mask", mask],
		] as const) {
			const blob = form.get(field) as File;
			expect(blob.type).toBe("image/png");
			expect(Buffer.from(await blob.arrayBuffer()).toString("base64")).toBe(data);
		}
		await expect(studio.create("a", { ...request, source: { ...image, mask: noisePng(30, 20) } })).rejects.toThrow(
			"同尺寸",
		);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("bounds replies, rejects off-site downloads, never forwards credentials to file requests or echoes failures", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ data: [{ url: "/file.png" }] }))
			.mockResolvedValueOnce(new Response(Buffer.from(image.data, "base64")))
			.mockResolvedValueOnce(Response.json({ data: [{ url: "http://localhost/secret" }] }))
			.mockResolvedValueOnce(new Response(provider.apiKey, { status: 401 }))
			.mockRejectedValueOnce(new Error(provider.apiKey))
			.mockResolvedValueOnce(Response.json({ data: [{ b64_json: "YWJj" }] }))
			.mockResolvedValueOnce(new Response("a".repeat(14 * 1024 * 1024)));
		const studio = service(fetcher);
		expect(await studio.create("a", request)).toEqual(image);
		expect(fetcher.mock.calls[1]?.[1]).not.toHaveProperty("headers");
		for (const message of ["其他站点", "HTTP 401", "返回格式", "PNG", "过大"]) {
			await expect(studio.create("a", request)).rejects.toThrow(message);
		}
		expect(fetcher).toHaveBeenCalledTimes(7);
	});

	it("cancels only the matching job and times out a stalled service", async () => {
		vi.useFakeTimers();
		const studio = service(
			async (_url, init) =>
				new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
		);
		const cancelled = expect(studio.create("a", request)).rejects.toThrow("取消");
		expect(studio.cancel("b", request.id)).toBe(false);
		expect(studio.cancel("a", "other")).toBe(false);
		await expect(studio.create("a", request)).rejects.toThrow("正在生成");
		expect(studio.cancel("a", request.id)).toBe(true);
		await cancelled;
		const timedOut = expect(studio.create("a", request)).rejects.toThrow("超时");
		await vi.advanceTimersByTimeAsync(STUDIO_TIMEOUT_MS);
		await timedOut;
	});

	it("rejects unsupported inputs before dispatch", () => {
		for (const baseUrl of [
			"file:///test",
			"https://user:pass@example.org",
			"https://example.org?token=secret",
			"https://example.org/#key",
		]) {
			expect(ImageStudioMethodSchemas["imageStudio.saveProvider"].safeParse({ ...provider, baseUrl }).success).toBe(
				false,
			);
		}
		for (const invalid of [
			{ prompt: " " },
			{ source: { ...image, data: "!" } },
			{ source: { ...image, mimeType: "image/svg+xml" } },
		]) {
			expect(ImageStudioMethodSchemas["imageStudio.create"].safeParse({ ...request, ...invalid }).success).toBe(false);
		}
	});
});
