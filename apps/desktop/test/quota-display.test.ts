import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuotaDisplay, scheduleQuotaRead } from "../src/lib/quota-display.ts";

describe("quota display scheduling", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
		vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("debounces quick switches, skips warm views and waits for visibility when stale", () => {
		const view = new QuotaDisplay();
		const read = vi.fn();
		const close = scheduleQuotaRead(view, undefined, "display", read);
		vi.advanceTimersByTime(250);
		close();
		view.publish({ windows: [{ remainingPercent: 44 }], updatedAt: Date.now() });
		for (let i = 0; i < 20; i++) {
			const stop = scheduleQuotaRead(view, view.get(), "display", read);
			vi.advanceTimersByTime(1000);
			window.dispatchEvent(new Event("focus"));
			stop();
		}
		const stop = scheduleQuotaRead(view, view.get(), "display", read);
		Object.assign(document, { hidden: true });
		vi.advanceTimersByTime(900_000);
		expect(read).not.toHaveBeenCalled();
		Object.assign(document, { hidden: false });
		document.dispatchEvent(new Event("visibilitychange"));
		window.dispatchEvent(new Event("focus"));
		expect(read).toHaveBeenCalledTimes(1);
		expect(read).toHaveBeenCalledWith("display", expect.any(AbortSignal));
		stop();
	});

	it("only probes after a turn if no fresh update arrived, including during the grace period", () => {
		const view = new QuotaDisplay();
		const read = vi.fn();
		const cold = scheduleQuotaRead(view, undefined, "afterTurn", read);
		view.publish({ windows: [{ remainingPercent: 67 }], updatedAt: Date.now() });
		vi.advanceTimersByTime(350);
		expect(read).not.toHaveBeenCalled();
		cold();
		const next = scheduleQuotaRead(view, view.get(), "afterTurn", read);
		vi.advanceTimersByTime(350);
		expect(read).toHaveBeenCalledTimes(1);
		expect(read).toHaveBeenCalledWith("afterTurn", expect.any(AbortSignal));
		next();
	});

	it("checks the first reset exactly once, even before the cache expires", () => {
		const view = new QuotaDisplay();
		const read = vi.fn();
		view.publish({ windows: [{ remainingPercent: 0, resetsAt: Date.now() + 60_000 }], updatedAt: Date.now() });
		const stop = scheduleQuotaRead(view, view.get(), "display", read);
		vi.advanceTimersByTime(59_999);
		expect(read).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		window.dispatchEvent(new Event("focus"));
		expect(read).toHaveBeenCalledTimes(1);
		stop();
	});

	it("keeps the last reading on old Host errors and discards replies after a login change", async () => {
		const view = new QuotaDisplay();
		const at = Date.now();
		const windows = [{ remainingPercent: 10 }];
		const request = vi.fn(async () => ({ windows }));
		await view.read("display", request);
		vi.advanceTimersByTime(900_000);
		request.mockRejectedValueOnce(new Error("offline"));
		await expect(view.read("display", request)).rejects.toThrow("offline");
		expect(view.get()).toEqual({ windows, updatedAt: at, retryAt: at + 960_000 });
		await view.read("afterTurn", request);
		expect(request).toHaveBeenCalledTimes(2);
		const pending = view.read("refresh", request);
		view.publish();
		await pending;
		expect(view.get()).toBeUndefined();
	});
});
