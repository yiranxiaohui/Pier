import { type AssistantMessage, type ChatState, estimateTokens } from "@pier/chat-state";

const WINDOW_MS = 3000;
export const OUTPUT_SAMPLE_MS = 500;

/** Empty reasoning blocks precede the first delta. A tool's empty arguments are not output either. */
export function hasStreamingOutput(message: AssistantMessage): boolean {
	return message.content.some((part) => {
		if (part?.type === "text") return Boolean(part.text);
		if (part?.type === "thinking") return Boolean(part.thinking);
		return part?.type === "toolCall" && Boolean(part.partialJson);
	});
}

/** Only model output, including reasoning and generated tool arguments. */
export function estimatedOutput(message: AssistantMessage): number {
	let tokens = 0;
	for (const part of message.content) {
		if (part?.type === "text") tokens += estimateTokens(part.text);
		if (part?.type === "thinking") tokens += estimateTokens(part.thinking);
		if (part?.type === "toolCall") tokens += estimateTokens(part.partialJson ?? JSON.stringify(part.arguments));
	}
	return tokens;
}

/** Sample cumulative estimates every half second. The first batch may be a whole remote snapshot. */
export class OutputRateWindow {
	private samples: { at: number; tokens: number }[] = [];
	private lastChange = 0;
	private previous = 0;

	sample(tokens: number, now: number): string | undefined {
		// Drop a rolled-back attempt or a pause long enough to exhaust the window.
		if (tokens < this.previous || now - this.lastChange >= WINDOW_MS) this.samples = [];
		const changed = tokens !== this.previous;
		this.previous = tokens;
		if (changed) this.lastChange = now;
		if (!tokens || (!changed && !this.samples.length)) return;

		while (this.samples[0] && now - this.samples[0].at > WINDOW_MS) this.samples.shift();
		const start = this.samples[0];
		this.samples.push({ at: now, tokens });
		if (start) return formatOutputRate(tokens - start.tokens, now - start.at, true);
	}
}

export function formatOutputRate(output: number, ms: number, estimated = false): string | undefined {
	if (!Number.isFinite(output) || !Number.isFinite(ms) || output <= 0 || ms <= 0) return;
	const rate = (output * 1000) / ms;
	if (!Number.isFinite(rate)) return;
	if (rate < 0.1) return "<0.1 token/s";
	const value = rate.toFixed(rate < 100 ? 1 : 0);
	return `${estimated ? "≈" : ""}${value} token/s`;
}

function replyRate(output: number, ms: number, scope: string, estimated = false) {
	const label = formatOutputRate(output, ms, estimated);
	if (!label) return;
	const duration = ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(2)} 秒`;
	return { label, title: `${scope}\n输出 ${output.toLocaleString()} tokens，用时 ${duration}` };
}

/** A reply's own usage and duration, never the session totals or time between user prompts. */
export function lastOutputRate(chat: ChatState): { label: string; title: string } | undefined {
	const last = chat.messages.findLast(
		(m) => m.role === "assistant" || m.role === "user" || m.role === "compactionSummary",
	);
	if (last?.role !== "assistant") return;
	const message = last as AssistantMessage;
	if (message.stopReason === "error" || message.stopReason === "aborted") return;
	const output = message.usage?.output;
	if (!output) return;
	if (message.durationMs !== undefined) {
		const scope =
			chat.session?.runtime === "hermes"
				? "最近一轮平均输出速度（含工具执行时间）"
				: "最近一次请求的平均输出速度（含首个 token 等待时间）";
		return replyRate(output, message.durationMs, scope);
	}
	// Older Codex hosts measured only the visible stream, but usage.output also includes hidden reasoning.
	if (chat.session?.runtime === "codex" || message.provider === "codex") {
		const text = message.textOutput;
		if (!text || text.durationMs < OUTPUT_SAMPLE_MS || text.tokens > output) return;
		return replyRate(text.tokens, text.durationMs, "正文生成速度（已扣除推理 token，按主机收到正文的时长估算）", true);
	}
	// A few deltas arriving in one batch aren't a useful timing sample.
	if (!message.streamDurationMs || message.streamDurationMs < 100) return;
	return replyRate(output, message.streamDurationMs, "最近一次输出速度（按主机收到流式内容的时长估算）", true);
}

/** Between Codex requests there may be no draft, or only an empty reasoning block. */
export function outputRateFallback(chat: ChatState): { label: string; title: string } | undefined {
	const reply = chat.streaming ? undefined : lastOutputRate(chat);
	if (reply || chat.session?.runtime !== "codex" || chat.errorMessage) return reply;
	const sample = chat.contextInfo?.turnOutput;
	if (sample && sample.durationMs >= 100) {
		const speed = formatOutputRate(sample.tokens, sample.durationMs, true);
		if (speed) {
			return {
				label: `本轮均速 ${speed}`,
				title: `截至最近一次用量更新，含等待和工具执行时间\n本轮输出 ${sample.tokens.toLocaleString()} tokens，用时 ${(sample.durationMs / 1000).toFixed(2)} 秒`,
			};
		}
	}
	if (chat.runState === "streaming") return { label: "— token/s", title: "等待足够的输出数据来估算速度" };
}
