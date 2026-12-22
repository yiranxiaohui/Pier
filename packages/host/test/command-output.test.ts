import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandOutput } from "../src/codex/command-output.ts";

describe("Codex command output", () => {
	afterEach(() => vi.useRealTimers());

	it("batches a growing build log, clips only the preview and preserves the stream", () => {
		vi.useFakeTimers();
		const update = vi.fn();
		const output = new CommandOutput(update);
		const first = "first\n";
		output.append("a", first);
		expect(update).toHaveBeenCalledWith("a", first);
		const chunk = "x".repeat(4000);
		for (let i = 0; i < 625; i++) output.append("a", chunk);
		output.append("a", "🙂");
		output.append("a", "y".repeat(8191));
		expect(update).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(100);
		expect(update).toHaveBeenCalledTimes(2);
		expect(update).toHaveBeenLastCalledWith("a", `…\n${"y".repeat(8191)}`);
		expect(output.finish("a", null)).toBe(`${first}${chunk.repeat(625)}🙂${"y".repeat(8191)}`);
	});

	it("isolates parallel commands and cancels late previews on completion or teardown", () => {
		vi.useFakeTimers();
		const update = vi.fn();
		const output = new CommandOutput(update);
		for (const id of ["a", "b"]) {
			output.append(id, id);
			output.append(id, "2");
		}
		expect(output.finish("a", "actual")).toBe("actual");
		vi.advanceTimersByTime(100);
		expect(update.mock.calls).toEqual([
			["a", "a"],
			["b", "b"],
			["b", "b2"],
		]);
		output.append("b", "3");
		output.clear();
		expect(vi.getTimerCount()).toBe(0);
		expect(output.finish("b", null)).toBeUndefined();
	});
});
