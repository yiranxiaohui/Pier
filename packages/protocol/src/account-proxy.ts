import { z } from "zod";

/** Used in a copied shell command. Accept only an origin, never credentials or URL parameters. */
export const AccountProxySchema = z
	.string()
	.trim()
	.max(512)
	.transform((input, ctx) => {
		if (/^https?:\/\/(?:[a-z\d.-]+|\[[a-f\d:.]+\])(?::\d+)?\/?$/i.test(input)) {
			try {
				const url = new URL(input);
				if (url.hostname && url.port !== "0") return url.origin;
			} catch {
				// Invalid address or port.
			}
		}
		ctx.addIssue({ code: "custom", message: "请填写 HTTP 或 HTTPS 代理地址，不含账号、密码、路径或参数" });
		return z.NEVER;
	});

/** Override both spellings for this process only. OAuth callbacks and local tools stay local. */
export function accountProxyEnv(proxy: string): Record<string, string> {
	const url = AccountProxySchema.parse(proxy);
	const local = "localhost,127.0.0.1,::1,[::1],.local";
	return { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: local, no_proxy: local };
}
