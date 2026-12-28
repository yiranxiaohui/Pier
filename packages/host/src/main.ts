#!/usr/bin/env node
/**
 * Pier Host sidecar entry point.
 *
 * Prints exactly one JSON line to stdout once listening:
 *   {"type":"pier.ready","url":"ws://127.0.0.1:<port>","port":<port>,"token":"<local token>","pid":<pid>,...}
 * The desktop shell reads it to learn the port and token. Logs go to stderr.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { PROTOCOL_VERSION } from "@pier/protocol";
import { writePrivateFile } from "./config.ts";
import { DEFAULT_ALLOWED_ORIGINS, startLocalGateway } from "./gateway/local-gateway.ts";
import { PIER_HOST_VERSION, PierHost } from "./host.ts";
import { applyLoginShellPath } from "./login-shell-path.ts";
import { defaultPierDir, runtimeFilePath } from "./paths.ts";
import { checkPi } from "./pi/check.ts";
import { dropForeignPiPackageDir, PiLoader } from "./pi/sdk.ts";
import { createPtyTerminals } from "./pty-terminals.ts";
import { checkP2PSupport } from "./remote/p2p.ts";
import { StdioShell } from "./shell.ts";
import { createStandaloneUpdater } from "./standalone/updater.ts";
import { refreshWindowsPath } from "./windows-path.ts";

const HELP = `pier ${PIER_HOST_VERSION}

Usage: pier run [options]

Options:
  --port <n>          Local WebSocket port on 127.0.0.1 (default: random free port)
  --pier-dir <dir>    Pier state directory (default: $PIER_DIR or ~/.pier)
  --agent-dir <dir>   pi agent directory (default: pi's own resolution, ~/.pi/agent)
  --origin <origin>   Additional allowed WebSocket Origin (repeatable)
  --no-runtime-file   Do not write <pier-dir>/run/host.json for local tools
  --no-remote         Keep remote access (LAN) off for this run, whatever the saved setting
                      (a configured relay still works; see --relay)
  --remote-port <n>   Use this port for remote access in this run (default: saved, 7433)
  --remote-address <host:port>
                      Address to put into pairing codes instead of the detected LAN
                      addresses (repeatable; e.g. a Tailscale name or a forwarded port)
  --no-mdns           Do not advertise _pier._tcp over mDNS
  --relay <url>       Register with this Pier Relay in this run, whatever the saved setting
                      (wss://relay.example.com); its access token comes from
                      $PIER_RELAY_TOKEN for relays in private mode
  --no-p2p            Keep relayed connections on the relay (no peer-to-peer paths)
  --watch-stdin       Exit when stdin closes (sidecar mode: exit with the parent). The
                      desktop app also talks to the host over stdin / stdout then (its
                      updater, see src/shell.ts)
  --shell-terminals   With --watch-stdin: the desktop app runs terminals for the host's
                      clients (terminal.*), declared up front so clients that connect
                      before its first stdin message already see them
  --no-login-shell-path
                      Keep the inherited PATH. Otherwise, on macOS / Linux, a host whose
                      stdin is not a terminal (the desktop app, the systemd service) puts
                      the login shell's PATH in front of it (node, npm, pnpm, bun, git from
                      nvm, fnm, Homebrew, ...), at start and again before installing pi.
                      On Windows the host reads the user's PATH from the registry before
                      installing pi, whatever this option
  --check-pi          Load the installed pi, resize a sample image through it (Photon),
                      print the result, and exit
  --check-p2p         Open a local WebRTC data channel (peer-to-peer support), print the
                      result, and exit
  -h, --help          Show this help

Environment:
  PIER_LOCAL_TOKEN    Local token to require (default: random per start)
  PIER_RELAY_TOKEN    Access token for --relay
  PIER_PI_PATH        The pi to use: a pi command or pi's package directory (default: pi on
                      PATH, or pi's own installer location). pi is the user's own installation
                      (curl -fsSL https://pi.dev/install.sh | sh, or npm), loaded at runtime
`;

let runningHost: PierHost | undefined;
function writeLog(message: string): void {
	process.stderr.write(`[pier-host] ${message}\n`);
}
function log(message: string): void {
	runningHost?.recordLog(message);
	writeLog(message);
}

async function main(): Promise<void> {
	if (process.env.PIER_CLAUDE_BROWSER_DIR && process.argv[2]?.startsWith("https://")) {
		const { writeClaudeLoginLink } = await import("./native-login.ts");
		return writeClaudeLoginLink(process.env.PIER_CLAUDE_BROWSER_DIR, process.argv[2]);
	}
	if (process.argv[2] === "--claude-account-files") {
		const { runProfileFileOperation } = await import("./claude/profile-files.ts");
		return runProfileFileOperation();
	}
	// Not inherited by pi, its tools and terminals: see dropForeignPiPackageDir.
	const dropped = dropForeignPiPackageDir();
	if (dropped) writeLog(`ignoring PI_PACKAGE_DIR=${dropped}: assets of an older Pier, not a pi installation`);
	const { values } = parseArgs({
		options: {
			port: { type: "string" },
			"pier-dir": { type: "string" },
			"agent-dir": { type: "string" },
			origin: { type: "string", multiple: true },
			"no-runtime-file": { type: "boolean" },
			"no-remote": { type: "boolean" },
			"remote-port": { type: "string" },
			"remote-address": { type: "string", multiple: true },
			"no-mdns": { type: "boolean" },
			relay: { type: "string" },
			"no-p2p": { type: "boolean" },
			"watch-stdin": { type: "boolean" },
			"shell-terminals": { type: "boolean" },
			"no-login-shell-path": { type: "boolean" },
			"check-pi": { type: "boolean" },
			// The name before pi became the user's own installation.
			"check-images": { type: "boolean" },
			"check-p2p": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
		allowPositionals: false,
	});
	if (values.help) {
		process.stdout.write(HELP);
		return;
	}
	if (values["check-p2p"]) {
		const result = await checkP2PSupport();
		process.stdout.write(`${JSON.stringify(result)}\n`);
		process.exitCode = result.ok ? 0 : 1;
		setTimeout(() => process.exit(), 100).unref();
		return;
	}
	if (values["check-pi"] || values["check-images"]) {
		const result = await checkPi(new PiLoader({ log: writeLog }));
		process.stdout.write(`${JSON.stringify(result)}\n`);
		process.exitCode = result.ok ? 0 : 1;
		return;
	}

	const port = values.port === undefined ? 0 : Number(values.port);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid --port ${values.port}`);
	const pierDir = values["pier-dir"] ?? defaultPierDir();
	const token = process.env.PIER_LOCAL_TOKEN || randomBytes(32).toString("base64url");
	const remotePort = values["remote-port"] === undefined ? undefined : Number(values["remote-port"]);
	if (remotePort !== undefined && (!Number.isInteger(remotePort) || remotePort < 0 || remotePort > 65535)) {
		throw new Error(`Invalid --remote-port ${values["remote-port"]}`);
	}

	// Sidecar mode: the desktop app answers on stdin (its updater). Requests only go out on
	// stdout after the `pier.ready` line.
	const shell = values["watch-stdin"]
		? new StdioShell(process.stdin, process.stdout, { log, terminals: values["shell-terminals"] === true })
		: undefined;
	// Without the app, the host runs terminals itself where it can (the Pier executable on Linux
	// and macOS).
	const terminals = shell ? undefined : createPtyTerminals(PIER_HOST_VERSION);
	if (terminals) log("terminals: the host runs them in its own pseudo-terminals");
	// A Host started outside a terminal lacks the terminal's PATH: the desktop app from the Dock /
	// a launcher, and the systemd service, which keeps the PATH `pier install` ran with (often a
	// non-interactive SSH shell's, without nvm / fnm). Ask the login shell while the host starts,
	// so pi finds node / npm / pnpm / bun / git as it would in a terminal.
	const loginShellPath = !values["no-login-shell-path"] && process.platform !== "win32" && !process.stdin.isTTY;
	const loginPath = loginShellPath ? applyLoginShellPath().catch(() => undefined) : undefined;
	// Before installing pi, read the user's PATH again: a Node.js installed while the host runs is
	// then found without a restart (new terminals read the registry on Windows).
	const refreshPath =
		process.platform === "win32"
			? () => refreshWindowsPath()
			: loginShellPath
				? () => applyLoginShellPath()
				: undefined;
	const host = await PierHost.create({
		pierDir,
		// Listen before pi has loaded: reading its files can take seconds (Windows' virus scanner).
		deferPiLoad: true,
		...(shell ? { shell } : { updater: createStandaloneUpdater(pierDir) }),
		...(terminals ? { terminals } : {}),
		localToken: token,
		...(refreshPath ? { refreshPath } : {}),
		env: { loader: new PiLoader({ log }), ...(values["agent-dir"] ? { agentDir: values["agent-dir"] } : {}) },
		log: writeLog,
		remote: {
			...(values["no-remote"] ? { enabled: false } : {}),
			...(remotePort !== undefined ? { port: remotePort } : {}),
			...(values["remote-address"]?.length ? { advertiseAddresses: values["remote-address"] } : {}),
			...(values["no-mdns"] ? { mdns: false } : {}),
			...(values.relay
				? {
						relay: {
							url: values.relay,
							...(process.env.PIER_RELAY_TOKEN ? { token: process.env.PIER_RELAY_TOKEN } : {}),
						},
					}
				: {}),
			...(values["no-p2p"] ? { p2p: false } : {}),
		},
	});
	runningHost = host;
	const gateway = await startLocalGateway(host, {
		port,
		log,
		...(values.origin?.length ? { allowedOrigins: [...DEFAULT_ALLOWED_ORIGINS, ...values.origin] } : {}),
	});
	if (loginPath) {
		const added = await loginPath;
		if (added === undefined) log("could not read the login shell's PATH; using the inherited PATH");
		else if (added.length) {
			log(`added ${added.length} PATH entries from the login shell`);
			// pi may be installed in one of them (npm under nvm, ~/.local/bin, Homebrew).
			if (!host.env.loaded) host.loadPiSoon();
		}
	}

	const ready = {
		type: "pier.ready",
		url: gateway.url,
		port: gateway.port,
		token,
		pid: process.pid,
		version: PIER_HOST_VERSION,
		protocolVersion: PROTOCOL_VERSION,
	};
	const runtimeFile = runtimeFilePath(pierDir);
	if (!values["no-runtime-file"]) {
		writePrivateFile(runtimeFile, `${JSON.stringify({ ...ready, startedAt: new Date().toISOString() }, null, 2)}\n`);
	}
	process.stdout.write(`${JSON.stringify(ready)}\n`);
	const pi = host.env.version
		? `pi ${host.env.version}`
		: host.env.loading
			? "pi loads when first needed"
			: (host.env.state().reason ?? "pi not loaded");
	// Since the process started, including loading this executable's own code.
	const startup = Math.round(performance.now());
	log(`listening on ${gateway.url} after ${startup} ms (${pi}; pi agent dir: ${host.env.agentDir})`);

	let stopping = false;
	const stop = async (reason: string) => {
		if (stopping) return;
		stopping = true;
		log(`shutting down (${reason})`);
		// Deliberately not unref'd: this must fire even if a shutdown step hangs.
		setTimeout(() => {
			log("shutdown timed out; forcing exit");
			process.exit(1);
		}, 10_000);
		try {
			await host.shutdown();
			log("sessions disposed");
			await gateway.close();
			log("gateway closed");
		} catch (error) {
			log(`shutdown error: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (!values["no-runtime-file"]) removeRuntimeFileIfOurs(runtimeFile);
			process.exit(0);
		}
	};
	process.on("SIGINT", () => void stop("SIGINT"));
	process.on("SIGTERM", () => void stop("SIGTERM"));
	if (values["watch-stdin"]) {
		process.stdin.on("end", () => void stop("stdin closed"));
		process.stdin.on("close", () => void stop("stdin closed"));
		process.stdin.resume();
	}
}

function removeRuntimeFileIfOurs(path: string): void {
	try {
		const content = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
		if (content.pid === process.pid) rmSync(path, { force: true });
	} catch {
		// Missing or unreadable.
	}
}

main().catch((error: unknown) => {
	log(`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
	process.exit(1);
});
