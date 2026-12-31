import { type AssistantMessage, initialChatState, sessionUsage } from "@pier/chat-state";
import { describe, expect, it } from "vitest";
import {
	estimatedOutput,
	formatOutputRate,
	hasStreamingOutput,
	lastOutputRate,
	OutputRateWindow,
	outputRateFallback,
} from "../src/lib/output-rate.ts";

const reply: AssistantMessage = {
	role: "assistant",
	timestamp: 123,
	content: [],
	usage: { input: 900, output: 11, cacheRead: 600, cacheWrite: 0, totalTokens: 1511 },
	durationMs: 440,
};

function codexChat() {
	return initialChatState("s", {
		id: "s",
		workspaceId: "w",
		cwd: "/repo",
		createdAt: "",
		modifiedAt: "",
		messageCount: 0,
		firstMessage: "",
		active: true,
		state: "streaming",
		runtime: "codex",
	});
}

describe("desktop output rate", () => {
	it("shows the Codex turn average between tools and before the next stream produces a sample", () => {
		const chat = codexChat();
		chat.messages = [reply, { role: "user", content: "next", timestamp: 200 }];
		expect(outputRateFallback(chat)?.label).toBe("— token/s");
		chat.messages.push(
			{ ...reply, timestamp: 201, stopReason: "toolUse", usage: undefined, durationMs: undefined },
			{ role: "toolResult", timestamp: 202 },
		);
		chat.contextInfo = {
			autoCompaction: "runtime",
			contextTokens: 70654,
			totalUsage: { input: 330470, output: 893, cacheRead: 322429, cacheWrite: 0 },
			turnOutput: { tokens: 375, durationMs: 14432 },
		};
		expect(sessionUsage(chat)).toMatchObject({ input: 330470, output: 893, lastContext: 70654 });
		expect(outputRateFallback(chat)).toMatchObject({
			label: "本轮均速 ≈26.0 token/s",
			title: expect.stringContaining("工具执行时间"),
		});
		chat.streaming = { role: "assistant", timestamp: 203, content: [{ type: "thinking", thinking: "" }] };
		expect(outputRateFallback(chat)?.label).toBe("本轮均速 ≈26.0 token/s");
		delete chat.streaming;
		chat.runState = "idle";
		chat.messages.push(reply);
		expect(outputRateFallback(chat)?.label).toBe("25.0 token/s");
		chat.messages.push({ ...reply, stopReason: "error" });
		chat.errorMessage = "failed";
		expect(outputRateFallback(chat)).toBeUndefined();
	});

	it("pairs only Codex text tokens with text timing, even when the request spent most of its time reasoning", () => {
		const chat = codexChat();
		chat.runState = "idle";
		chat.contextInfo = { autoCompaction: "runtime", turnOutput: { tokens: 400, durationMs: 20_000 } };
		const message: AssistantMessage = {
			...reply,
			durationMs: undefined,
			usage: { input: 1000, output: 400, cacheRead: 0, cacheWrite: 0, totalTokens: 1400 },
			textOutput: { tokens: 40, durationMs: 2000 },
		};
		chat.messages = [message];
		expect(outputRateFallback(chat)).toMatchObject({
			label: "≈20.0 token/s",
			title: expect.stringContaining("输出 40 tokens，用时 2.00 秒"),
		});
		expect(sessionUsage(chat).output).toBe(400);

		// A buffered burst or an older host with no reasoning breakdown cannot time the text alone.
		for (const durationMs of [99, 100, 499]) {
			chat.messages = [{ ...message, textOutput: { tokens: 40, durationMs } }];
			expect(outputRateFallback(chat)?.label).toBe("本轮均速 ≈20.0 token/s");
		}
		chat.messages = [{ ...message, streamDurationMs: 2000, textOutput: undefined }];
		expect(outputRateFallback(chat)?.label).toBe("本轮均速 ≈20.0 token/s");
		delete chat.contextInfo.turnOutput;
		expect(outputRateFallback(chat)).toBeUndefined();
	});

	it("starts at real output, excludes an initial snapshot and ages out old bursts after three seconds", () => {
		const content: AssistantMessage["content"] = [
			{ type: "thinking", thinking: "" },
			{ type: "toolCall", id: "t", name: "write", partialJson: "", arguments: {} },
		];
		expect(hasStreamingOutput({ ...reply, content })).toBe(false);
		content.push({ type: "text", text: "abcd".repeat(100) });
		expect(hasStreamingOutput({ ...reply, content })).toBe(true);
		const rate = new OutputRateWindow();
		expect(rate.sample(0, 0)).toBeUndefined();
		expect(rate.sample(estimatedOutput({ ...reply, content }), 18_000)).toBeUndefined();
		expect(rate.sample(200, 18_500)).toBe("≈200 token/s");
		for (let i = 1; i < 6; i++) rate.sample(200 + i * 10, 18_500 + i * 500);
		expect(rate.sample(260, 21_500)).toBe("≈20.0 token/s");
	});

	it("drops idle, replaced and rolled-back samples before reporting new growth", () => {
		const rate = new OutputRateWindow();
		rate.sample(5, 0);
		expect(rate.sample(15, 500)).toBe("≈20.0 token/s");
		expect(rate.sample(15, 3500)).toBeUndefined();
		expect(rate.sample(15, 10_000)).toBeUndefined();
		expect(rate.sample(25, 10_500)).toBeUndefined();
		expect(rate.sample(35, 11_000)).toBe("≈20.0 token/s");
		expect(rate.sample(1, 11_500)).toBeUndefined();
		expect(rate.sample(6, 12_000)).toBe("≈10.0 token/s");
	});

	it("uses only the latest request, even with tool results and earlier usage in the transcript", () => {
		const chat = initialChatState("s");
		chat.messages = [{ ...reply, durationMs: 5000 }, reply, { role: "toolResult", timestamp: 99_999 }];
		expect(sessionUsage(chat).output).toBe(22);
		expect(lastOutputRate(chat)).toMatchObject({ label: "25.0 token/s", title: expect.stringContaining("440 毫秒") });
		chat.messages.push({ role: "user", content: "next", timestamp: 100_000 });
		expect(lastOutputRate(chat)).toBeUndefined();
	});

	it("marks host-measured streams as estimates and prefers native duration", () => {
		const chat = initialChatState("s");
		const timed = { ...reply, streamDurationMs: 250 };
		chat.messages = [timed];
		expect(lastOutputRate(chat)?.label).toBe("25.0 token/s");
		chat.messages = [{ ...timed, durationMs: undefined }];
		expect(lastOutputRate(chat)?.label).toBe("≈44.0 token/s");
	});

	it("does not carry a stale speed across missing timing, failures or a buffered reply", () => {
		const chat = initialChatState("s");
		for (const patch of [
			{ durationMs: undefined },
			{ durationMs: undefined, streamDurationMs: 1 },
			{ durationMs: 0 },
			{ durationMs: Number.NaN },
			{ usage: undefined },
			{ stopReason: "aborted" },
			{ stopReason: "error" },
		]) {
			chat.messages = [reply, { ...reply, ...patch }];
			expect(lastOutputRate(chat)).toBeUndefined();
		}
		expect(formatOutputRate(0, 1000)).toBeUndefined();
		expect(formatOutputRate(Infinity, 1000)).toBeUndefined();
		expect(formatOutputRate(1, 60_000)).toBe("<0.1 token/s");
	});

	it("estimates streamed text, reasoning and tool arguments without counting a snapshot twice", () => {
		const content: AssistantMessage["content"] = [{ type: "thinking", thinking: "思考中。" }];
		const before = estimatedOutput({ ...reply, content });
		content.push(
			{ type: "text", text: "abcdefgh" },
			{ type: "toolCall", id: "t", name: "write", partialJson: '{"x":123', arguments: { x: 123 } },
		);
		const after = estimatedOutput({ ...reply, content });
		expect(before).toBe(3);
		expect(formatOutputRate(after - before, 500, true)).toBe("≈8.0 token/s");
	});
});
