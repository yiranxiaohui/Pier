import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentLoginCommand } from "../src/lib/agent-login.ts";

describe("native login commands", () => {
	const proxy = "http://127.0.0.1:7890";

	it("keeps the original login commands when no proxy is set", () => {
		expect(agentLoginCommand("codex", "/bin/codex", false)).toBe("'/bin/codex' login");
		expect(agentLoginCommand("claude-code", "C:\\Tools\\claude.exe", true)).toBe("& 'C:\\Tools\\claude.exe'");
	});

	it.skipIf(process.platform === "win32")(
		"runs both CLIs with a local proxy and restores the parent environment",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "pier-login-"));
			try {
				const exe = join(dir, "user's cli");
				writeFileSync(exe, '#!/bin/sh\necho "$*|$HTTP_PROXY|$https_proxy|$NO_PROXY"\n', { mode: 0o700 });
				for (const runtime of ["codex", "claude-code"] as const) {
					const cmd = agentLoginCommand(runtime, exe, false, proxy);
					const output = execFileSync("/bin/sh", ["-c", `${cmd}\necho "$HTTP_PROXY"`], {
						env: { ...process.env, HTTP_PROXY: "previous", https_proxy: "old", NO_PROXY: "*" },
						encoding: "utf8",
					});
					const args = runtime === "codex" ? "login" : "auth login --claudeai";
					expect(output).toContain(`${args}|${proxy}|${proxy}|localhost,127.0.0.1,::1`);
					expect(output.trim().endsWith("\nprevious")).toBe(true);
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it("restores PowerShell environment variables even if login fails", () => {
		const cmd = agentLoginCommand("codex", "C:\\User's files\\codex.exe", true, proxy);
		expect(cmd).toContain(`$env:HTTPS_PROXY = '${proxy}'`);
		expect(cmd).toContain("& 'C:\\User''s files\\codex.exe' login");
		expect(cmd).toContain("finally {");
		expect(cmd).toContain("$env:NO_PROXY = $oldNO_PROXY");
	});
});
