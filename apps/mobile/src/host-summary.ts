import type { ConnectionRoute } from "@pier/client";
import { relativeTime } from "./format.ts";
import type { PairedHost } from "./hosts.ts";
import type { HostView } from "./store.ts";

type Link = Pick<HostView, "connection" | "revoked" | "route">;

export function isHostConnected(link?: Link): boolean {
	return link?.connection === "open" && !link.revoked;
}

/** Only a live connection has a current route. A reconnect can still carry the previous route. */
function hostAddress(host: PairedHost, route?: ConnectionRoute) {
	if (route?.kind === "p2p") return { address: "P2P 直连", extra: 0 };
	const extra = Math.max(0, host.addresses.length + (host.relays?.length ?? 0) - 1);
	if (route?.kind === "direct") return { address: `直连 · ${route.address}`, extra };
	if (!route && host.addresses[0]) return { address: host.addresses[0], extra };
	const relay = route?.relay ?? host.relays?.[0];
	return { address: relay ? `中继 · ${relay.replace(/^wss?:\/\//, "")}` : "", extra };
}

interface HostStatus {
	tone: "danger" | "warning" | "ok" | "muted";
	label: string;
	description?: string;
}

function hostStatus(host: PairedHost, link?: Link): HostStatus {
	if (link?.revoked) return { tone: "danger", label: "需重新配对" };
	if (isHostConnected(link)) return { tone: "ok", label: "已连接" };
	if (link?.connection === "connecting") return { tone: "warning", label: "连接中" };
	if (link?.connection === "reconnecting") return { tone: "warning", label: "重连中" };
	const since = relativeTime(host.lastConnectedAt || host.pairedAt);
	if (!since) return { tone: "muted", label: "已配对" };
	return {
		tone: "muted",
		label: host.lastConnectedAt ? since : `${since} 配对`,
		description: host.lastConnectedAt ? `上次连接 ${since}` : `配对时间 ${since}`,
	};
}

export function hostSummary(host: PairedHost, link?: Link) {
	return {
		...hostStatus(host, link),
		...hostAddress(host, isHostConnected(link) ? link?.route : undefined),
	};
}
