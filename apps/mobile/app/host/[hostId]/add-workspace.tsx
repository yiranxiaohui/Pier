import { canListDrives, type DirectoryPage, type DirectoryTarget, WINDOWS_DRIVES } from "@pier/client";
import type { HostDirectoryEntry } from "@pier/protocol";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAvoider } from "../../../src/components/KeyboardAvoider.tsx";
import { Button, Icon, IconButton, Muted, Pill, Screen } from "../../../src/components/ui.tsx";
import { useMobileState, useStore } from "../../../src/store.ts";
import { MONO, RADIUS, usePalette } from "../../../src/theme.ts";

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Last path segment of a host path (`/` or `\` separated), for button labels. */
function directoryBaseName(path: string, separator: string): string {
	const trimmed = path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
	return trimmed.split(separator).pop() || trimmed;
}

/** Browse the connected computer's directories and add one as a workspace. */
export default function AddWorkspace() {
	const { hostId } = useLocalSearchParams<{ hostId: string }>();
	return <HostDirectoryPicker key={hostId} hostId={hostId} />;
}

function HostDirectoryPicker({ hostId }: { hostId: string }) {
	const store = useStore();
	const router = useRouter();
	const p = usePalette();
	const insets = useSafeAreaInsets();
	const hostName = useMobileState((s) => s.hosts.find((h) => h.hostId === hostId)?.hostName ?? "电脑");
	const online = useMobileState((s) => s.host.hostId === hostId && s.host.connection === "open");
	const hasDrives = useMobileState((s) => s.host.hostId === hostId && canListDrives(s.host.info));
	const [page, setPage] = useState<DirectoryPage>();
	const listing = page?.directory;
	const showingDrives = !!page && !listing;
	const [input, setInput] = useState("");
	const [error, setError] = useState<string>();
	const [loading, setLoading] = useState(false);
	const [adding, setAdding] = useState(false);
	const [showHidden, setShowHidden] = useState(false);
	const request = useRef(0);

	const load = useCallback(
		async (target?: DirectoryTarget) => {
			if (!online) return;
			const id = ++request.current;
			setLoading(true);
			setError(undefined);
			if (target === WINDOWS_DRIVES) {
				setPage({ entries: [] });
				setInput("");
			}
			try {
				const result = await store.listDirectories(target);
				if (request.current !== id) return;
				setPage(result);
				setInput(result.directory?.path ?? "");
			} catch (e) {
				if (request.current === id) setError(errorText(e));
			} finally {
				if (request.current === id) setLoading(false);
			}
		},
		[store, online],
	);

	// Start in the computer's home directory once connected.
	useEffect(() => {
		if (online && !page && !loading && !error) void load();
	}, [online, page, loading, error, load]);

	const entries = (page?.entries ?? []).filter((e) => showHidden || !e.name.startsWith("."));
	const hiddenCount = (page?.entries.length ?? 0) - entries.length;

	const add = async () => {
		if (!listing || adding) return;
		setAdding(true);
		const before = new Set((store.getState().host.workspaces ?? []).map((w) => w.id));
		const workspace = await store.addWorkspace(listing.path);
		setAdding(false);
		if (!workspace) return;
		store.toast(
			"info",
			before.has(workspace.id) ? `「${workspace.name}」已经是工作区` : `已添加工作区「${workspace.name}」`,
		);
		router.back();
	};

	const renderItem = ({ item }: { item: HostDirectoryEntry }) => (
		<Pressable
			testID={`directory-${item.name}`}
			disabled={!online || adding || (loading && !showingDrives)}
			onPress={() => void load(item.path)}
			style={({ pressed }) => [styles.item, { borderColor: p.border, backgroundColor: pressed ? p.elevated : p.card }]}
		>
			<View style={[styles.folder, { backgroundColor: p.accentSoft }]}>
				<Icon name={showingDrives ? "server-outline" : item.symlink ? "link" : "folder"} size={17} color={p.accent} />
			</View>
			<Text style={[styles.itemName, { color: p.text }]} numberOfLines={1}>
				{item.name}
			</Text>
			{item.symlink ? <Pill text="链接" /> : null}
			<Icon name="chevron-forward" size={17} color={p.faint} />
		</Pressable>
	);

	return (
		<Screen>
			<Stack.Screen options={{ title: "添加工作区" }} />
			<KeyboardAvoider style={styles.flex} contentInsetsBottom>
				<View style={styles.top}>
					<Muted>浏览 {hostName} 上的目录，选择一个作为工作区。Agent 会在这个目录中读写文件、运行命令。</Muted>
					<View style={styles.bar}>
						<IconButton
							icon="arrow-up"
							label="上一级目录"
							tone="elevated"
							disabled={!page?.parent || loading || adding || !online}
							onPress={() => void load(page?.parent)}
							testID="directory-up"
						/>
						<IconButton
							icon="home-outline"
							label="主目录"
							tone="elevated"
							disabled={loading || adding || !online}
							onPress={() => void load(listing?.home)}
							testID="directory-home"
						/>
						{hasDrives ? (
							<Button
								title="此电脑"
								small
								disabled={!online || adding || (showingDrives && loading)}
								onPress={() => void load(WINDOWS_DRIVES)}
								testID="directory-drives"
							/>
						) : null}
						<TextInput
							testID="directory-path-input"
							value={input}
							onChangeText={setInput}
							onSubmitEditing={() => {
								const path = input.trim();
								if (path) void load(path);
							}}
							returnKeyType="go"
							placeholder={showingDrives ? "此电脑" : "输入绝对路径后前往"}
							placeholderTextColor={p.faint}
							autoCapitalize="none"
							autoCorrect={false}
							spellCheck={false}
							style={[styles.input, { color: p.text, borderColor: p.border, backgroundColor: p.card }]}
						/>
					</View>
				</View>
				<FlatList
					style={styles.flex}
					contentContainerStyle={styles.list}
					data={error && !showingDrives ? [] : entries}
					keyExtractor={(e) => e.path}
					renderItem={renderItem}
					keyboardShouldPersistTaps="handled"
					ListHeaderComponent={
						error ? (
							<View style={styles.errorBox}>
								<Icon name="alert-circle-outline" size={26} color={p.danger} />
								<Text style={[styles.errorText, { color: p.danger }]}>{error}</Text>
							</View>
						) : null
					}
					ListEmptyComponent={
						error ? null : (
							<View style={styles.empty}>
								{!online && !page ? (
									<Muted>等待连接到电脑…</Muted>
								) : !page || loading ? (
									<ActivityIndicator color={p.accent} />
								) : (
									<Muted>{showingDrives ? "没有可用的驱动器" : "没有子目录"}</Muted>
								)}
							</View>
						)
					}
					ListFooterComponent={
						listing?.truncated ? (
							<Muted style={styles.note}>
								只显示前 {listing.entries.length} 个（共 {listing.total} 个），可以直接输入路径。
							</Muted>
						) : null
					}
				/>
				<View
					style={[
						styles.footer,
						{ borderColor: p.border, backgroundColor: p.bg, paddingBottom: Math.max(insets.bottom, 12) },
					]}
				>
					{!showingDrives && (
						<View style={styles.hiddenRow}>
							<Muted style={styles.flex}>显示隐藏目录{hiddenCount > 0 ? `（${hiddenCount}）` : ""}</Muted>
							<Switch value={showHidden} onValueChange={setShowHidden} testID="directory-show-hidden" />
						</View>
					)}
					{listing ? (
						<Text style={[styles.selected, { color: p.faint }]} numberOfLines={1} ellipsizeMode="head">
							{listing.path}
						</Text>
					) : null}
					<Button
						title={listing ? `添加「${directoryBaseName(listing.path, listing.separator)}」为工作区` : "添加工作区"}
						icon="add"
						variant="primary"
						loading={adding}
						disabled={!listing || loading || !online || !!error}
						onPress={() => void add()}
						testID="directory-add"
					/>
				</View>
			</KeyboardAvoider>
		</Screen>
	);
}

const styles = StyleSheet.create({
	flex: { flex: 1 },
	top: { paddingHorizontal: 16, paddingTop: 12, gap: 12 },
	bar: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 },
	input: {
		flex: 1,
		borderWidth: 1,
		borderRadius: RADIUS.pill,
		paddingHorizontal: 14,
		paddingVertical: 9,
		fontSize: 13.5,
		fontFamily: MONO,
	},
	list: { paddingHorizontal: 16, paddingBottom: 16 },
	item: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingVertical: 10,
		paddingHorizontal: 12,
		borderWidth: StyleSheet.hairlineWidth,
		borderRadius: RADIUS.md + 2,
		marginTop: 6,
	},
	folder: { width: 32, height: 32, borderRadius: 10, alignItems: "center", justifyContent: "center" },
	itemName: { flex: 1, fontSize: 15, fontWeight: "500" },
	errorBox: { alignItems: "center", gap: 8, paddingHorizontal: 16 },
	errorText: { fontSize: 13.5, textAlign: "center" },
	empty: { paddingVertical: 32, alignItems: "center" },
	note: { textAlign: "center", paddingVertical: 12 },
	footer: { gap: 10, paddingHorizontal: 16, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth },
	hiddenRow: { flexDirection: "row", alignItems: "center", gap: 10 },
	selected: { fontSize: 12, fontFamily: MONO },
});
