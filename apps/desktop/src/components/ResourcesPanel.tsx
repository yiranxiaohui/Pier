import {
	CODEX_INSTALL_HINT,
	CODEX_REMOVE_HINT,
	type McpDraft,
	mcpConfig,
	mcpDraft,
	NEW_SKILL_TEXT,
	pluginActions,
	pluginContentsLabel,
	pluginHint,
	RESOURCE_RUNTIME_LABEL,
	RESOURCE_SCOPE_LABEL,
	resourceRuntimes,
} from "@pier/client";
import {
	CodexPluginIdSchema,
	type McpServerInfo,
	type McpTestResult,
	type MethodParams,
	type PluginInfo,
	type ResourceRuntime,
	type ResourceScope,
	type SkillDocument,
	type SkillInfo,
} from "@pier/protocol";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { hostSpeaksMinor } from "../lib/settings-target.ts";
import { useAppState, useSettingsWorkspaces, useStore } from "../lib/store.tsx";
import { IconDownload, IconLoader, IconPencil, IconPlus, IconRefresh, IconSearch, IconTrash } from "./Icons.tsx";
import { Modal } from "./Modal.tsx";
import { Select } from "./Select.tsx";
import { SettingRow, SettingsCard, SettingsGroup, Switch } from "./SettingsUi.tsx";

type ResourceTab = "skills" | "mcp" | "plugins";
const TAB_LABEL: Record<ResourceTab, string> = { skills: "Skills", mcp: "MCP", plugins: "插件" };
const LIST_METHOD = { skills: "skills.list", mcp: "mcp.list", plugins: "plugins.list" } as const;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const serverKey = (s: McpServerInfo) => `${s.runtime}:${s.scope}:${s.plugin ?? ""}:${s.name}`;

export function ResourcesSettings() {
	const store = useStore();
	const workspaces = useSettingsWorkspaces();
	const version = useAppState((s) => s.agentConfigVersion + s.extensionsVersion);
	const info = useAppState((s) => s.nodes[s.settingsNode]?.hostInfo);
	const runtimes = resourceRuntimes(Boolean(hostSpeaksMinor(info, 86)));
	const [selectedRuntime, setRuntime] = useState<ResourceRuntime>("pi");
	const runtime = runtimes.includes(selectedRuntime) ? selectedRuntime : "pi";
	const [selectedTab, setTab] = useState<ResourceTab>("skills");
	const [workspaceId, setWorkspaceId] = useState("");
	const [skills, setSkills] = useState<SkillInfo[]>([]);
	const [servers, setServers] = useState<McpServerInfo[]>([]);
	const [plugins, setPlugins] = useState<PluginInfo[]>([]);
	const [errors, setErrors] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(false);
	const [query, setQuery] = useState("");
	const [tests, setTests] = useState<Record<string, McpTestResult>>({});
	const [skillEditor, setSkillEditor] = useState<{ doc?: SkillDocument }>();
	const [mcpEditor, setMcpEditor] = useState<{ server?: McpServerInfo }>();
	const [importing, setImporting] = useState(false);
	const [deleting, setDeleting] = useState<SkillInfo | McpServerInfo>();
	const [installId, setInstallId] = useState<string>();
	const [uninstalling, setUninstalling] = useState<PluginInfo>();
	const [keepPluginData, setKeepPluginData] = useState(false);
	const target = { runtime, ...(workspaceId ? { workspaceId } : {}) };
	const supported = hostSpeaksMinor(info, 38);
	const {
		supported: pluginsSupported,
		install: installSupported,
		uninstall: uninstallSupported,
	} = pluginActions(runtime, info?.protocolVersion, workspaceId);
	const tab: ResourceTab = selectedTab === "plugins" && !pluginsSupported ? "skills" : selectedTab;
	const tabs: ResourceTab[] = pluginsSupported ? ["skills", "mcp", "plugins"] : ["skills", "mcp"];
	const loadId = useRef(0);

	useEffect(() => {
		if (workspaceId && !workspaces.some((w) => w.id === workspaceId)) setWorkspaceId("");
	}, [workspaceId, workspaces]);
	const load = useCallback(async () => {
		const id = ++loadId.current;
		if (!supported) return;
		setLoading(true);
		// Errors of the previous agent or tab must not stay up while this list loads.
		setErrors([]);
		try {
			const result = await store.resourceRequest(LIST_METHOD[tab], {
				runtime,
				...(workspaceId ? { workspaceId } : {}),
			});
			if (id !== loadId.current) return;
			if (tab === "skills") setSkills(result.items as SkillInfo[]);
			else if (tab === "mcp") setServers(result.items as McpServerInfo[]);
			else setPlugins(result.items as PluginInfo[]);
			setErrors(result.errors);
		} catch (e) {
			if (id === loadId.current) {
				setSkills([]);
				setServers([]);
				setPlugins([]);
				setErrors([errorText(e)]);
			}
		} finally {
			if (id === loadId.current) setLoading(false);
		}
	}, [store, runtime, workspaceId, tab, supported]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload when another client changes resources
	useEffect(() => {
		void load();
		return () => {
			loadId.current++;
		};
	}, [load, version]);

	const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
		if (busy) return false;
		setBusy(true);
		try {
			await fn();
			await load();
			return true;
		} catch (e) {
			store.toast("error", errorText(e));
			return false;
		} finally {
			setBusy(false);
		}
	};
	const q = query.trim().toLowerCase();
	const installPlugin = () => {
		const id = installId?.trim();
		if (!id || !installSupported || !CodexPluginIdSchema.safeParse(id).success) return;
		void run(async () => {
			await store.resourceRequest("plugins.install", { runtime: "codex", id });
			store.toast("info", `已安装 ${id}`);
			setInstallId(undefined);
		});
	};
	const matches = (s: SkillInfo | McpServerInfo | PluginInfo) =>
		`${s.name} ${s.path} ${"description" in s ? s.description : ""} ${"id" in s ? s.id : ""}`.toLowerCase().includes(q);
	const shownCount = (tab === "skills" ? skills : tab === "mcp" ? servers : plugins).filter(matches).length;
	const scopes = [
		{ value: "user" as const, label: "全局（所有工作区）" },
		...(workspaceId
			? [
					{ value: "project" as const, label: "项目（当前工作区）" },
					...(runtime === "claude-code" && tab === "mcp"
						? [{ value: "local" as const, label: "本地（当前项目，不共享）" }]
						: []),
				]
			: []),
	];

	if (!supported)
		return (
			<p className="settings-intro">统一 Skills 与 MCP 管理需要协议 1.38 或更高，请先更新这台电脑上的 Pier Host。</p>
		);
	return (
		<>
			<p className="settings-intro">选择 Agent 查看全局和工作区资源。Claude Code 和 Codex 还支持插件管理。</p>
			<div className="segmented extension-tabs" role="tablist" aria-label="Agent">
				{runtimes.map((r) => (
					<button
						type="button"
						role="tab"
						aria-selected={r === runtime}
						className={r === runtime ? "active" : ""}
						key={r}
						disabled={busy}
						onClick={() => {
							setRuntime(r);
							setTests({});
						}}
					>
						{RESOURCE_RUNTIME_LABEL[r]}
					</button>
				))}
			</div>
			<SettingsCard>
				<SettingRow title="查看范围" description="选择工作区后同时显示全局与项目资源。">
					<Select
						value={workspaceId}
						onChange={setWorkspaceId}
						disabled={busy}
						options={[
							{ value: "", label: "仅全局" },
							...workspaces.map((w) => ({ value: w.id, label: `全局 + ${w.name}` })),
						]}
					/>
					<button type="button" className="ghost" disabled={busy || loading} onClick={() => void load()}>
						<IconRefresh size={14} />
						刷新
					</button>
				</SettingRow>
			</SettingsCard>
			<div className="resource-toolbar">
				<div className="segmented" role="tablist" aria-label="资源类型">
					{tabs.map((t) => (
						<button
							type="button"
							role="tab"
							aria-selected={tab === t}
							className={tab === t ? "active" : ""}
							key={t}
							disabled={busy}
							onClick={() => setTab(t)}
						>
							{TAB_LABEL[t]}
						</button>
					))}
				</div>
				{tab === "plugins" ? (
					installSupported ? (
						<button type="button" className="primary" disabled={busy} onClick={() => setInstallId("")}>
							<IconPlus size={14} />
							安装插件
						</button>
					) : null
				) : (
					<button
						type="button"
						className="primary"
						disabled={busy}
						onClick={() => (tab === "skills" ? setSkillEditor({}) : setMcpEditor({}))}
					>
						<IconPlus size={14} />
						{tab === "skills" ? "新建技能" : "添加服务器"}
					</button>
				)}
				{tab === "skills" ? (
					<button type="button" disabled={busy} onClick={() => setImporting(true)}>
						<IconDownload size={14} />
						导入技能
					</button>
				) : null}
			</div>
			<p className="muted small">
				{tab === "plugins"
					? pluginHint(runtime, workspaceId)
					: runtime === "pi"
						? "修改后空闲的 pi 会话会重新加载，运行中的会话完成后执行 /reload。"
						: "修改后请新建或重新打开该 Agent 的会话。"}
				{runtime === "codex" && !pluginsSupported
					? " 管理 Codex 插件需要更新目标电脑的 Pier Host 至协议 1.104 或更高。"
					: null}
				{tab === "skills" && runtime === "claude-code" ? " 停用技能通过 Claude Code 的技能权限规则生效。" : ""}
				{tab === "skills" && pluginsSupported ? " 插件技能以「插件名:技能名」列出，可以查看和单独启停。" : ""}
				{tab === "mcp" ? " 连接测试会在这台电脑上连接服务器，stdio 类型会启动配置的程序。" : ""}
				{tab === "mcp" && pluginsSupported ? " 插件提供的服务器随插件启用或停用。" : ""}
			</p>
			<div className="provider-search extension-search">
				<IconSearch size={14} />
				<input
					placeholder={tab === "plugins" ? "搜索插件名称、市场或路径" : "搜索名称或路径"}
					value={query}
					onChange={(e) => setQuery(e.target.value)}
				/>
			</div>
			{errors.map((e) => (
				<div className="banner error" key={e}>
					{e}
				</div>
			))}
			{loading ? (
				<div className="settings-empty">
					<IconLoader size={16} className="spin" />
					正在读取…
				</div>
			) : (
				<SettingsGroup>
					<SettingsCard>
						{tab === "skills"
							? skills.filter(matches).map((skill) => (
									<div className="provider-row" key={skill.path}>
										<div className="provider-main">
											<div className="provider-name">
												{skill.name}
												<span className="mini-tag">{RESOURCE_SCOPE_LABEL[skill.scope]}</span>
												{skill.plugin ? (
													<span className="mini-tag" title={`来自插件 ${skill.plugin}`}>
														插件
													</span>
												) : null}
												{skill.shared ? <span className="mini-tag">共享目录</span> : null}
												{!skill.enabled ? <span className="mini-tag warn">已停用</span> : null}
											</div>
											<div className="muted small">{skill.description}</div>
											<div className="muted small mono resource-path">{skill.path}</div>
										</div>
										<div className="row-actions">
											<button
												type="button"
												className="ghost"
												disabled={busy}
												onClick={() =>
													void run(async () => {
														const doc = await store.resourceRequest("skills.read", { ...target, path: skill.path });
														setSkillEditor({ doc });
													})
												}
											>
												<IconPencil size={14} />
												{skill.editable ? "编辑" : "查看"}
											</button>
											{skill.deletable ? (
												<button
													type="button"
													className="ghost icon"
													title="删除技能"
													disabled={busy}
													onClick={() => setDeleting(skill)}
												>
													<IconTrash size={14} />
												</button>
											) : null}
											<Switch
												checked={skill.enabled}
												disabled={busy}
												label={skill.enabled ? `停用 ${skill.name}` : `启用 ${skill.name}`}
												onChange={(enabled) =>
													void run(() =>
														store.resourceRequest("skills.setEnabled", { ...target, path: skill.path, enabled }),
													)
												}
											/>
										</div>
									</div>
								))
							: tab === "mcp"
								? servers.filter(matches).map((server) => (
										<div className="provider-row" key={serverKey(server)}>
											<div className="provider-main">
												<div className="provider-name">
													{server.name}
													<span className="mini-tag">{RESOURCE_SCOPE_LABEL[server.scope]}</span>
													{server.plugin ? (
														<span className="mini-tag" title={`来自插件 ${server.plugin}`}>
															插件
														</span>
													) : null}
													<span className={`mini-tag${server.enabled ? "" : " warn"}`}>
														{server.enabled ? "已配置" : "已停用"}
													</span>
												</div>
												<div className="muted small">
													{server.config.command ? "stdio" : server.config.type === "sse" ? "SSE" : "HTTP"}
												</div>
												<div className="muted small mono resource-path">{server.path}</div>
												{tests[serverKey(server)] ? (
													<div className={`small ${tests[serverKey(server)]?.ok ? "muted" : "error-text"}`}>
														{tests[serverKey(server)]?.message}
													</div>
												) : null}
											</div>
											{server.plugin ? (
												<div className="row-actions">
													<span className="muted small">随插件启用或停用</span>
												</div>
											) : (
												<div className="row-actions">
													<button
														type="button"
														disabled={busy}
														onClick={() =>
															void run(async () => {
																const result = await store.resourceRequest("mcp.test", {
																	...target,
																	scope: server.scope,
																	name: server.name,
																});
																setTests((old) => ({ ...old, [serverKey(server)]: result }));
															})
														}
													>
														测试连接
													</button>
													<button
														type="button"
														className="ghost"
														disabled={busy}
														onClick={() => setMcpEditor({ server })}
													>
														<IconPencil size={14} />
														编辑
													</button>
													<button
														type="button"
														className="ghost icon"
														title="删除服务器"
														disabled={busy}
														onClick={() => setDeleting(server)}
													>
														<IconTrash size={14} />
													</button>
													<Switch
														checked={server.enabled}
														disabled={busy}
														label={server.enabled ? `停用 ${server.name}` : `启用 ${server.name}`}
														onChange={(enabled) =>
															void run(async () => {
																await store.resourceRequest("mcp.setEnabled", {
																	...target,
																	scope: server.scope,
																	name: server.name,
																	enabled,
																	expectedRevision: server.revision,
																});
																setTests({});
															})
														}
													/>
												</div>
											)}
										</div>
									))
								: plugins.filter(matches).map((plugin) => (
										<div className="provider-row" key={plugin.id}>
											<div className="provider-main">
												<div className="provider-name">
													{plugin.name}
													{plugin.version ? <span className="mini-tag">{plugin.version}</span> : null}
													<span className="mini-tag">{RESOURCE_SCOPE_LABEL[plugin.scope]}</span>
													{plugin.marketplace ? (
														<span className="mini-tag" title="插件市场">
															{plugin.marketplace}
														</span>
													) : null}
													{plugin.readOnlyReason ? <span className="mini-tag">{plugin.readOnlyReason}</span> : null}
													{!plugin.enabled ? <span className="mini-tag warn">已停用</span> : null}
												</div>
												{plugin.description ? <div className="muted small">{plugin.description}</div> : null}
												<div className="muted small">
													{pluginContentsLabel(plugin)}
													{plugin.author ? ` · 作者 ${plugin.author}` : ""}
												</div>
												<div className="muted small mono resource-path">{plugin.path}</div>
											</div>
											<div className="row-actions">
												{uninstallSupported && !plugin.readOnlyReason ? (
													<button
														type="button"
														className="ghost icon"
														title={`卸载 ${plugin.name}`}
														aria-label={`卸载 ${plugin.name}`}
														disabled={busy}
														onClick={() => {
															setKeepPluginData(false);
															setUninstalling(plugin);
														}}
													>
														<IconTrash size={14} />
													</button>
												) : null}
												<Switch
													checked={plugin.enabled}
													disabled={busy || Boolean(plugin.readOnlyReason)}
													label={plugin.enabled ? `停用 ${plugin.name}` : `启用 ${plugin.name}`}
													onChange={(enabled) =>
														void run(() =>
															store.resourceRequest("plugins.setEnabled", { ...target, id: plugin.id, enabled }),
														)
													}
												/>
											</div>
										</div>
									))}
						{!shownCount ? (
							<div className="settings-empty">
								{q
									? "没有匹配的资源"
									: tab === "plugins"
										? `还没有安装 ${RESOURCE_RUNTIME_LABEL[runtime]} 插件`
										: `还没有${tab === "skills" ? "技能" : "MCP 服务器"}`}
							</div>
						) : null}
					</SettingsCard>
				</SettingsGroup>
			)}
			{skillEditor ? (
				<SkillEditor
					doc={skillEditor.doc}
					scopes={scopes.filter((s) => s.value !== "local")}
					busy={busy}
					onClose={() => !busy && setSkillEditor(undefined)}
					onSave={(name, scope, text) =>
						run(async () => {
							const doc = skillEditor.doc;
							await store.resourceRequest("skills.save", {
								...target,
								scope,
								name,
								text,
								...(doc ? { path: doc.skill.path, expectedRevision: doc.revision } : {}),
							});
							setSkillEditor(undefined);
						})
					}
				/>
			) : null}
			{importing ? (
				<ImportSkill
					scopes={scopes.filter((s) => s.value !== "local")}
					busy={busy}
					onClose={() => !busy && setImporting(false)}
					onSave={(sourcePath, scope) =>
						run(async () => {
							await store.resourceRequest("skills.import", { ...target, scope, sourcePath });
							setImporting(false);
						})
					}
				/>
			) : null}
			{mcpEditor ? (
				<McpEditor
					runtime={runtime}
					server={mcpEditor.server}
					scopes={scopes}
					busy={busy}
					onClose={() => !busy && setMcpEditor(undefined)}
					onSave={(draft, scope) =>
						run(async () => {
							const config = mcpConfig(draft, runtime) as MethodParams<"mcp.save">["config"];
							await store.resourceRequest("mcp.save", {
								...target,
								scope,
								name: draft.name,
								config,
								enabled: mcpEditor.server?.enabled ?? true,
								...(mcpEditor.server ? { expectedRevision: mcpEditor.server.revision } : { create: true }),
							});
							setTests({});
							setMcpEditor(undefined);
						})
					}
				/>
			) : null}
			{deleting ? (
				<Modal title={`删除 ${deleting.name}`} onClose={() => !busy && setDeleting(undefined)}>
					<p>{"config" in deleting ? "移除这个 MCP 服务器的配置。" : "技能目录及其脚本、资源将移入 Pier 回收站。"}</p>
					{"shared" in deleting && deleting.shared ? (
						<p>该技能位于共享目录，删除会影响读取同一目录的其他 Agent。</p>
					) : null}
					<p className="muted small mono resource-path">{deleting.path}</p>
					<div className="modal-actions">
						<button type="button" disabled={busy} onClick={() => setDeleting(undefined)}>
							取消
						</button>
						<button
							type="button"
							className="danger"
							disabled={busy}
							onClick={() =>
								void run(async () => {
									if ("config" in deleting)
										await store.resourceRequest("mcp.delete", {
											...target,
											scope: deleting.scope,
											name: deleting.name,
											expectedRevision: deleting.revision,
										});
									else {
										const doc = await store.resourceRequest("skills.read", { ...target, path: deleting.path });
										await store.resourceRequest("skills.delete", {
											...target,
											path: deleting.path,
											expectedRevision: doc.revision,
										});
									}
									setDeleting(undefined);
								})
							}
						>
							确认删除
						</button>
					</div>
				</Modal>
			) : null}
			{installId !== undefined ? (
				<Modal title="安装 Codex 插件" onClose={() => !busy && setInstallId(undefined)}>
					<form
						className="resource-form"
						onSubmit={(event) => {
							event.preventDefault();
							installPlugin();
						}}
					>
						<p className="muted small">{CODEX_INSTALL_HINT}</p>
						<label>
							插件 ID
							<input
								className="mono"
								value={installId}
								onChange={(e) => setInstallId(e.target.value)}
								placeholder="插件名@市场名"
								spellCheck={false}
								required
								disabled={busy}
							/>
						</label>
						<div className="modal-actions">
							<button type="button" disabled={busy} onClick={() => setInstallId(undefined)}>
								取消
							</button>
							<button
								type="submit"
								className="primary"
								disabled={busy || !CodexPluginIdSchema.safeParse(installId.trim()).success}
							>
								{busy ? "正在安装…" : "确认安装"}
							</button>
						</div>
					</form>
				</Modal>
			) : null}
			{uninstalling ? (
				<Modal title={`卸载 ${uninstalling.name}`} onClose={() => !busy && setUninstalling(undefined)}>
					{uninstalling.runtime === "codex" ? (
						<p>{CODEX_REMOVE_HINT}</p>
					) : (
						<p>
							将在这台电脑上运行 claude plugin uninstall，从{RESOURCE_SCOPE_LABEL[uninstalling.scope]}
							范围卸载这个插件：Claude Code 移除它的安装记录和启用设置，它的技能、命令、Agent、Hooks 与 MCP
							服务器不再加载。已打开的 Claude Code 会话需要重新打开。
						</p>
					)}
					<p className="muted small mono resource-path">{uninstalling.id}</p>
					{uninstalling.runtime === "claude-code" ? (
						<label className="resource-check">
							<input
								type="checkbox"
								checked={keepPluginData}
								disabled={busy}
								onChange={(e) => setKeepPluginData(e.target.checked)}
							/>
							保留插件数据（插件保存的设置和缓存，重新安装后可以继续使用）
						</label>
					) : null}
					<div className="modal-actions">
						<button type="button" disabled={busy} onClick={() => setUninstalling(undefined)}>
							取消
						</button>
						<button
							type="button"
							className="danger"
							disabled={busy}
							onClick={() =>
								void run(async () => {
									await store.resourceRequest("plugins.uninstall", {
										...target,
										id: uninstalling.id,
										...(uninstalling.runtime === "claude-code" ? { keepData: keepPluginData } : {}),
									});
									store.toast("info", `已卸载 ${uninstalling.name}`);
									setUninstalling(undefined);
								})
							}
						>
							{busy ? <IconLoader size={14} className="spin" /> : null}
							{busy ? "正在卸载…" : "确认卸载"}
						</button>
					</div>
				</Modal>
			) : null}
		</>
	);
}

type ScopeOption = { value: ResourceScope; label: string };
function SkillEditor({
	doc,
	scopes,
	busy,
	onClose,
	onSave,
}: {
	doc?: SkillDocument;
	scopes: ScopeOption[];
	busy: boolean;
	onClose: () => void;
	onSave: (name: string, scope: ResourceScope, text: string) => Promise<boolean>;
}) {
	const [name, setName] = useState(doc?.skill.name ?? "my-skill");
	const [scope, setScope] = useState<ResourceScope>(doc?.skill.scope ?? "user");
	const [text, setText] = useState(doc?.text ?? NEW_SKILL_TEXT);
	const readOnly = doc && !doc.skill.editable;
	return (
		<Modal title={doc ? `${readOnly ? "查看" : "编辑"}技能` : "新建技能"} wide onClose={onClose}>
			<form
				className="resource-form"
				onSubmit={(e) => {
					e.preventDefault();
					void onSave(name, scope, text);
				}}
			>
				{!doc ? (
					<>
						<label>
							技能目录名
							<input value={name} onChange={(e) => setName(e.target.value)} required disabled={busy} />
						</label>
						<div className="resource-field">
							<span>保存范围</span>
							<Select ariaLabel="保存范围" value={scope} options={scopes} onChange={setScope} disabled={busy} />
						</div>
					</>
				) : (
					<p className="muted small mono resource-path">{doc.skill.path}</p>
				)}
				<label>
					SKILL.md
					<textarea
						aria-label="SKILL.md"
						className="mono resource-code"
						value={text}
						onChange={(e) => setText(e.target.value)}
						readOnly={readOnly}
						disabled={busy}
						spellCheck={false}
					/>
				</label>
				<div className="modal-actions">
					<button type="button" disabled={busy} onClick={onClose}>
						关闭
					</button>
					{!readOnly ? (
						<button type="submit" className="primary" disabled={busy || !name.trim() || !text.trim()}>
							{busy ? "保存中…" : "保存"}
						</button>
					) : null}
				</div>
			</form>
		</Modal>
	);
}
function ImportSkill({
	scopes,
	busy,
	onClose,
	onSave,
}: {
	scopes: ScopeOption[];
	busy: boolean;
	onClose: () => void;
	onSave: (path: string, scope: ResourceScope) => Promise<boolean>;
}) {
	const [path, setPath] = useState("");
	const [scope, setScope] = useState<ResourceScope>("user");
	return (
		<Modal title="导入技能" onClose={onClose}>
			<form
				className="resource-form"
				onSubmit={(e) => {
					e.preventDefault();
					void onSave(path, scope);
				}}
			>
				<p className="muted small">复制这台电脑上的技能目录，包含 SKILL.md、脚本与资源。</p>
				<label>
					技能目录或 SKILL.md 路径
					<input
						className="mono"
						value={path}
						onChange={(e) => setPath(e.target.value)}
						placeholder="/path/to/my-skill"
						required
						disabled={busy}
					/>
				</label>
				<div className="resource-field">
					<span>保存范围</span>
					<Select ariaLabel="保存范围" value={scope} options={scopes} onChange={setScope} disabled={busy} />
				</div>
				<div className="modal-actions">
					<button type="button" disabled={busy} onClick={onClose}>
						取消
					</button>
					<button type="submit" className="primary" disabled={busy || !path.trim()}>
						导入
					</button>
				</div>
			</form>
		</Modal>
	);
}
function McpEditor({
	runtime,
	server,
	scopes,
	busy,
	onClose,
	onSave,
}: {
	runtime: ResourceRuntime;
	server?: McpServerInfo;
	scopes: ScopeOption[];
	busy: boolean;
	onClose: () => void;
	onSave: (draft: McpDraft, scope: ResourceScope) => Promise<boolean>;
}) {
	const [draft, setDraft] = useState(() => mcpDraft(server));
	const formId = useId();
	const [scope, setScope] = useState<ResourceScope>(server?.scope ?? "user");
	const field = (key: keyof McpDraft, label: string, multiline = false, placeholder?: string) => (
		<label key={key} htmlFor={`${formId}-${key}`}>
			{label}
			{multiline ? (
				<textarea
					id={`${formId}-${key}`}
					className="mono"
					value={draft[key]}
					placeholder={placeholder}
					rows={4}
					disabled={busy}
					onChange={(e) => setDraft((old) => ({ ...old, [key]: e.target.value }))}
					spellCheck={false}
				/>
			) : (
				<input
					id={`${formId}-${key}`}
					className="mono"
					value={draft[key]}
					placeholder={placeholder}
					disabled={busy || (key === "name" && Boolean(server))}
					onChange={(e) => setDraft((old) => ({ ...old, [key]: e.target.value }))}
				/>
			)}
		</label>
	);
	const submit = (e: FormEvent) => {
		e.preventDefault();
		void onSave(draft, scope);
	};
	return (
		<Modal title={server ? "编辑 MCP 服务器" : "添加 MCP 服务器"} wide onClose={onClose}>
			<form className="resource-form" onSubmit={submit}>
				{field("name", "服务器名称", false, "filesystem")}
				{!server ? (
					<div className="resource-field">
						<span>保存范围</span>
						<Select ariaLabel="保存范围" value={scope} options={scopes} onChange={setScope} disabled={busy} />
					</div>
				) : null}
				<div className="resource-field">
					<span>连接方式</span>
					<Select
						ariaLabel="连接方式"
						value={draft.transport}
						disabled={busy}
						onChange={(transport) => setDraft((old) => ({ ...old, transport }))}
						options={[
							...(server &&
							(runtime === "opencode" || (runtime === "pi" && server.scope === "project")) &&
							!server.config.command &&
							!server.config.url
								? [{ value: "inherit" as const, label: "继承同名服务器" }]
								: []),
							{ value: "stdio", label: "stdio（启动本地程序）" },
							{ value: "http", label: runtime === "opencode" ? "远程（HTTP / SSE）" : "Streamable HTTP" },
							...(runtime === "claude-code" ? [{ value: "sse" as const, label: "SSE" }] : []),
						]}
					/>
				</div>
				{draft.transport === "stdio" ? (
					<>
						{field("command", "启动命令", false, "npx")}
						{field("args", "参数（每行一个）", true, "-y\n@modelcontextprotocol/server-filesystem\n/path/to/workspace")}
						{field("env", "环境变量（JSON）", true)}
					</>
				) : draft.transport === "inherit" ? (
					<p className="muted small">
						{runtime === "opencode" ? "继承同名服务器的连接配置。" : "继承全局连接配置，仅修改启用状态与工具展示方式。"}
					</p>
				) : (
					<>
						{field("url", "服务器 URL", false, "https://example.com/mcp")}
						{field("headers", "请求头（JSON）", true)}
					</>
				)}
				<details>
					<summary>高级配置（JSON）</summary>
					{field("advanced", "其他选项，保存时保留", true)}
				</details>
				<div className="modal-actions">
					<button type="button" disabled={busy} onClick={onClose}>
						取消
					</button>
					<button type="submit" className="primary" disabled={busy || !draft.name.trim()}>
						{busy ? "保存中…" : "保存"}
					</button>
				</div>
			</form>
		</Modal>
	);
}
