import type { PierClient } from "@pier/client";
import {
	STUDIO_MODEL_LIMIT,
	type StudioModelOption,
	StudioModelQuerySchema,
	type StudioProvider,
	StudioProviderSchema,
} from "@pier/protocol";
import { useEffect, useRef, useState } from "react";
import { hostSpeaksMinor } from "../lib/settings-target.ts";
import { IconCheck, IconDownload, IconLoader, IconPlus, IconRefresh, IconTrash, IconX } from "./Icons.tsx";
import { Modal } from "./Modal.tsx";
import { Select } from "./Select.tsx";

interface ModelSettingsProps {
	client: PierClient;
	providers: StudioProvider[];
	selected?: string;
	providerName(provider: StudioProvider): string;
	onChange(providers: StudioProvider[], id: string): void;
	onClose(): void;
}

/** Only a newly typed key is held in this dialog. Never populate it from saved settings. */
export function ImageModels(props: ModelSettingsProps) {
	const [id, setId] = useState(props.selected ?? props.providers[0]?.id ?? "");
	const [busy, setBusy] = useState(false);
	const provider = props.providers.find((entry) => entry.id === id);
	return (
		<Modal
			title="图片模型设置"
			onClose={() => {
				if (!busy) props.onClose();
			}}
		>
			{props.providers.length ? (
				<div className="im-provider-picker">
					<Select
						ariaLabel="图片服务"
						value={id}
						disabled={busy}
						onChange={setId}
						options={[
							...props.providers.map((p) => ({ value: p.id, label: props.providerName(p) })),
							{ value: "", label: "新建服务" },
						]}
					/>
					<button type="button" onClick={() => setId("")} disabled={!id || busy}>
						<IconPlus size={14} />
						新增服务
					</button>
				</div>
			) : null}
			<ProviderForm key={id} {...props} provider={provider} busy={busy} setBusy={setBusy} />
		</Modal>
	);
}

type Probe =
	| { state: "loading" }
	| { state: "error"; message: string }
	| { state: "ready"; models: StudioModelOption[] };

function modelIds(text: string) {
	return [
		...new Set(
			text
				.split(/[,，\n]/)
				.map((id) => id.trim())
				.filter(Boolean),
		),
	];
}

const PAGE_SIZE = 100;

function ModelChoices({
	options,
	selected,
	onChange,
	onClose,
}: {
	options: StudioModelOption[];
	selected: string[];
	onChange(value: string): void;
	onClose(): void;
}) {
	const [query, setQuery] = useState("");
	const [limit, setLimit] = useState(PAGE_SIZE);
	const candidates = options.filter((model) => model.hint !== "unknown");
	const [all, setAll] = useState(!candidates.length);
	const search = query.trim().toLowerCase();
	const shown = search
		? options.filter((model) => model.id.toLowerCase().includes(search))
		: all
			? options
			: candidates;
	const full = selected.length >= STUDIO_MODEL_LIMIT;
	const panel = useRef<HTMLDivElement>(null);
	useEffect(() => {
		panel.current?.scrollIntoView({ block: "nearest" });
	}, []);
	return (
		<div className="im-discovery" ref={panel}>
			<div className="im-row">
				<div className="im-segments">
					<button
						type="button"
						disabled={!candidates.length}
						aria-pressed={!all && !search}
						onClick={() => {
							setAll(false);
							setQuery("");
							setLimit(PAGE_SIZE);
						}}
					>
						图片候选 {candidates.length}
					</button>
					<button
						type="button"
						aria-pressed={all || !!search}
						onClick={() => {
							setAll(true);
							setQuery("");
							setLimit(PAGE_SIZE);
						}}
					>
						全部 {options.length}
					</button>
				</div>
				<button
					type="button"
					className="ghost icon im-end"
					aria-label="收起模型列表"
					title="收起模型列表"
					onClick={onClose}
				>
					<IconX size={15} />
				</button>
			</div>
			<input
				type="search"
				aria-label="搜索全部模型"
				placeholder="搜索全部模型 ID"
				spellCheck={false}
				value={query}
				onChange={(e) => {
					setQuery(e.target.value);
					setLimit(PAGE_SIZE);
				}}
				onKeyDown={(e) => {
					if (e.key === "Enter") e.preventDefault();
				}}
			/>
			<div className="im-discovery-list">
				{shown.length ? (
					shown.slice(0, limit).map(({ id, hint }) => {
						const checked = selected.includes(id);
						return (
							<button
								key={id}
								type="button"
								className="ghost"
								aria-pressed={checked}
								disabled={!checked && full}
								onClick={() =>
									onChange((checked ? selected.filter((value) => value !== id) : [...selected, id]).join("\n"))
								}
							>
								{checked ? <IconCheck size={15} /> : <IconPlus size={15} />}
								<span className="im-model-name" title={id}>
									{id}
								</span>
								{hint !== "unknown" ? <small>{hint === "declared" ? "接口标注" : "名称匹配"}</small> : null}
							</button>
						);
					})
				) : (
					<small>没有匹配的模型，可手动填写 ID。</small>
				)}
				{shown.length > limit ? (
					<button type="button" onClick={() => setLimit((value) => value + PAGE_SIZE)}>
						显示更多（剩余 {shown.length - limit} 个）
					</button>
				) : null}
			</div>
			<small>
				{full ? `最多可选 ${STUDIO_MODEL_LIMIT} 个模型。` : "点击模型可添加或移除，保存配置后生效。"}
				{!candidates.length ? "未识别到图片模型，请向服务商确认。" : "候选仅供参考，编辑能力以服务商为准。"}
			</small>
		</div>
	);
}

function ProviderForm({
	client,
	provider,
	onChange,
	onClose,
	busy,
	setBusy,
}: ModelSettingsProps & {
	provider?: StudioProvider;
	busy: boolean;
	setBusy(value: boolean): void;
}) {
	const [name, setName] = useState(provider?.name ?? "");
	const [base, setBase] = useState(provider?.baseUrl ?? "https://api.openai.com/v1");
	const [models, setModels] = useState(provider?.models.join("\n") ?? "");
	const [key, setKey] = useState("");
	const [clear, setClear] = useState(false);
	const [base64, setBase64] = useState(provider?.requestBase64 ?? false);
	const [error, setError] = useState("");
	const [probe, setProbe] = useState<Probe>();
	const [removing, setRemoving] = useState(false);
	const url = base
		.trim()
		.replace(/\/+$/, "")
		.replace(/\/(?:images\/(?:generations|edits)|models)$/, "");
	const sameAddress = provider?.baseUrl === url;

	const apiKey = clear ? "" : key.trim() || undefined;
	const selected = modelIds(models);
	const canFetch = hostSpeaksMinor(client.host, 90);

	async function discover() {
		const input = StudioModelQuerySchema.safeParse({ baseUrl: url, providerId: provider?.id, apiKey });
		if (!input.success) {
			setProbe({ state: "error", message: "请检查接口地址和 API Key，地址不能包含凭据或查询参数。" });
			return;
		}
		// Editing either credential invalidates even replies that arrive after the next lookup.
		const pending: Probe = { state: "loading" };
		setProbe(pending);
		try {
			const result = await client.request("imageStudio.listModels", input.data, { timeoutMs: 20_000 });
			setProbe((current) => (current === pending ? { state: "ready", models: result } : current));
		} catch (cause) {
			const message = cause instanceof Error ? cause.message : "获取模型失败，请重试或手动填写";
			setProbe((current) => (current === pending ? { state: "error", message } : current));
		}
	}

	async function save() {
		if (busy) return;
		setError("");
		setBusy(true);
		try {
			if (removing && provider) {
				onChange(await client.request("imageStudio.removeProvider", { id: provider.id }), "");
				return;
			}
			if (!selected.length || selected.length > STUDIO_MODEL_LIMIT)
				throw new Error(`请选择或填写 1 至 ${STUDIO_MODEL_LIMIT} 个模型 ID`);
			const id = provider?.id ?? crypto.randomUUID();
			let host = "";
			try {
				host = new URL(url).host;
			} catch {
				/* The settings schema will flag an invalid address. */
			}
			const input = StudioProviderSchema.safeParse({
				id,
				name: name.trim() || host,
				baseUrl: url,
				models: selected,
				apiKey,
				requestBase64: base64,
			});
			if (!input.success) throw new Error("请检查服务地址、模型 ID 和密钥。地址不能包含用户名、密码或查询参数。");
			onChange(await client.request("imageStudio.saveProvider", input.data), id);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "保存图片服务失败");
		} finally {
			setBusy(false);
		}
	}

	return (
		<form
			className="im-models"
			onSubmit={(event) => {
				event.preventDefault();
				void save();
			}}
		>
			{removing ? (
				<p>确定移除「{provider?.name}」及其密钥？已保存的图片会保留。</p>
			) : (
				<fieldset disabled={busy}>
					<label>
						服务名称
						<input
							value={name}
							maxLength={80}
							placeholder="默认使用服务的域名"
							onChange={(event) => setName(event.target.value)}
						/>
					</label>
					<label>
						接口地址（Base URL）
						<input
							type="url"
							required
							maxLength={2048}
							value={base}
							placeholder="https://api.openai.com/v1"
							onChange={(event) => {
								setProbe(undefined);
								setBase(event.target.value);
								setClear(false);
								setKey("");
							}}
						/>
						<small>使用 OpenAI 兼容接口，自动拼接 /images/generations 或 /images/edits。</small>
						{url.startsWith("http://") ? (
							<small className="im-warning">HTTP 会明文传输密钥和图片，请仅在可信网络中使用。</small>
						) : null}
					</label>
					<label>
						API Key
						<input
							type="password"
							maxLength={4096}
							autoComplete="new-password"
							value={key}
							disabled={clear}
							placeholder={sameAddress && provider?.hasApiKey ? "已保存，留空保留" : "无需认证的服务可留空"}
							onChange={(event) => {
								setProbe(undefined);
								setKey(event.target.value);
							}}
						/>
					</label>
					{provider?.hasApiKey ? (
						sameAddress ? (
							<label className="im-check">
								<input
									type="checkbox"
									checked={clear}
									onChange={(event) => {
										setProbe(undefined);
										setClear(event.target.checked);
									}}
								/>
								清除已保存的密钥
							</label>
						) : (
							<small className="im-warning">服务地址已变更，原密钥不会沿用。</small>
						)
					) : null}
					<div className="im-field">
						<div className="im-row">
							<label htmlFor="im-model-ids">图片模型 ID</label>
							<small>已选 {selected.length}</small>
							<button
								type="button"
								className="im-end"
								disabled={!canFetch || probe?.state === "loading"}
								onClick={() => void discover()}
								title="请求 Base URL 下的 /models，不会生成图片"
							>
								{probe?.state === "loading" ? (
									<IconLoader size={14} className="spin" />
								) : probe?.state === "ready" ? (
									<IconRefresh size={14} />
								) : (
									<IconDownload size={14} />
								)}
								{probe?.state === "loading" ? "获取中…" : probe?.state === "ready" ? "重新获取" : "获取模型"}
							</button>
						</div>
						{!canFetch ? <small>获取模型需更新本机 Host 至协议 1.90，仍可手动填写。</small> : null}
						{probe?.state === "error" ? (
							<div className="im-error" role="alert">
								{probe.message}
							</div>
						) : null}
						{probe?.state === "ready" ? (
							probe.models.length ? (
								<ModelChoices
									options={probe.models}
									selected={selected}
									onChange={setModels}
									onClose={() => setProbe(undefined)}
								/>
							) : (
								<small role="status">接口没有返回模型，请检查密钥权限或手动填写 ID。</small>
							)
						) : null}
						<textarea
							id="im-model-ids"
							required
							rows={2}
							spellCheck={false}
							value={models}
							placeholder="获取模型后勾选，或手动填写，例如 gpt-image-2"
							onChange={(event) => setModels(event.target.value)}
						/>
						<small>每行一个模型 ID，或用逗号分隔。AI 编辑需服务支持 /images/edits。</small>
					</div>
					<label className="im-check">
						<input type="checkbox" checked={base64} onChange={(event) => setBase64(event.target.checked)} />
						显式请求 Base64 返回（仅用于需要 response_format 的服务）
					</label>
					<small>密钥保存在本机 Host 的 image-studio.json。获取模型只查询 /models，不会发送提示词或图片。</small>
				</fieldset>
			)}
			{error ? (
				<p className="im-error" role="alert">
					{error}
				</p>
			) : null}
			<div className="modal-actions">
				{provider && !removing ? (
					<button type="button" className="ghost im-remove" disabled={busy} onClick={() => setRemoving(true)}>
						<IconTrash size={14} />
						移除服务
					</button>
				) : null}
				<button type="button" disabled={busy} onClick={() => (removing ? setRemoving(false) : onClose())}>
					取消
				</button>
				<button type="submit" disabled={busy} className={removing ? "danger" : "primary"}>
					{removing ? "确认移除" : "保存配置"}
				</button>
			</div>
		</form>
	);
}
