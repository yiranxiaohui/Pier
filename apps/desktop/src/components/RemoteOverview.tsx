import type { RemoteAccessStatus } from "@pier/protocol";
import { useCallback } from "react";
import { hostPairsRemotely } from "../lib/settings-target.ts";
import { useAppState, useStore } from "../lib/store.tsx";
import { useHostPolling } from "../lib/use-host-polling.ts";
import {
	countdown,
	DeviceRow,
	PairingCodeView,
	PeerRow,
	RELAY_STATE_TEXT,
	remoteReachable,
	useNow,
} from "./RemotePanel.tsx";
import { SettingRow, SettingsCard, SettingsGroup, Switch } from "./SettingsUi.tsx";

/**
 * Pair a new phone or computer with a paired computer from here (1.84): generate its pairing
 * code and confirm the device presenting it. Older computers only pair on their own screen.
 */
function PeerPairingSection({ node, name, remote }: { node: string; name: string; remote: RemoteAccessStatus }) {
	const store = useStore();
	const supported = useAppState((s) => hostPairsRemotely(s.nodes[node]?.hostInfo));
	const pairing = useAppState((s) => s.peerPairings[node]);
	const now = useNow();
	if (!supported) {
		return (
			<SettingRow
				title={remote.pairingActive ? "配对码有效" : "未开启配对"}
				description={`${name} 上的 Pier 版本较旧，请在那台电脑上生成配对码并确认新设备；将它升级到最新版后可以在这里操作。`}
			/>
		);
	}
	if (pairing) {
		return (
			<PairingCodeView
				pairing={pairing}
				steps={[
					"手机：打开 Pier，点“添加电脑”，扫描左侧二维码。",
					"另一台电脑：复制配对链接，在它的 Pier 中点“添加电脑”并粘贴。",
					`在这里确认允许该设备连接 ${name}（${name} 本机的 Pier 窗口也可以确认）。`,
				]}
				onRegenerate={() => void store.startPeerPairing(node)}
				onCancel={() => void store.cancelPeerPairing(node)}
			/>
		);
	}
	if (!remoteReachable(remote)) {
		return (
			<SettingRow
				title="暂时无法配对新设备"
				description={`${name} 没有在局域网监听，也没有连上中继，新设备连不上它；请在那台电脑上开启局域网访问或中继。`}
			/>
		);
	}
	const current = remote.pairingActive
		? `${name} 上已有一个有效的配对码${remote.pairingInitiator ? `（由 ${remote.pairingInitiator.name} 生成）` : ""}${
				remote.pairingExpiresAt ? `，${countdown(remote.pairingExpiresAt, now)} 后过期` : ""
			}；在这里生成会让它失效。`
		: "";
	return (
		<SettingRow
			title="配对手机或电脑"
			description={`为 ${name} 生成配对码：手机用 Pier App 扫描二维码，另一台电脑在它的 Pier 中「添加电脑」并粘贴配对链接，再在这里确认。配对码 5 分钟内有效，只能使用一次，关闭 Pier 或与它断开连接后失效。${current}`}
		>
			<button type="button" className="primary" onClick={() => void store.startPeerPairing(node)}>
				生成配对码
			</button>
		</SettingRow>
	);
}

/** Remote access controls remain local-only; expose their state without local mutation handlers. */
export function PairedRemoteSettings({ node, name }: { node: string; name: string }) {
	const store = useStore();
	const load = useCallback(() => store.remoteOverview(node), [store, node]);
	const { value, error } = useHostPolling(load);
	const pairsHere = useAppState((s) => hostPairsRemotely(s.nodes[node]?.hostInfo));
	const remote = value?.remote;
	const relay = remote?.relay;
	return (
		<>
			<p className="settings-intro">
				正在查看 {name} 的连接设置，每 3 秒刷新。
				{pairsHere
					? "可以在这里为它配对新设备；设备移除和网络配置只能在那台电脑上操作，避免中断远程连接。"
					: "配对授权、设备移除和网络配置只能在那台电脑上操作，避免中断远程连接。"}
			</p>
			{error ? (
				<div className="banner error inline" role="alert">
					读取连接设置失败：{error}（会自动重试）
				</div>
			) : null}
			{!value || !remote ? (
				!error ? (
					<p className="muted">正在读取状态…</p>
				) : null
			) : (
				<>
					<SettingsGroup title="局域网访问">
						<SettingsCard>
							<SettingRow
								title="允许配对的手机和电脑通过局域网连接"
								description={
									remote.running ? `监听中 · 地址 ${remote.addresses.join("、") || "（未检测到局域网地址）"}` : "未监听"
								}
							>
								<Switch label="允许局域网连接" checked={remote.enabled} disabled onChange={() => {}} />
							</SettingRow>
							<SettingRow title="端口">
								<span className="mono setting-value">{remote.port}</span>
							</SettingRow>
							<SettingRow title="局域网广播">
								<span className="setting-value">{remote.mdns ? "已开启 _pier._tcp" : "未开启"}</span>
							</SettingRow>
							<SettingRow title="这台电脑的密钥指纹">
								<span className="mono setting-value">{remote.hostFingerprint}</span>
							</SettingRow>
							{remote.error ? <div className="setting-row error-text">{remote.error}</div> : null}
						</SettingsCard>
					</SettingsGroup>
					<SettingsGroup title="中继服务器">
						<SettingsCard>
							<SettingRow
								title="通过中继服务器连接"
								description={
									relay
										? `${RELAY_STATE_TEXT[relay.state]}${relay.mode ? ` · ${relay.mode === "open" ? "开放模式" : "私有模式"}` : ""}`
										: "未开启"
								}
							>
								<Switch label="通过中继服务器连接" checked={relay?.enabled ?? false} disabled onChange={() => {}} />
							</SettingRow>
							<SettingRow title="中继地址">
								<span className="mono setting-value">{relay?.url || "未配置"}</span>
							</SettingRow>
							<SettingRow title="访问令牌">
								<span className="setting-value">{relay?.hasToken ? "已保存（不显示令牌）" : "未配置"}</span>
							</SettingRow>
							<SettingRow title="优先点对点直连（P2P）">
								<Switch label="优先点对点直连" checked={remote.p2p !== false} disabled onChange={() => {}} />
							</SettingRow>
							{relay?.error ? <div className="setting-row error-text">{relay.error}</div> : null}
						</SettingsCard>
					</SettingsGroup>
					<SettingsGroup title="配对新设备">
						<SettingsCard>
							<PeerPairingSection node={node} name={name} remote={remote} />
						</SettingsCard>
					</SettingsGroup>
					<SettingsGroup title={`已配对的设备（${value.devices.length}）`}>
						{value.devices.length ? (
							<div className="device-list">
								{value.devices.map((device) => (
									<DeviceRow key={device.id} device={device} readOnly />
								))}
							</div>
						) : (
							<SettingsCard>
								<div className="settings-empty">还没有配对的设备。</div>
							</SettingsCard>
						)}
					</SettingsGroup>
					<SettingsGroup title={`可连接的其他电脑（${value.peers.length}）`}>
						{value.peers.length ? (
							<div className="device-list">
								{value.peers.map((peer) => (
									<PeerRow key={peer.id} peer={peer} readOnly />
								))}
							</div>
						) : (
							<SettingsCard>
								<div className="settings-empty">还没有添加其他电脑。</div>
							</SettingsCard>
						)}
					</SettingsGroup>
				</>
			)}
		</>
	);
}
