/**
 * An idle timeout for the responses of pi's model requests.
 *
 * pi's CLI gives every HTTP response an idle timeout (`httpIdleTimeoutMs`, 5 minutes by default)
 * through the undici dispatcher it installs at start-up (`configureHttpDispatcher`). Pier loads
 * pi's SDK instead of running its CLI, so nothing installs that dispatcher, and the sidecar runs on
 * Bun, whose fetch is not undici's anyway. The provider SDKs' own `timeout` ends once the response
 * headers arrive. A response that stops sending without closing, e.g. through a proxy tunnel left
 * behind when the router's PPPoE link reconnects with a new address, then kept a turn "running"
 * until it was stopped by hand.
 *
 * pi's model calls run inside `withStreamIdleTimeout` (see `applyStreamIdleTimeout`), and the
 * Host's fetch gives the responses of requests made there the same idle timeout: when no data
 * arrives for that long, reading the body fails with an error pi treats as retryable ("timeout"),
 * so pi's auto-retry repeats the request as for any other dropped connection. Other requests of
 * the Host (MCP servers, downloads…) keep their own behavior.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** pi's default `httpIdleTimeoutMs` (`DEFAULT_HTTP_IDLE_TIMEOUT_MS`). */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** The longest delay timers support; pi passes it as the request timeout when `httpIdleTimeoutMs` is 0. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Statuses whose responses cannot have a body (the `Response` constructor rejects one). */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

const FETCH_INSTALLED = Symbol.for("pier.streamIdleTimeout.fetch");
const RUNTIME_PATCHED = Symbol.for("pier.streamIdleTimeout.runtime");

/** The idle timeout for responses of requests made in the current model call. */
const scope = new AsyncLocalStorage<number | undefined>();

let log: ((message: string) => void) | undefined;

/** Where to report responses that timed out (the Host's diagnostic log); returns a function that stops it. */
export function setStreamIdleTimeoutLog(next: (message: string) => void): () => void {
	log = next;
	return () => {
		if (log === next) log = undefined;
	};
}

/** Reading a response body failed because no data arrived for `idleMs`. */
export class StreamIdleTimeoutError extends Error {
	readonly idleMs: number;
	constructor(idleMs: number) {
		const seconds = idleMs >= 10_000 ? Math.round(idleMs / 1000) : Math.round(idleMs / 100) / 10;
		// "timed out" makes pi treat it as retryable (`isRetryableAssistantError`).
		super(`模型响应 ${seconds} 秒没有收到新数据，连接可能已中断（response timed out after ${seconds}s of inactivity）`);
		this.name = "StreamIdleTimeoutError";
		this.idleMs = idleMs;
	}
}

/**
 * The idle timeout for a model call with `options`: its request timeout, which pi sets to
 * `httpIdleTimeoutMs` (unless `retry.provider.timeoutMs` overrides it), or pi's default. Undefined
 * when it is disabled (0, or the maximum pi passes for 0).
 */
export function streamIdleTimeoutFor(options: { timeoutMs?: number } | undefined): number | undefined {
	const timeoutMs = options?.timeoutMs;
	if (timeoutMs === undefined) return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
	if (timeoutMs >= MAX_TIMEOUT_MS) return undefined;
	return Math.max(1, Math.floor(timeoutMs));
}

/**
 * Run `fn` so that the responses of the requests it makes through the Host's fetch time out after
 * `idleMs` without data (none when undefined). Requires `installStreamIdleFetch`.
 */
export function withStreamIdleTimeout<T>(idleMs: number | undefined, fn: () => T): T {
	return scope.run(idleMs, fn);
}

/**
 * `body` as a stream that fails with `StreamIdleTimeoutError` when the original sends nothing for
 * `idleMs` while it is being read, cancelling the original (which closes its connection).
 */
export function idleTimeoutStream(
	body: ReadableStream<Uint8Array>,
	idleMs: number,
	onTimeout?: (error: StreamIdleTimeoutError) => void,
): ReadableStream<Uint8Array> {
	// Taken on the first read, so that the original stays untouched until then.
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				reader ??= body.getReader();
				let timer: ReturnType<typeof setTimeout> | undefined;
				const timedOut = new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => reject(new StreamIdleTimeoutError(idleMs)), idleMs);
				});
				try {
					const result = await Promise.race([reader.read(), timedOut]);
					if (result.done) controller.close();
					else controller.enqueue(result.value);
				} catch (error) {
					if (error instanceof StreamIdleTimeoutError) {
						onTimeout?.(error);
						reader.cancel(error).catch(() => undefined);
					}
					controller.error(error);
				} finally {
					clearTimeout(timer);
				}
			},
			cancel(reason) {
				return reader ? reader.cancel(reason) : body.cancel(reason);
			},
		},
		// Pull only for a waiting read: the time a slow reader takes is not the sender's.
		{ highWaterMark: 0 },
	);
}

/** `response` with a body that times out after `idleMs` without data (see `idleTimeoutStream`). */
export function withIdleTimeoutBody(
	response: Response,
	idleMs: number,
	onTimeout?: (error: StreamIdleTimeoutError) => void,
): Response {
	const body = response.body;
	if (!body || body.locked || response.bodyUsed) return response;
	if (response.status < 200 || response.status > 599 || NULL_BODY_STATUSES.has(response.status)) return response;
	const guarded = new Response(idleTimeoutStream(body, idleMs, onTimeout), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
	// A constructed response has no URL and is never redirected; keep the original's.
	Object.defineProperties(guarded, {
		url: { value: response.url, enumerable: true },
		redirected: { value: response.redirected, enumerable: true },
		type: { value: response.type, enumerable: true },
	});
	return guarded;
}

function requestOrigin(input: unknown): string {
	try {
		const url =
			typeof input === "string" || input instanceof URL
				? new URL(input)
				: input && typeof input === "object" && "url" in input
					? new URL(String((input as { url: unknown }).url))
					: undefined;
		return url ? url.origin : "?";
	} catch {
		return "?";
	}
}

/**
 * Wrap `target.fetch` (once) so that requests made inside `withStreamIdleTimeout` get responses
 * that time out without data. Requests made elsewhere are passed through untouched.
 */
export function installStreamIdleFetch(target: { fetch: typeof fetch } = globalThis): void {
	const original = target.fetch;
	if (typeof original !== "function" || (original as unknown as Record<symbol, unknown>)[FETCH_INSTALLED]) return;
	// A proxy keeps the runtime's extras of fetch (e.g. Bun's `fetch.preconnect`).
	target.fetch = new Proxy(original, {
		apply(fn, thisArg, args: Parameters<typeof fetch>) {
			const idleMs = scope.getStore();
			const pending = Reflect.apply(fn, thisArg, args) as Promise<Response>;
			if (idleMs === undefined) return pending;
			return pending.then((response) =>
				withIdleTimeoutBody(response, idleMs, () => {
					log?.(
						`model response from ${requestOrigin(args[0])} sent no data for ${idleMs} ms; failing it so pi retries`,
					);
				}),
			);
		},
		get(fn, property, receiver) {
			if (property === FETCH_INSTALLED) return true;
			return Reflect.get(fn, property, receiver);
		},
	});
}

type StreamMethod = (model: unknown, context: unknown, options?: { timeoutMs?: number }) => unknown;

/**
 * Make the model calls of pi's model runtime (`stream` and `streamSimple`, which `complete` and
 * `completeSimple` use) run with the idle timeout of their options, and install the fetch that
 * applies it. pi's sessions, compaction, cache warming and Pier's own model calls all go through
 * this runtime. Idempotent; a runtime without these methods (tests) is left alone.
 */
export function applyStreamIdleTimeout(runtime: object): void {
	installStreamIdleFetch();
	const target = runtime as Record<string | symbol, unknown>;
	if (target[RUNTIME_PATCHED]) return;
	for (const name of ["stream", "streamSimple"] as const) {
		const method = target[name];
		if (typeof method !== "function") continue;
		const call = method as StreamMethod;
		// Calls the runtime makes to itself (a virtual model routed to a real one) come back here.
		target[name] = function (this: unknown, model: unknown, context: unknown, options?: { timeoutMs?: number }) {
			return withStreamIdleTimeout(streamIdleTimeoutFor(options), () => call.call(this, model, context, options));
		};
	}
	Object.defineProperty(target, RUNTIME_PATCHED, { value: true });
}
