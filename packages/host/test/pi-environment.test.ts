import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PiEnvironment } from "../src/pi/environment.ts";
import { PiLoader, type PiLocation } from "../src/pi/sdk.ts";
import { DEV_PI_PACKAGE_DIR, testPiSdk } from "./helpers.ts";

const installed: PiLocation = {
	state: "found",
	installation: { packageDir: DEV_PI_PACKAGE_DIR, version: testPiSdk().version },
};

function setup(location: PiLocation = installed, load = vi.fn(async () => testPiSdk())) {
	const env = PiEnvironment.unloaded({
		loader: new PiLoader({ locate: () => location, load }),
		agentDir: "/nonexistent/pi-agent",
		modelRuntime: {} as ModelRuntime,
	});
	const ended = vi.fn();
	env.onDeferredLoadEnded(ended);
	return { env, load, ended };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("loading pi after the Host listens", () => {
	it("loads pi unasked after the delay", async () => {
		vi.useFakeTimers();
		const { env, load, ended } = setup();
		env.deferLoad(5000);
		expect(env.loading).toBe(true);
		expect(env.loaded).toBe(false);
		await vi.advanceTimersByTimeAsync(4999);
		expect(load).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(load).toHaveBeenCalledOnce();
		await env.ready();
		expect(env.loaded).toBe(true);
		expect(env.loading).toBe(false);
		expect(ended).toHaveBeenCalledExactlyOnceWith(true);
	});

	it("loads pi when something needs it, after the requests that came with it", async () => {
		vi.useFakeTimers();
		const { env, load, ended } = setup();
		env.deferLoad(5000);
		const ready = env.ready();
		await vi.advanceTimersByTimeAsync(49);
		expect(load).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect((await ready).version).toBe(testPiSdk().version);
		expect(load).toHaveBeenCalledOnce();
		expect(ended).toHaveBeenCalledExactlyOnceWith(true);
		// The unasked load does not run again, and later calls do not wait.
		await vi.advanceTimersByTimeAsync(10_000);
		await env.ready();
		expect(load).toHaveBeenCalledOnce();
	});

	it("reports a pi that fails to load once, then loads on demand as before", async () => {
		vi.useFakeTimers();
		let broken = true;
		const load = vi.fn(async () => {
			if (broken) throw new Error("broken");
			return testPiSdk();
		});
		const { env, ended } = setup(installed, load);
		env.deferLoad(1000);
		await vi.advanceTimersByTimeAsync(1000);
		await expect(env.ready()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("broken") });
		expect(env.loading).toBe(false);
		expect(ended).toHaveBeenCalledExactlyOnceWith(false);
		broken = false;
		// A failed installation is not retried until it changes (see PiLoader).
		await expect(env.ready()).rejects.toMatchObject({ message: expect.stringContaining("broken") });
		expect(ended).toHaveBeenCalledOnce();
	});

	it("waits for nothing without an installed pi", async () => {
		vi.useFakeTimers();
		const { env, load, ended } = setup({ state: "missing" });
		env.deferLoad(1000);
		expect(env.loading).toBe(false);
		await vi.advanceTimersByTimeAsync(5000);
		expect(load).not.toHaveBeenCalled();
		expect(ended).not.toHaveBeenCalled();
	});

	it("drops a load that has not started when the Host shuts down", async () => {
		vi.useFakeTimers();
		const { env, load } = setup();
		env.deferLoad(1000);
		env.cancelDeferredLoad();
		expect(env.loading).toBe(false);
		await vi.advanceTimersByTimeAsync(5000);
		expect(load).not.toHaveBeenCalled();

		// Also while it lets other requests go first.
		env.deferLoad(1000);
		const failed = expect(env.ready()).rejects.toMatchObject({ code: "CONFLICT" });
		env.cancelDeferredLoad();
		await vi.advanceTimersByTimeAsync(200);
		await failed;
		expect(load).not.toHaveBeenCalled();
		expect(env.loading).toBe(false);
	});
});
