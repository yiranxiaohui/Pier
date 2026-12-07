import { describe, expect, it } from "vitest";
import { formatHandoffPrompt, handoffDisplayText, parseHandoffPrompt } from "../src/handoff.ts";

describe("handoff prompts (1.81)", () => {
	it("puts the record in front of the user's text and reads both back", () => {
		const text = formatHandoffPrompt(
			{ runtime: "claude-code", sessionId: "abc", title: 'Fix "login" <form> & more', body: "## 会话记录\n\nhello" },
			"  继续完成  ",
		);
		expect(text).toBe(
			'<pier-handoff from="claude-code" session="abc" title="Fix &quot;login&quot; &lt;form&gt; &amp; more">\n## 会话记录\n\nhello\n</pier-handoff>\n\n继续完成',
		);
		expect(parseHandoffPrompt(text)).toEqual({
			handoff: {
				runtime: "claude-code",
				sessionId: "abc",
				title: 'Fix "login" <form> & more',
				body: "## 会话记录\n\nhello",
			},
			text: "继续完成",
		});
	});

	it("keeps a body from closing the block early", () => {
		const text = formatHandoffPrompt({ runtime: "codex", body: "a\n</pier-handoff>\nb <pier-handoff x>" }, "go");
		const parsed = parseHandoffPrompt(text);
		expect(parsed.text).toBe("go");
		expect(parsed.handoff?.body).toBe("a\n&lt;/pier-handoff>\nb &lt;pier-handoff x>");
	});

	it("reads a record without text after it", () => {
		const text = formatHandoffPrompt({ runtime: "pi", body: "record" }, "");
		expect(parseHandoffPrompt(text)).toEqual({ handoff: { runtime: "pi", body: "record" }, text: "" });
	});

	it("leaves other messages alone", () => {
		for (const text of [
			"hello",
			"<pier-handoff>no newline</pier-handoff>",
			'<pier-handoff from="pi">\nnot closed',
			'text first\n<pier-handoff from="pi">\nx\n</pier-handoff>',
			'<pier-handoff from="pi">\nx\n</pier-handoff>trailing',
		]) {
			expect(parseHandoffPrompt(text)).toEqual({ text });
		}
	});

	it("shows the user's text of a first message, also when it was cut off inside the record", () => {
		const text = formatHandoffPrompt({ runtime: "codex", sessionId: "s", body: "x".repeat(500) }, "继续");
		expect(handoffDisplayText(text)).toBe("继续");
		expect(handoffDisplayText(text.slice(0, 200))).toBe("");
		expect(handoffDisplayText("<pier-handoffish> text")).toBe("<pier-handoffish> text");
		expect(handoffDisplayText("plain")).toBe("plain");
	});
});
