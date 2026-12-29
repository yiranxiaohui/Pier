import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { isIP } from "node:net";
import { PierProtocolError, type ProxyNodeTest } from "@pier/protocol";
import { HttpsProxyAgent } from "https-proxy-agent";

const traceUrl = "https://www.cloudflare.com/cdn-cgi/trace";

export function parseTrace(body: string) {
	const ip = /^ip=(.+)$/m.exec(body)?.[1];
	const countryCode = /^loc=([A-Z]{2})$/m.exec(body)?.[1];
	if (!ip || !isIP(ip) || ip.includes("%") || !countryCode)
		throw new PierProtocolError("CONFLICT", "检测服务未返回有效的出口信息。");
	return { ip, countryCode };
}

/** An explicit CONNECT agent keeps even NO_PROXY=* from bypassing the node in the packaged Bun host. */
export async function probeProxy(proxy: string, signal: AbortSignal): Promise<ProxyNodeTest> {
	const agent = new HttpsProxyAgent<"http:">(new URL(proxy), { signal });
	try {
		const start = performance.now();
		const response = await new Promise<IncomingMessage>((resolve, reject) => {
			get(traceUrl, { agent, signal, rejectUnauthorized: true }, resolve).on("error", reject);
		});
		const latencyMs = Math.max(1, Math.round(performance.now() - start));
		if (response.statusCode !== 200) {
			response.destroy();
			throw new PierProtocolError("CONFLICT", "检测服务未正常响应，请稍后重试。");
		}
		let body = "";
		for await (const chunk of response) {
			body += chunk.toString();
			if (body.length > 4096) throw new Error("Trace response too large");
		}
		return { ...parseTrace(body), latencyMs, testedAt: new Date().toISOString() };
	} finally {
		agent.destroy();
	}
}
