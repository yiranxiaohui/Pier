import { afterEach, expect, it, vi } from "vitest";
import { LiveTranscript, usageFrom } from "../src/runtimes/live-transcript.ts";

afterEach(() => vi.restoreAllMocks());

it("times only successful stream deltas on the host, excluding a discarded attempt and tool time", () => {
	let now = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	const t = new LiveTranscript(
		() => {},
		() => ({ provider: "test" }),
	);
	const usage = usageFrom({ output: 15 });
	t.startRun();
	const first = t.textStart();
	t.textDelta(first, "discarded");
	now = 1000;
	t.discard([first]);
	const next = t.textStart();
	t.textDelta(next, "Hello");
	now += 500;
	t.textDelta(next, "!");
	now += 300;
	t.textEnd(next);
	t.endAssistant({ usage });
	expect(t.messages.at(-1)).toMatchObject({ streamDurationMs: 500, usage });

	now += 10_000;
	t.text("all at once");
	t.endAssistant({ usage });
	expect(t.messages.at(-1)).not.toHaveProperty("streamDurationMs");
});
