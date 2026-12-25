import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, fromBase64Url, fromHex, toBase64Url, toHex, utf8Decode, utf8Encode } from "./bytes.ts";
import { DHLEN, randomBytes } from "./noise.ts";
import { normalizeRelayUrl } from "./relay.ts";

/** Version of the links generated here. Version 1 links (plain query parameters) are still read. */
export const PAIRING_URI_VERSION = 2;

/** Everything a device needs to pair with a host, encoded in the desktop's QR code. */
export interface PairingInfo {
	hostId: string;
	hostName: string;
	/** Host static X25519 public key. */
	hostPublicKey: Uint8Array;
	/** Candidate `host:port` addresses, tried in order. IPv6 hosts are bracketed. */
	addresses: string[];
	/** Pier Relay URLs the host is registered with (`ws://` / `wss://`), tried after the addresses. */
	relays?: string[];
	/** One-time pairing code. */
	code: string;
}

const SEED_LENGTH = 16;
const CONTEXT = utf8Encode("pier-pair/2");

/** The seed is random for every link, so each derived key encrypts one message: the nonce is zero. */
function linkCipher(seed: Uint8Array) {
	return chacha20poly1305(hkdf(sha256, seed, undefined, CONTEXT, 32), new Uint8Array(12), CONTEXT);
}

/**
 * Fields of the encrypted part: tag byte, length (one byte below 128, otherwise two), value.
 * UUIDs and IPv4 addresses have a short form, which keeps the QR code within an 80-column
 * terminal. Readers skip tags they do not know.
 */
const FIELD = { hostKey: 1, hostId: 2, hostUuid: 3, name: 4, code: 5, address: 6, ipv4: 7, relay: 8 } as const;

function field(tag: number, value: Uint8Array | string): Uint8Array {
	const bytes = typeof value === "string" ? utf8Encode(value) : value;
	const length = bytes.length;
	if (length > 0x7fff) throw new PairingUriError("Pairing code is too long");
	return concatBytes(Uint8Array.from(length < 128 ? [tag, length] : [tag, 128 | (length >> 8), length & 255]), bytes);
}

function hostIdField(hostId: string): Uint8Array {
	return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(hostId)
		? field(FIELD.hostUuid, fromHex(hostId.replaceAll("-", "")))
		: field(FIELD.hostId, hostId);
}

function uuidText(bytes: Uint8Array): string {
	return toHex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

function addressField(address: string): Uint8Array {
	const parts = address.split(/[.:]/).map(Number);
	const port = parts[4] ?? 0;
	const bytes = Uint8Array.from([...parts.slice(0, 4), port >> 8, port & 255]);
	// Only what reads back unchanged; everything else (IPv6, names) stays text.
	return bytes.length === 6 && ipv4Text(bytes) === address ? field(FIELD.ipv4, bytes) : field(FIELD.address, address);
}

function ipv4Text(bytes: Uint8Array): string {
	const [a, b, c, d, high = 0, low = 0] = bytes;
	return `${a}.${b}.${c}.${d}:${(high << 8) | low}`;
}

/**
 * `pier://pair?v=2&d=<base64url>`, where `d` is a random 16-byte seed followed by the
 * ChaCha20-Poly1305 ciphertext of the {@link FIELD}s.
 *
 * The key travels in the link so that pasting or scanning it is all a device needs. This keeps
 * names, addresses and the code out of plain sight and detects damaged links; it does not protect
 * against somebody who has the whole link. What does is the code being short-lived and single-use,
 * and the confirmation on the host.
 */
export function formatPairingUri(info: PairingInfo): string {
	if (info.hostPublicKey.length !== DHLEN) throw new PairingUriError("Invalid host key in pairing code");
	const plain = concatBytes(
		field(FIELD.hostKey, info.hostPublicKey),
		hostIdField(info.hostId),
		field(FIELD.name, info.hostName),
		field(FIELD.code, info.code),
		...info.addresses.map(addressField),
		...(info.relays ?? []).map((relay) => field(FIELD.relay, relay)),
	);
	const seed = randomBytes(SEED_LENGTH);
	const sealed = linkCipher(seed).encrypt(plain);
	return `pier://pair?v=${PAIRING_URI_VERSION}&d=${toBase64Url(concatBytes(seed, sealed))}`;
}

export class PairingUriError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PairingUriError";
	}
}

const ADDRESS = /^(?:\[[0-9a-fA-F:.%\w-]+\]|[\w.-]+):\d{1,5}$/;

function parseQuery(query: string): Map<string, string> {
	const params = new Map<string, string>();
	for (const part of query.split("&")) {
		if (!part) continue;
		const eq = part.indexOf("=");
		const key = decodeURIComponent(eq < 0 ? part : part.slice(0, eq));
		const value = eq < 0 ? "" : decodeURIComponent(part.slice(eq + 1).replace(/\+/g, " "));
		params.set(key, value);
	}
	return params;
}

/** What a link says, before checking it. */
interface RawPairingInfo {
	hostId: string;
	hostName: string;
	hostPublicKey: Uint8Array;
	addresses: string[];
	relays: string[];
	code: string;
}

/** Version 1: `v=1&host=<id>&name=<name>&pk=<base64url>&addr=<a,b>&relay=<url,url>&code=<code>`. */
function readPlainLink(params: Map<string, string>): RawPairingInfo {
	let hostPublicKey: Uint8Array;
	try {
		hostPublicKey = fromBase64Url(params.get("pk") ?? "");
	} catch {
		throw new PairingUriError("Invalid host key in pairing code");
	}
	return {
		hostId: params.get("host") ?? "",
		hostName: params.get("name") ?? "",
		hostPublicKey,
		addresses: (params.get("addr") ?? "").split(","),
		relays: (params.get("relay") ?? "").split(","),
		code: params.get("code") ?? "",
	};
}

/** Version 2: decrypt what {@link formatPairingUri} sealed. */
function readEncryptedLink(params: Map<string, string>): RawPairingInfo {
	const damaged = () => new PairingUriError("Pairing code is damaged or incomplete; copy or scan it again");
	let plain: Uint8Array;
	try {
		const data = fromBase64Url(params.get("d") ?? "");
		plain = linkCipher(data.subarray(0, SEED_LENGTH)).decrypt(data.subarray(SEED_LENGTH));
	} catch {
		throw damaged();
	}
	const raw: RawPairingInfo = {
		hostId: "",
		hostName: "",
		hostPublicKey: new Uint8Array(0),
		addresses: [],
		relays: [],
		code: "",
	};
	for (let at = 0; at < plain.length; ) {
		const tag = plain[at++];
		let length = plain[at++] ?? 0;
		if (length >= 128) length = ((length & 127) << 8) | (plain[at++] ?? 0);
		const value = plain.slice(at, at + length);
		if (value.length !== length) throw damaged();
		at += length;
		if (tag === FIELD.hostKey) raw.hostPublicKey = value;
		else if (tag === FIELD.hostId) raw.hostId = utf8Decode(value);
		else if (tag === FIELD.hostUuid) raw.hostId = uuidText(value);
		else if (tag === FIELD.name) raw.hostName = utf8Decode(value);
		else if (tag === FIELD.code) raw.code = utf8Decode(value);
		else if (tag === FIELD.address) raw.addresses.push(utf8Decode(value));
		else if (tag === FIELD.ipv4) raw.addresses.push(ipv4Text(value));
		else if (tag === FIELD.relay) raw.relays.push(utf8Decode(value));
	}
	return raw;
}

/**
 * Parse (and decrypt) a scanned or pasted pairing URI. Throws {@link PairingUriError} with a
 * user-presentable reason.
 */
export function parsePairingUri(text: string): PairingInfo {
	const match = /^pier:\/\/pair\/?\?(.*)$/i.exec(text.trim());
	if (!match) throw new PairingUriError("Not a Pier pairing code");
	let params: Map<string, string>;
	try {
		params = parseQuery(match[1] ?? "");
	} catch {
		throw new PairingUriError("Malformed pairing code");
	}
	const version = params.get("v");
	if (version !== "1" && version !== "2") {
		throw new PairingUriError(`Unsupported pairing code version ${version ?? "?"}; update the app`);
	}
	const raw = version === "1" ? readPlainLink(params) : readEncryptedLink(params);
	if (!raw.hostId || !raw.code || !raw.hostPublicKey.length) throw new PairingUriError("Pairing code is incomplete");
	if (raw.hostPublicKey.length !== DHLEN) throw new PairingUriError("Invalid host key in pairing code");
	const addresses = raw.addresses.map((a) => a.trim()).filter((a) => ADDRESS.test(a));
	const relays: string[] = [];
	for (const item of raw.relays) {
		if (!item.trim()) continue;
		try {
			const url = normalizeRelayUrl(item);
			if (!relays.includes(url)) relays.push(url);
		} catch {
			// Skip relays this version cannot use.
		}
	}
	if (!addresses.length && !relays.length) throw new PairingUriError("Pairing code contains no reachable address");
	return {
		hostId: raw.hostId,
		hostName: raw.hostName || "Pier",
		hostPublicKey: raw.hostPublicKey,
		addresses,
		...(relays.length ? { relays: relays.slice(0, 4) } : {}),
		code: raw.code,
	};
}

/** `ws://` URL for a `host:port` address. */
export function addressToUrl(address: string): string {
	return `ws://${address}`;
}
