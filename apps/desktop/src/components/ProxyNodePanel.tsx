import type { MethodParams, ProxySources } from "@pier/protocol";
import { useEffect, useRef, useState } from "react";
import { useAppState, useSettingsTarget, useStore } from "../lib/store.tsx";
import { IconCheck, IconDownload, IconLoader, IconNetwork, IconPlus, IconRefresh, IconTrash } from "./Icons.tsx";
import { ProxyNodeCheck, type ProxyNodeTests } from "./ProxyNodeCheck.tsx";
import { Select } from "./Select.tsx";

type Change = MethodParams<"runtime.updateProxySources">;

/** The same Host owns the library for both agents. Only the import fields ever hold a URL or node credentials. */
export function ProxyNodePanel({
	tests,
	selected,
	onPick,
	disabled,
}: {
	tests: ProxyNodeTests;
	selected?: string;
	onPick?: (id: string) => void;
	disabled: boolean;
}) {
	const store = useStore();
	const target = useSettingsTarget();
	const version = useAppState((s) => s.agentConfigVersion);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const [data, setData] = useState<ProxySources>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState<Change["action"]>();
	const [adding, setAdding] = useState(false);
	const [kind, setKind] = useState<"subscription" | "nodes">("subscription");
	const [name, setName] = useState("");
	const [input, setInput] = useState("");
	const [search, setSearch] = useState("");
	const [sourceId, setSourceId] = useState<string>();
	const [confirmId, setConfirmId] = useState<string>();
	const testing = !!tests.batch && tests.batch.total > 1;
	const blocked = disabled || !!busy || !target.online || testing;
	const sources = data?.sources ?? [];
	const chosen = sources.find((s) => s.nodes.some((n) => n.id === selected));
	const source = sources.find((s) => s.id === sourceId) ?? chosen ?? sources[0];
	const current = chosen?.nodes.find((n) => n.id === selected);
	const nodes =
		source?.nodes.filter((n) => `${n.name} ${n.protocol}`.toLowerCase().includes(search.trim().toLowerCase())) ?? [];
	const importing = adding || !source;
	// biome-ignore lint/correctness/useExhaustiveDependencies: another paired client can change the shared library.
	useEffect(() => {
		let live = true;
		void store.proxySources().then(
			(next) => {
				if (live) setData(next);
			},
			(e) => {
				if (live) setError(e instanceof Error ? e.message : "无法读取节点。");
			},
		);
		return () => {
			live = false;
		};
	}, [store, version]);

	function reset() {
		setInput("");
		setName("");
		setConfirmId(undefined);
		setAdding(false);
		setSearch("");
		setError("");
	}

	async function change(action: Change) {
		if (blocked) return;
		setError("");
		setBusy(action.action);
		try {
			const result = await store.updateProxySources(action);
			if (!mounted.current) return;
			setData(result);
			if (action.action !== "install") reset();
			if (action.action === "import") {
				const added = result.sources.find((s) => s.name === action.name);
				setSourceId(added?.id);
				if (added?.nodes.length === 1 && added.nodes[0]) onPick?.(added.nodes[0].id);
			}
			if (action.action === "remove" && chosen?.id === action.id) onPick?.("");
		} catch (e) {
			setError(e instanceof Error ? e.message : "操作失败，请重试。");
		} finally {
			setBusy(undefined);
		}
	}

	const submit = () => {
		if (name.trim() && input.trim()) void change({ action: "import", kind, name: name.trim(), input: input.trim() });
	};
	if (!data)
		return (
			<p role="status" className={error ? "error" : "muted"}>
				{error || "正在读取代理节点…"}
			</p>
		);

	return (
		<section aria-label="代理节点" className="proxy-nodes">
			<div className="proxy-node-bar">
				<IconNetwork size={16} />
				<strong>{onPick ? "选择代理节点" : "代理节点"}</strong>
				<span className={data.installed ? "mini-tag accent" : "mini-tag"}>
					{data.bundledVersion ? `内置 Xray ${data.bundledVersion}` : data.installed ? "Xray 已安装" : "Xray 未安装"}
				</span>
				{!data.installed && data.installable ? (
					<button type="button" disabled={blocked} onClick={() => void change({ action: "install" })}>
						{busy === "install" ? <IconLoader size={14} className="spin" /> : <IconDownload size={14} />}
						{busy === "install" ? "正在下载安装…" : "安装 Xray"}
					</button>
				) : null}
				{!importing ? (
					<button
						type="button"
						className="proxy-node-add"
						disabled={blocked}
						onClick={() => {
							reset();
							setAdding(true);
						}}
					>
						<IconPlus size={14} /> 导入
					</button>
				) : null}
			</div>
			<p>
				来源保存在{target.local ? "本机" : `「${target.name}」`}，Codex 和 Claude Code 共用。
				{!data.installed &&
					(data.installable
						? "选用前请安装 Xray，安装包从 GitHub 下载并校验。"
						: "请安装 Xray 并设置 PIER_XRAY_PATH。")}
			</p>
			{importing ? (
				<>
					<div className="proxy-node-bar">
						<Select
							ariaLabel="导入方式"
							value={kind}
							options={[
								{ value: "subscription", label: "订阅地址" },
								{ value: "nodes", label: "粘贴节点" },
							]}
							disabled={blocked}
							onChange={(value) => {
								setKind(value);
								setInput("");
								setError("");
							}}
						/>
						<input
							aria-label="来源名称"
							value={name}
							placeholder="来源名称，如工作网络"
							maxLength={48}
							disabled={blocked}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.nativeEvent.isComposing) {
									e.preventDefault();
									submit();
								}
							}}
							onChange={(e) => setName(e.target.value)}
							autoComplete="off"
						/>
					</div>
					{kind === "subscription" ? (
						<input
							aria-label="订阅地址"
							type="url"
							value={input}
							maxLength={8192}
							autoComplete="off"
							spellCheck={false}
							placeholder="https://…  支持 Clash YAML、Base64 和明文订阅"
							disabled={blocked}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.nativeEvent.isComposing) {
									e.preventDefault();
									submit();
								}
							}}
							onChange={(e) => setInput(e.target.value)}
						/>
					) : (
						<textarea
							aria-label="节点链接或配置"
							value={input}
							rows={4}
							autoComplete="off"
							spellCheck={false}
							maxLength={1024 * 1024}
							placeholder="每行一个链接，如 socks5://127.0.0.1:1080，也可粘贴 Base64 或 Clash YAML"
							disabled={blocked}
							onChange={(e) => setInput(e.target.value)}
						/>
					)}
					<div className="proxy-node-bar">
						<p>支持 SOCKS5、HTTP(S)、VLESS、VMess、Trojan 和 Shadowsocks。仅导入可信来源。</p>
						{source ? (
							<button type="button" disabled={blocked} className="ghost" onClick={reset}>
								取消导入
							</button>
						) : null}
						<button
							type="button"
							className="primary"
							disabled={blocked || !name.trim() || !input.trim()}
							onClick={submit}
						>
							{busy === "import" ? <IconLoader className="spin" size={14} /> : null}
							{kind === "subscription" ? "导入订阅" : "导入节点"}
						</button>
					</div>
				</>
			) : (
				<>
					<div className="proxy-node-bar">
						<Select
							ariaLabel="节点来源"
							disabled={blocked}
							value={source.id}
							options={sources.map((s) => ({ value: s.id, label: `${s.name} · ${s.nodes.length} 个节点` }))}
							onChange={(id) => {
								reset();
								setSourceId(id);
							}}
						/>
						{source.refreshable ? (
							<button
								type="button"
								disabled={blocked}
								onClick={() => void change({ action: "refresh", id: source.id })}
							>
								<IconRefresh size={13} className={busy === "refresh" ? "spin" : undefined} /> 更新订阅
							</button>
						) : null}
						{source.id === confirmId ? (
							<>
								<button type="button" disabled={blocked} onClick={() => setConfirmId(undefined)}>
									取消
								</button>
								<button
									type="button"
									className="error"
									disabled={blocked}
									onClick={() => void change({ action: "remove", id: source.id })}
								>
									确认移除来源及节点
								</button>
							</>
						) : (
							<button type="button" className="ghost" disabled={blocked} onClick={() => setConfirmId(source.id)}>
								<IconTrash size={13} /> 移除来源
							</button>
						)}
					</div>
					<p>
						上次更新 {new Date(source.updatedAt).toLocaleString()}
						{source.skipped ? ` · 已跳过 ${source.skipped} 个无效或不支持的节点` : ""}
					</p>
					<div className="proxy-node-bar">
						{source.nodes.length > 8 ? (
							<input
								type="search"
								aria-label="搜索节点"
								placeholder="按名称或协议搜索"
								disabled={blocked}
								value={search}
								onKeyDown={(e) => {
									if (e.key === "Enter") e.preventDefault();
								}}
								onChange={(e) => setSearch(e.target.value)}
							/>
						) : null}
						{tests.supported &&
							data.installed &&
							source.nodes.length > 1 &&
							(testing && tests.batch ? (
								<button type="button" disabled={tests.batch.stopping} onClick={tests.stop}>
									<IconLoader className="spin" size={13} />
									{tests.batch.stopping ? "正在停止" : "停止测试"} · {tests.batch.done}/{tests.batch.total}
								</button>
							) : (
								<button
									type="button"
									disabled={blocked || !!tests.batch || !nodes.length}
									onClick={() => void tests.run(nodes)}
								>
									{search.trim() ? "测试筛选结果" : "测试全部"} · {nodes.length}
								</button>
							))}
					</div>
					{tests.supported && data.installed && (
						<p>通过节点访问 Cloudflare，查看 HTTPS 延迟和出口 IP 所在国家或地区。测试不会切换账号节点。</p>
					)}
					<div className="proxy-node-list">
						{nodes.map((n) => {
							const label = (
								<>
									<span>{n.name}</span>
									<small>{n.protocol}</small>
								</>
							);
							return (
								<div className="proxy-node-card" key={n.id} data-selected={selected === n.id}>
									{onPick ? (
										<button
											className="proxy-node-label ghost"
											type="button"
											aria-pressed={selected === n.id}
											disabled={blocked}
											onClick={() => onPick(n.id)}
										>
											{selected === n.id && <IconCheck size={14} />}
											{label}
										</button>
									) : (
										<div className="proxy-node-label">{label}</div>
									)}
									{tests.supported && data.installed && <ProxyNodeCheck node={n} tests={tests} disabled={blocked} />}
								</div>
							);
						})}
						{!nodes.length && <p>没有匹配的节点。</p>}
					</div>
				</>
			)}
			{onPick && (
				<p aria-live="polite">
					{current ? `已选「${chosen?.name} / ${current.name}」，保存账号后生效。` : "请选择节点，保存账号后生效。"}
				</p>
			)}
			{error ? (
				<p className="error" role="alert">
					{error}
				</p>
			) : null}
		</section>
	);
}
