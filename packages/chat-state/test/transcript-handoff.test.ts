import { formatHandoffPrompt } from "@pier/protocol";
import { describe, expect, it } from "vitest";
import { buildTranscript, initialChatState } from "../src/index.ts";

describe("handoff records in the transcript (1.81)", () => {
	it("shows what the user wrote and keeps the record apart", () => {
		const text = formatHandoffPrompt(
			{ runtime: "claude-code", sessionId: "s1", title: "Login", body: "## 会话记录\n\nrecord" },
			"continue",
		);
		const state = {
			...initialChatState("s2"),
			messages: [
				{ role: "user", content: [{ type: "text", text }], timestamp: 1 },
				{ role: "user", content: "plain", timestamp: 2 },
			],
		};
		const items = buildTranscript(state);
		expect(items[0]).toMatchObject({
			kind: "user",
			text: "continue",
			handoff: { runtime: "claude-code", sessionId: "s1", title: "Login", body: "## 会话记录\n\nrecord" },
		});
		expect(items[1]).toMatchObject({ kind: "user", text: "plain" });
		expect(items[1]).not.toHaveProperty("handoff");
	});
});
