import { type AssistantMessage, initialChatState, sessionUsage } from "@pier/chat-state";
import { describe, expect, it } from "vitest";
import { estimatedOutput, formatOutputRate, lastOutputRate, outputRateFallback } from "../src/lib/output-rate.ts";

const reply: AssistantMessage = {
	role: "assistant",
	timestamp: 123,
	content: [],
	usage: { input: 900, output: 11, cacheRead: 600, cacheWrite: 0, totalTokens: 1511 },
	durationMs: 440,
};

describe("desktop output rate", () => {
	it("shows the Codex turn average between tools and before the next stream produces a sample", () => {
		const chat = initialChatState("s", {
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
