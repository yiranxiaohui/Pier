import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import * as piAi from "@earendil-works/pi-ai";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import * as piAgent from "@earendil-works/pi-coding-agent";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { PierClient, type PierClientOptions } from "@pier/client";
import type { EventFrame } from "@pier/protocol";
import { startLocalGateway } from "../src/gateway/local-gateway.ts";
import { PierHost, type PierHostOptions } from "../src/host.ts";
import { PiEnvironment, type PiEnvironmentOptions } from "../src/pi/environment.ts";
import { PiLoader, type PiSdk } from "../src/pi/sdk.ts";

export { fauxAssistantMessage, fauxText, fauxToolCall };
export type FauxStep = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0][number];

export const TOKEN = "test-token-0123456789abcdef";

/** pi's package directory in the development dependencies. */
export const DEV_PI_PACKAGE_DIR = dirname(
	dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
);

/**
 * The pi SDK of the development dependency, made of the same module instances the tests import
 * (the Host loads the user's pi installation instead).
 */
export function testPiSdk(): PiSdk {
	return {
		version: piAgent.VERSION,
		packageDir: DEV_PI_PACKAGE_DIR,
		agent: piAgent,
		ai: piAi,
		builtinProviders: getBuiltinProviders,
	};
}

/** A loader that never looks for pi on this machine. */
export function testPiLoader(): PiLoader {
	return new PiLoader({ sdk: testPiSdk() });
}

export interface TestHost {
	root: string;
	workspaceDir: string;
	host: PierHost;
	url: string;
	faux: ReturnType<typeof fauxProvider>;
	connect(options?: Partial<PierClientOptions>): Promise<PierClient>;
	close(): Promise<void>;
}

export async function startTestHost(
	options: Partial<Omit<PierHostOptions, "env" | "localToken">> & {
		tokensPerSecond?: number;
		extraResources?: PiEnvironmentOptions["extraResources"];
		/**
		 * Use pi's file-backed settings in `<root>/agent` and discover resources (extensions,
		 * packages) instead of in-memory settings with discovery disabled.
		 */
		fileSettings?: boolean;
		/** Where pi comes from; defaults to the development dependency, always loaded. */
		piLoader?: PiLoader;
	} = {},
): Promise<TestHost> {
	// macOS's temporary directory may be reached through the system /var symlink.
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pier-it-")));
	const workspaceDir = join(root, "workspace");
	mkdirSync(workspaceDir, { recursive: true });

	const faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: "faux-1", name: "Faux One", reasoning: true, contextWindow: 128_000 },
			{ id: "faux-2", name: "Faux Two" },
		],
		...(options.tokensPerSecond ? { tokensPerSecond: options.tokensPerSecond, tokenSize: { min: 1, max: 1 } } : {}),
	});
	const agentDir = join(root, "agent");
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: join(agentDir, "models.json"),
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	if (options.fileSettings) {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }));
	}
	const envOptions: PiEnvironmentOptions = {
		loader: options.piLoader ?? testPiLoader(),
		agentDir,
		modelRuntime,
		...(options.fileSettings
			? {}
			: {
					settingsManager: () => SettingsManager.inMemory({ defaultProvider: "faux", defaultModel: "faux-1" }),
					isolated: true,
				}),
		sessionDir: join(root, "sessions"),
		...(options.extraResources ? { extraResources: options.extraResources } : {}),
	};
	// `deferPiLoad`: the Host loads pi itself, later (as the sidecar does).
	const env = options.deferPiLoad ? PiEnvironment.unloaded(envOptions) : await PiEnvironment.create(envOptions);
	const {
		tokensPerSecond: _ignored,
		extraResources: _extra,
		fileSettings: _file,
		piLoader: _piLoader,
		...hostOptions
	} = options;
	const host = await PierHost.create({
		pierDir: join(root, "pier"),
		env,
		localToken: TOKEN,
		// A title request would take one of the responses a test sets up for its agent turns.
		sessionTitles: false,
		...hostOptions,
		// Only pi unless a test sets up other runtimes (the CLIs may be installed on this machine).
		agents: { claudeCode: false, codex: false, opencode: false, hermes: false, ...hostOptions.agents },
		agentInstaller: {
			homeDirectory: join(root, "home"),
			configurePath: async () => {}, // Never change the test runner's shell profiles or Windows registry.
			...hostOptions.agentInstaller,
		},
		// Never run pi's installer or `pi update` on the test machine.
		piInstaller: {
			fetch: async () => {
				throw new Error("network disabled in tests");
			},
			run: async () => {
				throw new Error("commands disabled in tests");
			},
			...hostOptions.piInstaller,
		},
	});
	const gateway = await startLocalGateway(host);
	const clients: PierClient[] = [];

	return {
		root,
		workspaceDir,
		host,
		url: gateway.url,
		faux,
		async connect(extra = {}) {
			const client = new PierClient({
				url: gateway.url,
				token: TOKEN,
				client: { name: "test", version: "0.0.0" },
				reconnect: { initialDelayMs: 20, maxDelayMs: 60 },
				...extra,
			});
			await client.connect();
			clients.push(client);
			return client;
		},
		async close() {
			for (const client of clients) client.close();
			await host.shutdown();
			await gateway.close();
			// Windows may still hold a handle briefly after child processes exit.
			rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		},
	};
}

/** Collects frames and lets tests await specific events. */
export class Recorder {
	readonly frames: EventFrame[] = [];
	private waiters: Array<{ from: number; predicate: (f: EventFrame) => boolean; resolve: (f: EventFrame) => void }> =
		[];

	readonly handler = (frame: EventFrame): void => {
		this.frames.push(frame);
		const index = this.frames.length - 1;
		this.waiters = this.waiters.filter((w) => {
			if (index >= w.from && w.predicate(frame)) {
				w.resolve(frame);
				return false;
			}
			return true;
		});
	};

	mark(): number {
		return this.frames.length;
	}

	types(from = 0): string[] {
		return this.frames.slice(from).map((f) => f.event.type);
	}

	waitFor(predicate: (f: EventFrame) => boolean, from = 0, timeoutMs = 5000): Promise<EventFrame> {
		const existing = this.frames.slice(from).find(predicate);
		if (existing) return Promise.resolve(existing);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error(`Timed out waiting for event; saw: ${this.types(from).join(", ")}`));
			}, timeoutMs);
			this.waiters.push({
				from,
				predicate,
				resolve: (frame) => {
					clearTimeout(timer);
					resolve(frame);
				},
			});
		});
	}

	waitForType(type: string, from = 0, timeoutMs = 5000): Promise<EventFrame> {
		return this.waitFor((f) => f.event.type === type, from, timeoutMs);
	}

	text(from = 0): string {
		return this.frames
			.slice(from)
			.filter((f) => f.event.type === "message_update")
			.map((f) => f.event.assistantMessageEvent as { type: string; delta?: string })
			.filter((e) => e.type === "text_delta")
			.map((e) => e.delta ?? "")
			.join("");
	}
}

/** Text of the last tool result the model saw, for asserting blocked/allowed tool calls. */
export function lastToolResultText(context: { messages: unknown[] }): string {
	const messages = context.messages as Array<{ role: string; content?: Array<{ type: string; text?: string }> }>;
	const result = [...messages].reverse().find((m) => m.role === "toolResult");
	return result?.content?.map((c) => c.text ?? "").join("") ?? "";
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

export type { AssistantMessage };

function chunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
}

/** A real PNG of noise (so it does not compress), as base64. */
export function noisePng(width: number, height: number, seed = 1): string {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
	const rows = Buffer.alloc((width * 3 + 1) * height);
	let x = seed;
	for (let i = 0; i < rows.length; i++) {
		x = (x * 1103515245 + 12345) & 0x7fffffff;
		rows[i] = i % (width * 3 + 1) === 0 ? 0 : x >> 16;
	}
	const png = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", Buffer.alloc(0)),
	]);
	return png.toString("base64");
}
