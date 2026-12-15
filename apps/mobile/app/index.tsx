import { useRouter } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { UpdateBanner } from "../src/components/Update.tsx";
import {
	ActionSheet,
	Avatar,
	Button,
	Icon,
	IconButton,
	Muted,
	PulseDot,
	Screen,
	Title,
} from "../src/components/ui.tsx";
import { hostSummary, isHostConnected } from "../src/host-summary.ts";
import type { PairedHost } from "../src/hosts.ts";
import { useMobileState, useStore } from "../src/store.ts";
import { MONO, PAGE, RADIUS, usePalette } from "../src/theme.ts";

function HostMenu({ host, onClose }: { host: PairedHost; onClose: () => void }) {
	const store = useStore();
	const router = useRouter();
	const canDisconnect = useMobileState((s) => {
		const link = s.connections[host.hostId];
		return link && !link.revoked && ["open", "connecting", "reconnecting"].includes(link.connection);
	});
	return (
		<ActionSheet
			title={host.hostName}
			subtitle={[...host.addresses, ...(host.relays ?? []).map((r) => `中继 ${r}`)].join("\n")}
			onClose={onClose}
			actions={[
				...(canDisconnect
					? [
							{
								label: "断开连接",
								description: "断开后会关闭这台电脑的远程终端，电脑上的会话会继续运行",
								icon: "power-outline" as const,
								testID: "host-disconnect",
								onPress: () => store.disconnectHost(host.hostId),
							},
						]
					: []),
				{
					label: "修改连接地址",
					description: "电脑的 IP 变了时使用，不用重新配对",
					icon: "swap-horizontal",
					testID: "host-edit-addresses",
					onPress: () => router.push({ pathname: "/host/[hostId]/addresses", params: { hostId: host.hostId } }),
				},
				{
					label: "移除",
					description: "只删除这台手机上的配对信息",
					icon: "trash-outline",
					danger: true,
					testID: "host-forget",
					confirm: {
						title: `移除“${host.hostName}”？`,
						message:
							"只会删除这台手机上的配对信息。要撤销访问权限，请在电脑的「远程主机 → 本机 → 连接管理」中移除这台设备。",
						action: "移除",
					},
					onPress: () => void store.forgetHost(host.hostId),
				},
			]}
		/>
	);
}

function HostRow({ host }: { host: PairedHost }) {
	const router = useRouter();
	const p = usePalette();
	const [menu, setMenu] = useState(false);
	const link = useMobileState((s) => s.connections[host.hostId]);
	const { tone, label, description, address, extra } = hostSummary(host, link);
	const openMenu = () => setMenu(true);
	return (
		<View style={styles.row}>
			<Pressable
				testID={`host-${host.hostId}`}
				accessibilityRole="button"
				accessibilityLabel={[host.hostName, description ?? label, address, extra ? `另有 ${extra} 个地址` : ""]
					.filter(Boolean)
					.join("，")}
				accessibilityHint="点按打开电脑，长按管理连接"
				onPress={() => router.push({ pathname: "/host/[hostId]", params: { hostId: host.hostId } })}
				onLongPress={openMenu}
				style={({ pressed }) => [styles.host, pressed && { backgroundColor: p.elevated }]}
			>
				<Avatar name={host.hostName} size={44} icon="desktop-outline" />
				<View style={styles.hostMain}>
					<View style={styles.hostHeading}>
						<Text style={[styles.hostName, { color: p.text }]} numberOfLines={1}>
							{host.hostName}
						</Text>
						<View style={styles.statusRow}>
							{tone === "ok" ? (
								<PulseDot size={6} color={p.ok} />
							) : (
								<Icon
									name={
										tone === "danger" ? "alert-circle-outline" : tone === "warning" ? "refresh-outline" : "time-outline"
									}
									size={13}
									color={p[tone]}
								/>
							)}
							<Text style={[styles.status, { color: p[tone] }]} numberOfLines={1}>
								{label}
							</Text>
						</View>
					</View>
					{address ? (
						<View style={styles.addressRow}>
							<Text style={[styles.address, { color: p.muted }]} numberOfLines={1}>
								{address}
							</Text>
							{extra ? <Text style={[styles.extra, { color: p.muted }]}>+{extra}</Text> : null}
						</View>
					) : null}
				</View>
			</Pressable>
			<IconButton icon="ellipsis-horizontal" label={`${host.hostName} 的更多操作`} onPress={openMenu} size={40} />
			{menu ? <HostMenu host={host} onClose={() => setMenu(false)} /> : null}
		</View>
	);
}

function Separator() {
	const p = usePalette();
	return <View style={[styles.separator, { backgroundColor: p.border }]} />;
}

const STEPS = [
	{ title: "打开电脑端 Pier", detail: "进入「远程主机 → 本机 → 连接管理」" },
	{ title: "开启局域网访问或中继", detail: "点「显示配对二维码」" },
	{ title: "在手机上点「添加电脑」", detail: "扫码或粘贴配对链接，再在电脑上确认" },
];

function EmptyHosts() {
	const p = usePalette();
	return (
		<View style={styles.empty}>
			<View style={[styles.hero, { backgroundColor: p.accentSoft }]}>
				<Icon name="laptop-outline" size={40} color={p.accentText} />
			</View>
			<Title style={[styles.center, styles.emptyTitle]}>连接第一台电脑</Title>
			<Muted style={styles.center}>在手机上接续会话、查看进度和审批操作。</Muted>
			<View style={[styles.steps, { backgroundColor: p.elevated }]}>
				{STEPS.map((step, index) => (
					<View key={step.title} style={styles.step}>
						<View style={[styles.stepIndex, { backgroundColor: p.accentSoft }]}>
							<Text style={[styles.stepIndexText, { color: p.accentText }]}>{index + 1}</Text>
						</View>
						<View style={styles.flex}>
							<Text style={[styles.stepText, { color: p.text }]}>{step.title}</Text>
							<Muted style={styles.stepDetail}>{step.detail}</Muted>
						</View>
					</View>
				))}
			</View>
			<Muted style={styles.hint}>手机和电脑在同一局域网或 Tailscale 网络时可直连。跨网络时可通过中继连接。</Muted>
		</View>
	);
}

export default function Home() {
	const router = useRouter();
	const p = usePalette();
	const insets = useSafeAreaInsets();
	const ready = useMobileState((s) => s.ready);
	const hosts = useMobileState((s) => s.hosts);
	const connected = useMobileState((s) => s.hosts.filter((host) => isHostConnected(s.connections[host.hostId])).length);
	return (
		<Screen safeBottom style={{ backgroundColor: p.card, paddingTop: insets.top }}>
			<View style={styles.header}>
				<View style={styles.flex}>
					<Text accessibilityRole="header" style={[styles.title, { color: p.text }]}>
						我的电脑
					</Text>
					{hosts.length ? (
						<Text style={[styles.summary, { color: p.muted }]}>
							{hosts.length} 台已配对{connected ? ` · ${connected} 台已连接` : ""}
						</Text>
					) : null}
				</View>
				<IconButton label="用量统计" icon="bar-chart-outline" size={42} onPress={() => router.push("/usage")} />
				<IconButton label="设置" icon="settings-outline" size={42} onPress={() => router.push("/settings")} />
			</View>
			{!ready ? (
				<ActivityIndicator style={styles.loading} color={p.accentText} />
			) : (
				<>
					<FlatList
						data={hosts}
						style={styles.flex}
						keyExtractor={(h) => h.hostId}
						contentContainerStyle={styles.list}
						renderItem={({ item }) => <HostRow host={item} />}
						ItemSeparatorComponent={Separator}
						ListHeaderComponent={UpdateBanner}
						ListEmptyComponent={EmptyHosts}
					/>
					<View style={styles.footer}>
						<Button
							title="添加电脑"
							icon="scan-outline"
							variant="primary"
							onPress={() => router.push("/pair")}
							testID="add-host"
							style={styles.add}
						/>
					</View>
				</>
			)}
		</Screen>
	);
}

const styles = StyleSheet.create({
	flex: { flex: 1 },
	header: {
		...PAGE,
		flexDirection: "row",
		alignItems: "center",
		gap: 4,
		paddingLeft: 20,
		paddingRight: 10,
		paddingTop: 18,
		paddingBottom: 16,
	},
	title: { fontSize: 26, lineHeight: 34, fontWeight: "700", letterSpacing: -0.4 },
	summary: { fontSize: 13, lineHeight: 20, marginTop: 3 },
	loading: { marginTop: 48 },
	list: { ...PAGE, paddingHorizontal: 10, paddingBottom: 16, flexGrow: 1 },
	row: { flexDirection: "row", alignItems: "center" },
	host: {
		flex: 1,
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingVertical: 17,
		paddingHorizontal: 10,
		borderRadius: RADIUS.lg,
	},
	separator: { height: StyleSheet.hairlineWidth, marginLeft: 66, marginRight: 10 },
	hostMain: { flex: 1, gap: 5 },
	hostHeading: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 4 },
	hostName: { flexGrow: 1, maxWidth: "100%", fontSize: 16, fontWeight: "600", lineHeight: 22 },
	statusRow: { flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "100%" },
	status: { flexShrink: 1, fontSize: 12, fontVariant: ["tabular-nums"] },
	addressRow: { flexDirection: "row", alignItems: "center", gap: 8 },
	address: { fontSize: 12, lineHeight: 17, fontFamily: MONO, flexShrink: 1 },
	extra: { fontSize: 12, fontWeight: "500", fontVariant: ["tabular-nums"] },
	footer: { ...PAGE, paddingHorizontal: 20, paddingTop: 8, paddingBottom: 14 },
	add: { borderRadius: RADIUS.pill, minHeight: 50 },
	empty: { gap: 8, paddingTop: 36, paddingBottom: 16, paddingHorizontal: 10, alignItems: "center" },
	hero: { width: 80, height: 80, borderRadius: 24, alignItems: "center", justifyContent: "center", marginBottom: 12 },
	emptyTitle: { fontSize: 22 },
	center: { textAlign: "center" },
	steps: { alignSelf: "stretch", marginTop: 18, gap: 16, borderRadius: RADIUS.xl, padding: 16 },
	step: { flexDirection: "row", alignItems: "center", gap: 12 },
	stepIndex: { width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center" },
	stepIndexText: { fontSize: 13, fontWeight: "600" },
	stepText: { fontSize: 14.5, fontWeight: "600", lineHeight: 22 },
	stepDetail: { fontSize: 13, marginTop: 2 },
	hint: { fontSize: 12.5, marginTop: 8, paddingHorizontal: 4 },
});
