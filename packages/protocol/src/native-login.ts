/** Validate before opening any URL received from a CLI or paired computer. */
export function nativeLoginUrl(runtime: "codex" | "claude-code", raw: string, device = false) {
	if (typeof raw !== "string" || raw.length > 8192) return;
	try {
		const url = new URL(raw);
		if (url.username || url.password || url.hash || url.protocol !== "https:" || url.port) return;
		if (runtime === "codex") {
			if (url.hostname !== "auth.openai.com") return;
			if (device) return url.pathname === "/codex/device" && !url.search ? url : undefined;
			if (url.pathname !== "/oauth/authorize") return;
		} else if (
			device ||
			!["claude.com", "claude.ai"].includes(url.hostname) ||
			!["/oauth/authorize", "/cai/oauth/authorize"].includes(url.pathname)
		)
			return;
		for (const name of ["state", "code_challenge", "client_id", "redirect_uri"])
			if (url.searchParams.getAll(name).length !== 1 || !url.searchParams.get(name)) return;
		const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
		if (
			redirect.protocol !== "http:" ||
			!["127.0.0.1", "localhost"].includes(redirect.hostname) ||
			Number(redirect.port) < 1024 ||
			redirect.username ||
			redirect.password ||
			redirect.search ||
			redirect.hash ||
			redirect.pathname !== (runtime === "codex" ? "/auth/callback" : "/callback")
		)
			return;
		return url;
	} catch {
		return;
	}
}

/** Check on both computers before handing a Claude callback to the next participant. */
export function claudeLoginQuery(url: URL, query: string): URLSearchParams | undefined {
	const params = new URLSearchParams(query);
	const state = params.get("state");
	if (!state || params.getAll("state").length !== 1 || state !== url.searchParams.get("state")) return;
	if (params.has("error")) return new URLSearchParams({ error: "access_denied", state });
	const code = params.get("code");
	if (!code || params.getAll("code").length !== 1) return;
	return new URLSearchParams({ code, state });
}
