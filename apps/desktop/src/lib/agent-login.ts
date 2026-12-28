import { accountProxyEnv, type NativeAgentRuntime } from "@pier/protocol";

/** Run the vendor's login CLI with a process-local proxy, keeping the caller's shell unchanged. */
export function agentLoginCommand(
	runtime: NativeAgentRuntime,
	executable: string,
	windows: boolean,
	proxy?: string,
): string {
	const quoted = windows
		? `'${executable.replace(/['‘’‚‛]/g, (c) => c + c)}'`
		: `'${executable.replaceAll("'", "'\\''")}'`;
	const args = runtime === "codex" ? " login" : proxy ? " auth login --claudeai" : "";
	const command = `${windows ? "& " : ""}${quoted}${args}`;
	if (!proxy) return command;
	const vars = Object.entries(accountProxyEnv(proxy));
	if (!windows) return `env ${vars.map(([k, v]) => `${k}='${v}'`).join(" ")} ${command}`;

	// PowerShell's environment is process-wide, even inside a script block. Always restore it.
	const keys = vars.filter(([k]) => k === k.toUpperCase());
	const save = keys.map(([k]) => `$old${k} = $env:${k}`).join("; ");
	const set = keys.map(([k, v]) => `$env:${k} = '${v}'`).join("; ");
	const restore = keys.map(([k]) => `$env:${k} = $old${k}`).join("; ");
	return `& { ${save}; try { ${set}; ${command} } finally { ${restore} } }`;
}
