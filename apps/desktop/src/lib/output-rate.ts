import { type AssistantMessage, type ChatState, estimateTokens } from "@pier/chat-state";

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

export function formatOutputRate(output: number, ms: number, estimated = false): string | undefined {
	if (!Number.isFinite(output) || !Number.isFinite(ms) || output <= 0 || ms <= 0) return;
	const rate = (output * 1000) / ms;
	if (!Number.isFinite(rate)) return;
	if (rate < 0.1) return "<0.1 token/s";
	const value = rate.toFixed(rate < 100 ? 1 : 0);
	return `${estimated ? "≈" : ""}${value} token/s`;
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
	const ms = message.durationMs ?? message.streamDurationMs;
	const observed = message.durationMs === undefined;
	// A few deltas arriving in one batch aren't a useful timing sample.
	if (!output || !ms || (observed && ms < 100)) return;
	const label = formatOutputRate(output, ms, observed);
	if (!label) return;
	const scope = observed
		? "最近一次输出速度（按主机收到流式内容的时长估算）"
		: chat.session?.runtime === "hermes"
			? "最近一轮平均输出速度（含工具执行时间）"
			: "最近一次请求的平均输出速度（含首个 token 等待时间）";
	const duration = ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(2)} 秒`;
	return { label, title: `${scope}\n输出 ${output.toLocaleString()} tokens，用时 ${duration}` };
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
