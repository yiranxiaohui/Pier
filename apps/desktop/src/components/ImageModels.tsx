import type { PierClient } from "@pier/client";
import { type StudioProvider, StudioProviderSchema } from "@pier/protocol";
import { useState } from "react";
import { IconPlus, IconTrash } from "./Icons.tsx";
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
	const [models, setModels] = useState(provider?.models.join("\n") ?? "gpt-image-2");
	const [key, setKey] = useState("");
	const [clear, setClear] = useState(false);
	const [base64, setBase64] = useState(provider?.requestBase64 ?? false);
	const [error, setError] = useState("");
	const [removing, setRemoving] = useState(false);
	const url = base
		.trim()
		.replace(/\/+$/, "")
		.replace(/\/images\/(generations|edits)$/, "");
	const sameAddress = provider?.baseUrl === url;

	async function save() {
		if (busy) return;
		setError("");
		setBusy(true);
		try {
			if (removing && provider) {
				onChange(await client.request("imageStudio.removeProvider", { id: provider.id }), "");
				return;
			}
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
				models: models
					.split(/[,，\n]/)
					.map((s) => s.trim())
					.filter(Boolean),
				apiKey: clear ? "" : key || undefined,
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
							onChange={(event) => setKey(event.target.value)}
						/>
					</label>
					{provider?.hasApiKey ? (
						sameAddress ? (
							<label className="im-check">
								<input type="checkbox" checked={clear} onChange={(event) => setClear(event.target.checked)} />
								清除已保存的密钥
							</label>
						) : (
							<small className="im-warning">服务地址已变更，原密钥不会沿用。</small>
						)
					) : null}
					<label>
						图片模型 ID
						<textarea
							required
							rows={2}
							spellCheck={false}
							value={models}
							placeholder="每行一个，或用逗号分隔"
							onChange={(event) => setModels(event.target.value)}
						/>
						<small>每行填写一个模型 ID，或用逗号分隔。AI 编辑需模型支持编辑接口。</small>
					</label>
					<label className="im-check">
						<input type="checkbox" checked={base64} onChange={(event) => setBase64(event.target.checked)} />
						显式请求 Base64 返回（仅用于需要 response_format 的服务）
					</label>
					<small>密钥保存在本机 Host 的 image-studio.json。只有点击生成或 AI 编辑时才会向此服务发送内容。</small>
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
