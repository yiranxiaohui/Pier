import type { ProxyNode, ProxyNodeTest } from "@pier/protocol";
import { useEffect, useRef, useState } from "react";
import { hostSpeaksMinor } from "../lib/settings-target.ts";
import { useAppState, useSettingsTarget, useStore } from "../lib/store.tsx";
import { IconActivity, IconLoader } from "./Icons.tsx";

type Result = ProxyNodeTest | { error: string } | "pending";
const regions = new Intl.DisplayNames("zh-CN", { type: "region" });

/** Share results between the account row and both node lists only while this Host's settings are open. */
export function useProxyNodeTests() {
	const store = useStore();
	const target = useSettingsTarget();
	const version = useAppState((s) => s.agentConfigVersion);
	const [results, setResults] = useState<Record<string, Result>>({});
	const [batch, setBatch] = useState<{ done: number; total: number; stopping: boolean }>();
	const active = useRef<AbortController | undefined>(undefined);

	// biome-ignore lint/correctness/useExhaustiveDependencies: a refreshed subscription can reuse the same node IDs.
	useEffect(() => {
		setResults({});
		setBatch(undefined);
		return () => {
			active.current?.abort();
			active.current = undefined;
		};
	}, [version, target.online]);

	async function run(nodes: ProxyNode[]) {
		if (!nodes.length || active.current) return;
		const job = new AbortController();
		active.current = job;
		setBatch({ done: 0, total: nodes.length, stopping: false });
		let next = 0;
		async function worker() {
			while (!job.signal.aborted) {
				const node = nodes[next++];
				if (!node) return;
				const { id } = node;
				setResults((prev) => ({ ...prev, [id]: "pending" }));
				const result = await store.testProxyNode(id).catch((e) => ({
					error: e instanceof Error ? e.message : "节点测试失败。",
				}));
				if (active.current !== job) return;
				setResults((prev) => ({ ...prev, [id]: result }));
				setBatch((prev) => prev && { ...prev, done: prev.done + 1 });
			}
		}
		await Promise.all(Array.from({ length: Math.min(3, nodes.length) }, worker));
		if (active.current === job) {
			active.current = undefined;
			setBatch(undefined);
		}
	}

	function stop() {
		active.current?.abort();
		setBatch((prev) => prev && { ...prev, stopping: true });
	}

	return { supported: hostSpeaksMinor(target.hostInfo, 101), results, batch, run, stop };
}

export type ProxyNodeTests = ReturnType<typeof useProxyNodeTests>;

export function ProxyNodeCheck({
	node,
	tests,
	disabled,
}: {
	node: ProxyNode;
	tests: ProxyNodeTests;
	disabled: boolean;
}) {
	const result = tests.results[node.id];
	const busy = result === "pending";
	const label = busy ? "测试中" : result ? "重测" : "测试节点";
	return (
		<span className="proxy-check">
			<button
				className="ghost"
				type="button"
				disabled={disabled || !!tests.batch}
				aria-label={`${label} · ${node.name}`}
				title="通过此节点访问 Cloudflare，检测 HTTPS 延迟和出口 IP"
				onClick={() => void tests.run([node])}
			>
				{busy ? <IconLoader className="spin" size={13} /> : <IconActivity size={13} />}
				{label}
			</button>
			<span role="status">
				{result && !busy ? (
					"error" in result ? (
						<span className="error">{result.error}</span>
					) : (
						<span title={`测试于 ${new Date(result.testedAt).toLocaleString()}`}>
							<strong>{result.latencyMs} ms</strong> · {regions.of(result.countryCode)} ({result.countryCode})
							<span className="mono">{result.ip}</span>
						</span>
					)
				) : null}
			</span>
		</span>
	);
}
