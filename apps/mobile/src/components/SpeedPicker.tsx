import { CODEX_SPEED_LABELS } from "@pier/chat-state";
import type { CodexSpeed } from "@pier/protocol";
import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { codexSpeedOptions } from "../format.ts";
import { RADIUS, usePalette } from "../theme.ts";
import { Icon } from "./ui.tsx";

/**
 * Codex speed as on the desktop's model menu: Standard, Fast and, for models that provide it,
 * Ultrafast. The pick is sent to the host right away and applies from the next request.
 */
export function SpeedPicker({
	value,
	supportsUltrafast,
	disabled,
	onChange,
}: {
	value: CodexSpeed;
	supportsUltrafast?: boolean;
	disabled?: boolean;
	onChange: (speed: CodexSpeed) => Promise<unknown>;
}) {
	const p = usePalette();
	const [pending, setPending] = useState<CodexSpeed>();
	const shown = pending ?? value;
	return (
		<View
			accessibilityRole="radiogroup"
			accessibilityLabel="Codex 速度"
			style={[styles.track, { backgroundColor: p.bg }, disabled && styles.disabled]}
		>
			{codexSpeedOptions(supportsUltrafast, value).map((speed) => {
				const selected = shown === speed;
				return (
					<Pressable
						key={speed}
						testID={`session-speed-${speed}`}
						accessibilityRole="radio"
						accessibilityLabel={CODEX_SPEED_LABELS[speed]}
						accessibilityState={{ checked: selected, disabled: !!disabled }}
						disabled={disabled || pending !== undefined}
						style={({ pressed }) => [
							styles.option,
							selected && [styles.selected, { backgroundColor: p.card, borderColor: p.border }],
							pressed && !selected && { backgroundColor: p.elevated },
						]}
						onPress={async () => {
							if (speed === value) return;
							setPending(speed);
							try {
								await onChange(speed);
							} finally {
								setPending(undefined);
							}
						}}
					>
						{pending === speed ? (
							<ActivityIndicator size="small" color={p.accent} style={styles.spinner} />
						) : speed !== "standard" ? (
							<Icon name={selected ? "flash" : "flash-outline"} size={13} color={selected ? p.accentText : p.muted} />
						) : null}
						<Text
							style={[styles.label, { color: selected ? p.accentText : p.muted }, selected && styles.labelSelected]}
							numberOfLines={1}
						>
							{CODEX_SPEED_LABELS[speed]}
						</Text>
					</Pressable>
				);
			})}
		</View>
	);
}

const styles = StyleSheet.create({
	track: { flexDirection: "row", gap: 4, padding: 4, borderRadius: RADIUS.lg },
	option: {
		flex: 1,
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "center",
		gap: 5,
		minHeight: 40,
		paddingHorizontal: 8,
		borderRadius: RADIUS.md,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: "transparent",
	},
	selected: {
		shadowColor: "#000",
		shadowOpacity: 0.06,
		shadowRadius: 3,
		shadowOffset: { width: 0, height: 1 },
		elevation: 1,
	},
	spinner: { transform: [{ scale: 0.7 }] },
	label: { fontSize: 14, fontWeight: "500" },
	labelSelected: { fontWeight: "700" },
	disabled: { opacity: 0.5 },
});
