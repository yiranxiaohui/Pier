import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { PierProtocolError } from "@pier/protocol";
import { parse } from "yaml";
import { z } from "zod";

/** Never spread a subscription object into Xray. Only generate a single outbound, with no file or routing options. */
const text = z
	.string()
	.max(4096)
	.refine((s) => !/[\r\n\0]/.test(s));
const pathOptions = { path: text, host: text };
export const StoredNodeSchema = z.object({
	id: z.uuid(),
	name: text,
	protocol: text,
	outbound: z.object({
		protocol: z.enum(["socks", "http", "trojan", "shadowsocks", "vmess", "vless"]),
		settings: z.object({
			address: text,
			port: z.int().min(1).max(65535),
			user: text.optional(),
			pass: text.optional(),
			id: text.optional(),
			encryption: text.optional(),
			flow: text.optional(),
			security: text.optional(),
			password: text.optional(),
			method: text.optional(),
		}),
		streamSettings: z.object({
			network: z.enum(["tcp", "raw", "ws", "grpc", "xhttp", "httpupgrade"]),
			security: z.enum(["tls", "reality"]).optional(),
			tlsSettings: z
				.object({ serverName: text, fingerprint: text.optional(), alpn: z.array(text).max(16).optional() })
				.optional(),
			realitySettings: z.object({ serverName: text, fingerprint: text, publicKey: text, shortId: text }).optional(),
			wsSettings: z.object(pathOptions).optional(),
			httpupgradeSettings: z.object(pathOptions).optional(),
			xhttpSettings: z.object({ ...pathOptions, mode: text }).optional(),
			grpcSettings: z.object({ serviceName: text }).optional(),
		}),
	}),
});

export type StoredNode = z.infer<typeof StoredNodeSchema>;

type Fields = Record<string, unknown>;

function fields(input: unknown): Fields {
	return typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Fields) : {};
}

function str(value: unknown) {
	return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function required(value: unknown) {
	const text = str(value);
	if (!text || text.length > 4096 || /[\r\n\0]/.test(text)) throw new Error("Invalid field");
	return text;
}

function decode(s: string) {
	if (!/^[a-zA-Z0-9+/_=-]+$/.test(s)) throw new Error("Invalid base64");
	return Buffer.from(s, "base64").toString("utf8");
}

function shareLink(line: string): Fields {
	if (/^vmess:\/\//i.test(line)) {
		const v = fields(JSON.parse(decode(line.slice(8).split("#")[0] ?? "")));
		if (v.type && v.type !== "none" && v.net !== "grpc") throw new Error("Unsupported VMess header");
		return {
			type: "vmess",
			name: v.ps,
			server: v.add,
			port: v.port,
			uuid: v.id,
			cipher: v.scy,
			alterId: v.aid,
			network: v.net,
			tls: v.tls === "tls",
			servername: v.sni,
			alpn: v.alpn,
			"client-fingerprint": v.fp,
			"ws-opts": { path: v.path, headers: { Host: v.host } },
			"grpc-opts": { "grpc-service-name": v.path },
		};
	}
	// Shadowsocks accepts both SIP002 and legacy base64(method:password@host:port).
	if (/^ss:\/\//i.test(line) && !line.split("#")[0]?.includes("@")) {
		const [data, label] = line.slice(5).split("#");
		const decoded = decode(data ?? "");
		const at = decoded.lastIndexOf("@");
		if (at < 1) throw new Error("Invalid Shadowsocks link");
		line = `ss://${Buffer.from(decoded.slice(0, at)).toString("base64url")}${decoded.slice(at)}#${label ?? ""}`;
	}
	const url = new URL(line);
	const type = url.protocol.slice(0, -1);
	const query = url.searchParams;
	let user = decodeURIComponent(url.username);
	let password = decodeURIComponent(url.password);
	if (type === "socks" && user && !password) {
		const auth = decode(user);
		const colon = auth.indexOf(":");
		if (colon < 1) throw new Error("Invalid SOCKS credentials");
		user = auth.slice(0, colon);
		password = auth.slice(colon + 1);
	}
	let cipher = user;
	if (type === "ss" && !password) {
		const pair = decode(user);
		const colon = pair.indexOf(":");
		if (colon <= 0) throw new Error("Invalid Shadowsocks credentials");
		cipher = pair.slice(0, colon);
		password = pair.slice(colon + 1);
	}
	const simple = ["socks", "socks5", "socks5h", "http", "https"].includes(type);
	if (simple && ((url.pathname && url.pathname !== "/") || url.search)) throw new Error("Expected proxy origin");
	const security = query.get("security") ?? (type === "trojan" || type === "https" ? "tls" : "none");
	if (!["none", "tls", "reality"].includes(security) || (query.get("headerType") ?? "none") !== "none")
		throw new Error("Unsupported security or header");
	return {
		type,
		name: decodeURIComponent(url.hash.slice(1)),
		server: url.hostname,
		port: url.port || (type === "http" ? 80 : type === "https" ? 443 : undefined),
		username: user,
		uuid: user,
		password: type === "trojan" ? user : password,
		cipher,
		plugin: query.get("plugin"),
		flow: query.get("flow"),
		encryption: query.get("encryption"),
		network: query.get("type"),
		tls: security === "tls",
		servername: query.get("sni"),
		"client-fingerprint": query.get("fp"),
		alpn: query.get("alpn"),
		"reality-opts":
			security === "reality" ? { "public-key": query.get("pbk"), "short-id": query.get("sid") } : undefined,
		"ws-opts": { path: query.get("path"), headers: { Host: query.get("host") } },
		"grpc-opts": { "grpc-service-name": query.get("serviceName") },
		"xhttp-opts": { mode: query.get("mode"), path: query.get("path"), host: query.get("host") },
	};
}

function transport(v: Fields, address: string, protocol: string): Fields {
	const network = str(v.network) || "tcp";
	if (v.tls !== undefined && typeof v.tls !== "boolean") throw new Error("Invalid TLS flag");
	const stream: Fields = { network };
	const ws = fields(v["ws-opts"]);
	const host = str(fields(ws.headers).Host ?? fields(ws.headers).host);
	if (network === "ws" || network === "httpupgrade") {
		stream[`${network}Settings`] = { path: str(ws.path) || "/", host };
	} else if (network === "grpc") {
		stream.grpcSettings = { serviceName: str(fields(v["grpc-opts"])["grpc-service-name"]) };
	} else if (network === "xhttp") {
		const xhttp = fields(v["xhttp-opts"]);
		stream.xhttpSettings = { path: str(xhttp.path) || "/", host: str(xhttp.host), mode: str(xhttp.mode) || "auto" };
	} else if (network !== "tcp" && network !== "raw") {
		throw new Error("Unsupported network");
	}
	const serverName = str(v.sni || v.servername) || host || address;
	const fingerprint = str(v["client-fingerprint"]);
	if (v["reality-opts"]) {
		const reality = fields(v["reality-opts"]);
		stream.security = "reality";
		stream.realitySettings = {
			serverName,
			fingerprint: fingerprint || "chrome",
			publicKey: required(reality["public-key"]),
			shortId: str(reality["short-id"]),
		};
	} else if (v.tls === true || v.type === "https" || (protocol === "trojan" && v.tls !== false)) {
		const alpn = (Array.isArray(v.alpn) ? v.alpn.map(str) : str(v.alpn).split(",")).filter(Boolean);
		stream.security = "tls";
		stream.tlsSettings = { serverName, ...(fingerprint && { fingerprint }), ...(alpn.length && { alpn }) };
	}
	return stream;
}

const protocolLabels: Record<StoredNode["outbound"]["protocol"], string> = {
	socks: "SOCKS5",
	http: "HTTP",
	vmess: "VMess",
	vless: "VLESS",
	trojan: "Trojan",
	shadowsocks: "Shadowsocks",
};

function convert(v: Fields): StoredNode {
	const server = required(v.server)
		.trim()
		.replace(/^\[(.*)\]$/, "$1");
	const address = isIP(server) ? server : domainToASCII(server);
	const port = Number(required(v.port));
	if (
		!address ||
		(!isIP(server) && (!/^[a-z\d._-]+$/i.test(address) || /[/:@?%#\\]/.test(server))) ||
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65535 ||
		address.length > 253 ||
		v.plugin ||
		v["dialer-proxy"]
	)
		throw new Error("Unsupported endpoint");
	const type = required(v.type).toLowerCase();
	const protocol = ["socks5", "socks5h"].includes(type)
		? "socks"
		: type === "https"
			? "http"
			: type === "ss"
				? "shadowsocks"
				: type;
	const settings: StoredNode["outbound"]["settings"] = { address, port };
	switch (protocol) {
		case "socks":
		case "http":
			if (v.username || v.password) {
				settings.user = required(v.username);
				settings.pass = required(v.password);
			}
			break;
		case "vless":
			settings.id = required(v.uuid);
			settings.encryption = str(v.encryption) || "none";
			if (v.flow) settings.flow = required(v.flow);
			break;
		case "vmess":
			if (Number(v.alterId ?? 0) !== 0) throw new Error("Legacy VMess");
			settings.id = required(v.uuid);
			settings.security = str(v.cipher) || "auto";
			break;
		case "trojan":
			settings.password = required(v.password);
			break;
		case "shadowsocks":
			settings.method = required(v.cipher);
			settings.password = required(v.password);
			break;
		default:
			throw new Error("Unsupported proxy type");
	}
	const streamSettings = transport(v, address, protocol);
	const label = str(v.name)
		.replace(/[\p{Cc}\p{Cf}]/gu, "")
		.trim()
		.slice(0, 96);
	// A missing or clearly credential-bearing label must never expose a URL or a password to clients.
	const sensitive = [settings.user, settings.pass, settings.password, settings.id].some(
		(s) => typeof s === "string" && (s === label || (s.length >= 4 && label.includes(s))),
	);
	const endpoint = isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`;
	const name = !label || label.includes("://") || sensitive ? endpoint : label;
	return StoredNodeSchema.parse({
		id: randomUUID(),
		name,
		protocol: protocol === "http" && streamSettings.security === "tls" ? "HTTPS" : protocolLabels[protocol],
		outbound: { protocol, settings, streamSettings },
	});
}

export function parseNodes(input: string): { nodes: StoredNode[]; skipped: number } {
	let text = input.trim();
	let entries: unknown[];
	try {
		if (/^[a-z0-9+/=_\s-]+$/i.test(text)) text = decode(text.replace(/\s/g, "")).trim();
		if (/^\s*["']?proxies["']?\s*:/m.test(text) || text.startsWith("{")) {
			const data = fields(parse(text, { maxAliasCount: 20, logLevel: "silent", schema: "core" }));
			if (!Array.isArray(data.proxies)) throw new Error("Missing proxies");
			entries = data.proxies;
		} else {
			entries = text
				.split(/\r?\n/)
				.map((s) => s.trim())
				.filter((s) => s && !s.startsWith("#"));
		}
	} catch {
		throw new PierProtocolError("BAD_REQUEST", "无法解析订阅，请检查 Base64 或 Clash YAML 格式。");
	}
	if (entries.length > 2000) throw new PierProtocolError("BAD_REQUEST", "单个来源最多支持 2,000 个节点。");
	const nodes: StoredNode[] = [];
	for (const entry of entries) {
		try {
			const node = convert(typeof entry === "string" ? shareLink(entry) : fields(entry));
			nodes.push(node);
		} catch {
			// Invalid, unsupported or incomplete entries never fall back to a direct connection.
		}
	}
	if (!nodes.length)
		throw new PierProtocolError(
			"BAD_REQUEST",
			"没有可用节点，请检查订阅内容或协议。支持 SOCKS5、HTTP(S)、VLESS、VMess、Trojan 和 Shadowsocks。",
		);
	return { nodes, skipped: entries.length - nodes.length };
}
