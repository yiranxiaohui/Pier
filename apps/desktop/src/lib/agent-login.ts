import { accountEnvKeys, accountProxyEnv, claudeProxyArgs, type NativeAgentRuntime } from "@pier/protocol";

/** Run the vendor's login CLI with a process-local proxy, keeping the caller's shell unchanged. */
export function agentLoginCommand(
	runtime: NativeAgentRuntime,
	executable: string,
	windows: boolean,
	proxy?: string,
	directory?: string,
	action: "login" | "logout" = "login",
): string {
	const quote = (value: string) =>
		windows ? `'${value.replace(/['‘’‚‛]/g, (c) => c + c)}'` : `'${value.replaceAll("'", "'\\''")}'`;
	const args =
		action === "logout"
			? runtime === "codex"
				? " logout"
				: " auth logout"
			: runtime === "codex"
				? " login"
				: directory || proxy
					? " auth login --claudeai"
					: "";
	let options = "";
	if (runtime === "claude-code" && proxy) {
		// Windows PowerShell and .cmd shims need escaped quotes in native JSON arguments.
		const legacy = windows && /\.(cmd|bat)$/i.test(executable);
		const json = quote(claudeProxyArgs(proxy, legacy)[1]);
		const settings =
			windows && !legacy
				? `$(if ($PSVersionTable.PSVersion -ge [version]'7.3' -and $PSNativeCommandArgumentPassing -ne 'Legacy') { ${json} } else { ${json}.Replace('"','\\"') })`
				: json;
		options = ` --settings ${settings}`;
	}
	const command = `${windows ? "& " : ""}${quote(executable)}${options}${args}`;
	if (!proxy && !directory) return command;
	const vars = Object.entries(proxy ? accountProxyEnv(proxy) : {});
	const unset = directory ? accountEnvKeys(runtime) : [];
	if (directory) vars.push([runtime === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR", directory]);
	if (!windows)
		return ["env", ...unset.map((key) => `-u ${key}`), ...vars.map(([k, v]) => `${k}=${quote(v)}`), command].join(" ");

	// PowerShell's environment is process-wide, even inside a script block. Always restore it.
	const keys = vars.filter(([k]) => k === k.toUpperCase());
	const names = [...unset, ...keys.map(([k]) => k)];
	const save = names.map((k) => `$old${k} = $env:${k}`).join("; ");
	const set = [...unset.map((k) => `$env:${k} = $null`), ...keys.map(([k, v]) => `$env:${k} = ${quote(v)}`)].join("; ");
	const restore = names.map((k) => `$env:${k} = $old${k}`).join("; ");
	return `& { ${save}; try { ${set}; ${command} } finally { ${restore} } }`;
}
