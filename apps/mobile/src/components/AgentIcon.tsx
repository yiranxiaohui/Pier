import type { AgentRuntimeId } from "@pier/protocol";
import { Image, type ImageSourcePropType } from "react-native";
import { Icon } from "./ui.tsx";

// Static requires let Metro bundle the marks offline. See assets/agents/LICENSE for sources.
const marks = new Map<AgentRuntimeId, { source: ImageSourcePropType; monochrome?: boolean }>([
	["pi", { source: require("../../assets/agents/pi.png") }],
	["claude-code", { source: require("../../assets/agents/claude-code.png") }],
	["codex", { source: require("../../assets/agents/codex.png"), monochrome: true }],
	["opencode", { source: require("../../assets/agents/opencode.png"), monochrome: true }],
	["hermes", { source: require("../../assets/agents/hermes.png"), monochrome: true }],
]);

export function AgentIcon({ runtime, size, color }: { runtime: AgentRuntimeId; size: number; color: string }) {
	const mark = marks.get(runtime);
	if (!mark) return <Icon name="hardware-chip-outline" size={size} color={color} />;
	return (
		<Image
			accessible={false}
			source={mark.source}
			style={{ width: size, height: size }}
			tintColor={mark.monochrome ? color : undefined}
		/>
	);
}
