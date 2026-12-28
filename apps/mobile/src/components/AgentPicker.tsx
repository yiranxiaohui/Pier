import type { AgentRuntimeId, AgentRuntimeInfo } from "@pier/protocol";
import { useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { RADIUS, usePalette } from "../theme.ts";
import { AgentIcon } from "./AgentIcon.tsx";
import { Avatar, Button, Icon, Muted, Sheet } from "./ui.tsx";

function agentDescription(id: AgentRuntimeId): string {
	switch (id) {
		case "pi":
			return "电脑上安装的 pi，使用在 Pier 中配置的模型与扩展";
		case "claude-code":
			return "电脑上的 Claude Code，使用它自己的登录与配置";
		case "codex":
			return "电脑上的 Codex，使用它自己的登录与配置";
		case "opencode":
			return "电脑上的 OpenCode，使用它自己的模型与配置";
		case "hermes":
			return "电脑上的 Hermes Agent，使用它自己的模型、记忆与配置";
		default:
			return "";
	}
}

/** Bottom sheet for choosing which agent runtime a new session uses. */
export function AgentPicker({
	runtimes,
	workspaceName,
	title = "由哪个 Agent 来做？",
	subtitle,
	current,
	onPick,
	onClose,
}: {
	runtimes: AgentRuntimeInfo[];
	workspaceName?: string;
	title?: string;
	/** Instead of the workspace line. */
	subtitle?: string;
	/** The agent of the session another agent continues (`session.handoff`, 1.81), tagged as such. */
	current?: AgentRuntimeId;
	/** Resolves once the session was created (or failed). */
	onPick: (runtime: AgentRuntimeId, accountId?: string) => Promise<void>;
	onClose: () => void;
}) {
	const p = usePalette();
	const [creating, setCreating] = useState<string>();
	const options = runtimes.flatMap((r) => {
		const choices = workspaceName && r.accounts && r.accounts.length > 1 ? r.accounts : [undefined];
		return choices.map((account) => ({ r, account, key: account ? `${r.id}-${account.id}` : r.id }));
	});
	const close = () => {
		if (!creating) onClose();
	};
	return (
		<Sheet onClose={close}>
			<ScrollView contentContainerStyle={styles.content}>
				<View style={styles.head}>
					<Text style={[styles.title, { color: p.text }]}>{title}</Text>
					{subtitle ? <Muted>{subtitle}</Muted> : workspaceName ? <Muted>在“{workspaceName}”中新建会话</Muted> : null}
				</View>
				<View style={styles.options}>
					{options.map(({ r, account, key }) => {
						const busy = creating === key;
						const name = account ? `${r.name} · ${account.name}` : r.name;
						return (
							<Pressable
								key={key}
								testID={`agent-${key}`}
								accessibilityRole="button"
								accessibilityLabel={name}
								disabled={creating !== undefined}
								style={({ pressed }) => [
									styles.option,
									{
										backgroundColor: pressed || busy ? p.accentSoft : p.bg,
										borderColor: busy ? p.accent : "transparent",
									},
									creating !== undefined && !busy && styles.dimmed,
								]}
								onPress={async () => {
									setCreating(key);
									try {
										await onPick(r.id, account?.id);
									} finally {
										setCreating(undefined);
									}
								}}
							>
								<Avatar
									name={r.name}
									size={44}
									tone="accent"
									icon={<AgentIcon runtime={r.id} size={26} color={p.text} />}
								/>
								<View style={styles.flex}>
									<View style={styles.nameRow}>
										<Text style={[styles.name, { color: p.text }]} numberOfLines={1}>
											{name}
										</Text>
										{account?.isDefault || r.version ? (
											<Text style={[styles.tag, { color: p.muted, backgroundColor: p.elevated }]} numberOfLines={1}>
												{account?.isDefault ? "默认" : r.version}
											</Text>
										) : null}
										{current === r.id ? (
											<Text style={[styles.tag, { color: p.muted, backgroundColor: p.elevated }]} numberOfLines={1}>
												原会话
											</Text>
										) : null}
									</View>
									{agentDescription(r.id) ? <Muted>{agentDescription(r.id)}</Muted> : null}
								</View>
								{busy ? (
									<ActivityIndicator size="small" color={p.accent} />
								) : (
									<Icon name="chevron-forward" size={18} color={p.faint} />
								)}
							</Pressable>
						);
					})}
				</View>
				<Button title="取消" variant="secondary" disabled={creating !== undefined} onPress={close} />
			</ScrollView>
		</Sheet>
	);
}

const styles = StyleSheet.create({
	flex: { flex: 1, gap: 3 },
	content: { padding: 18, paddingTop: 14, gap: 16 },
	head: { gap: 4, paddingHorizontal: 2 },
	title: { fontSize: 20, fontWeight: "800" },
	options: { gap: 10 },
	option: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingHorizontal: 14,
		paddingVertical: 14,
		borderRadius: RADIUS.lg,
		borderWidth: 1.5,
	},
	dimmed: { opacity: 0.5 },
	nameRow: { flexDirection: "row", alignItems: "center", gap: 6 },
	name: { fontSize: 16, fontWeight: "600", flexShrink: 1 },
	tag: {
		fontSize: 10.5,
		fontWeight: "600",
		borderRadius: 6,
		paddingHorizontal: 6,
		paddingVertical: 1,
		maxWidth: 120,
		overflow: "hidden",
	},
});
