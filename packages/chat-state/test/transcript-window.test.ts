import { messageFingerprint, type SessionSnapshot, type SessionSummary, transcriptUsage } from "@pier/protocol";
import { describe, expect, it } from "vitest";
import {
	type AnyMessage,
	applySnapshot,
	buildTranscript,
	type ChatState,
	hasConversation,
	initialChatState,
	knownTranscript,
	prependMessages,
	sessionUsage,
} from "../src/index.ts";

const summary: SessionSummary = {
	id: "s1",
	workspaceId: "w1",
	cwd: "/tmp/w",
	createdAt: "2026-01-01T00:00:00.000Z",
	modifiedAt: "2026-01-01T00:00:00.000Z",
	messageCount: 0,
	firstMessage: "",
	active: true,
	state: "idle",
};

function snapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
	return {
		session: summary,
		seq: 1,
		epoch: "e1",
		messages: [],
		pendingToolCalls: [],
		pendingUi: [],
		queue: { steering: [], followUp: [] },
		thinkingLevel: "off",
		statuses: {},
		widgets: {},
		...overrides,
	};
}

function user(text: string): AnyMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function reply(text: string, tokens: number, timestamp = 2): AnyMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		usage: { input: tokens, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: tokens + 1, cost: { total: 0.5 } },
		timestamp,
	} as AnyMessage;
}

/** Ten messages: five questions and their answers. */
const transcript: AnyMessage[] = Array.from({ length: 10 }, (_, i) =>
	i % 2 ? reply(`answer ${i}`, 10 * i) : user(`question ${i}`),
);

describe("transcript windows (1.85)", () => {
	it("holds the tail of a long transcript and the usage of the rest", () => {
		const chat = applySnapshot(
			initialChatState("s1"),
			snapshot({
				messages: transcript.slice(6),
				omittedMessages: 6,
				omittedUsage: transcriptUsage(transcript.slice(0, 6)),
			}),
		);
		expect(chat.messages).toEqual(transcript.slice(6));
		expect(chat.omittedMessages).toBe(6);
		expect(hasConversation(chat)).toBe(true);
		expect(knownTranscript(chat)).toEqual({ count: 10, fingerprint: messageFingerprint(transcript[9]) });
		const whole = applySnapshot(initialChatState("s1"), snapshot({ messages: transcript }));
		expect(sessionUsage(chat)).toEqual(sessionUsage(whole));
		expect(buildTranscript(chat).map((item) => item.key)).toEqual(["m6", "m7", "m8", "m9"]);
	});

	it("keeps its window when the host sends only what is new, and resyncs when that does not fit", () => {
		const window = applySnapshot(
			initialChatState("s1"),
			snapshot({
				messages: transcript.slice(4, 8),
				omittedMessages: 4,
				omittedUsage: transcriptUsage(transcript.slice(0, 4)),
			}),
		);
		const next = applySnapshot(window, snapshot({ messages: transcript.slice(8), messagesFrom: 8 }));
		expect(next.messages).toEqual(transcript.slice(4));
		expect(next.omittedMessages).toBe(4);
		expect(next.omittedUsage).toEqual(window.omittedUsage);
		expect(applySnapshot(window, snapshot({ messages: [], messagesFrom: 9 })).needsResync).toBe(true);
		expect(applySnapshot(window, snapshot({ messages: [], messagesFrom: 2 })).needsResync).toBe(true);
		// A full snapshot replaces the window.
		const full = applySnapshot(window, snapshot({ messages: transcript }));
		expect(full.omittedMessages).toBeUndefined();
		expect(full.omittedUsage).toBeUndefined();
		expect(full.messages).toEqual(transcript);
	});

	it("puts earlier pages in front, unless the state moved on since the request", () => {
		const chat: ChatState = applySnapshot(
			initialChatState("s1"),
			snapshot({
				messages: transcript.slice(6),
				omittedMessages: 6,
				omittedUsage: transcriptUsage(transcript.slice(0, 6)),
			}),
		);
		const first = chat.messages[0];
		const page = { messages: transcript.slice(2, 6), start: 2, omittedUsage: transcriptUsage(transcript.slice(0, 2)) };
		const more = prependMessages(chat, page, 6, first);
		expect(more.messages).toEqual(transcript.slice(2));
		expect(more.omittedMessages).toBe(2);
		expect(more.omittedUsage).toEqual(page.omittedUsage);
		const all = prependMessages(more, { messages: transcript.slice(0, 2), start: 0 }, 2, more.messages[0]);
		expect(all.messages).toEqual(transcript);
		expect(all.omittedMessages).toBeUndefined();
		expect(all.omittedUsage).toBeUndefined();

		// Answers for an older state, or that do not add up, change nothing.
		expect(prependMessages(more, page, 6, first)).toBe(more);
		expect(prependMessages(chat, page, 6, user("other"))).toBe(chat);
		expect(prependMessages(chat, { ...page, messages: transcript.slice(3, 6) }, 6, first)).toBe(chat);
	});

	it("sums usage up from where an earlier stretch left off", () => {
		const compacted: AnyMessage[] = [
			reply("old", 100, 5),
			{ role: "compactionSummary", summary: "s", tokensBefore: 1, timestamp: 10 } as AnyMessage,
			reply("kept from before", 50, 6),
			user("next"),
			reply("new", 20, 20),
		];
		for (let cut = 0; cut <= compacted.length; cut++) {
			expect(transcriptUsage(compacted.slice(cut), transcriptUsage(compacted.slice(0, cut)))).toEqual(
				transcriptUsage(compacted),
			);
		}
		expect(transcriptUsage(compacted)).toMatchObject({ lastContext: 21, compactedAt: 10 });
		expect(transcriptUsage(compacted.slice(0, 3))).toMatchObject({ lastContext: 0 });
	});
});
