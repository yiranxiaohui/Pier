import { execFile } from "node:child_process";

/** Native plugin installs and removals are bounded below the clients' request timeout. */
export const PLUGIN_CLI_TIMEOUT_MS = 60_000;

interface CliRun {
	/** Exit code; `null` when the command did not exit on its own. */
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** Why the command could not be started. */
	spawnError?: string;
}

export function runPluginCli(
	executable: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<CliRun> {
	return new Promise((done) => {
		try {
			execFile(
				executable,
				args,
				{
					cwd: options.cwd,
					env: options.env,
					timeout: PLUGIN_CLI_TIMEOUT_MS,
					maxBuffer: 1024 * 1024,
					windowsHide: true,
					// npm installs .cmd shims on Windows, which only a shell runs.
					shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(executable),
				},
				(error, stdout, stderr) => {
					const run = { stdout: String(stdout), stderr: String(stderr) };
					if (!error) return done({ ...run, code: 0, timedOut: false });
					const { code, killed, signal } = error as { code?: unknown; killed?: boolean; signal?: unknown };
					done({
						...run,
						code: typeof code === "number" ? code : null,
						timedOut: Boolean(killed && signal),
						// A string code (`ENOENT`, `EACCES`) means the command never ran.
						...(typeof code === "string" ? { spawnError: error.message } : {}),
					});
				},
			);
		} catch (error) {
			// Invalid native executables can throw before the callback on macOS and Windows.
			done({
				code: null,
				stdout: "",
				stderr: "",
				timedOut: false,
				spawnError: error instanceof Error ? error.message : String(error),
			});
		}
	});
}
