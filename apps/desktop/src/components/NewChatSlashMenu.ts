import { builtinCommands, type CommandList, loadArgumentOptions } from "@pier/chat-state";
import type { AgentRuntimeInfo } from "@pier/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { LOCAL_NODE, useAppState, useStore } from "../lib/store.tsx";
import { useSlashMenuState } from "./SlashMenu.tsx";

const NO_RUNTIMES: AgentRuntimeInfo[] = [];

/**
 * The agent runtimes of a workspace's computer, shared by the agent pickers (new chat and session
 * composers) and the new-chat slash menu.
 */
export function useAgentRuntimes(workspaceId: string | undefined): AgentRuntimeInfo[] {
	const store = useStore();
	const node = useAppState((s) => (workspaceId ? s.workspaceNodes[workspaceId] : undefined) ?? LOCAL_NODE);
	const online = useAppState((s) => s.nodes[node]?.connection === "open");
	const hostInfo = useAppState((s) => s.nodes[node]?.hostInfo);
	const installationVersion = useAppState((s) => s.agentConfigVersion);
	const request = useMemo(
		() => ({ workspaceId, online, hostInfo, installationVersion }),
		[workspaceId, online, hostInfo, installationVersion],
	);
	const [catalog, setCatalog] = useState<{ request: typeof request; runtimes: AgentRuntimeInfo[] }>();

	useEffect(() => {
		if (!request.workspaceId || !request.online) return;
		let live = true;
		store
			.listRuntimes(request.workspaceId)
			.then((runtimes) => {
				if (live) setCatalog({ request, runtimes });
			})
			.catch(() => {
				if (live) setCatalog({ request, runtimes: NO_RUNTIMES });
			});
		return () => {
			live = false;
		};
	}, [store, request]);

	// Never offer another computer's capabilities while its replacement is loading.
	return catalog?.request === request ? catalog.runtimes : NO_RUNTIMES;
}

/** Commands available before a session exists; host commands load in the session composer. */
export function useNewChatSlashMenu(
	workspaceId: string | undefined,
	text: string,
	runtimes: readonly AgentRuntimeInfo[] = NO_RUNTIMES,
) {
	const store = useStore();
	const node = useAppState((s) => (workspaceId ? s.workspaceNodes[workspaceId] : undefined) ?? LOCAL_NODE);
	const runtime = useAppState((s) => s.newChatRuntime[node] ?? "pi");
	const choice = useAppState((s) => s.newChatModel[node]);
	const capabilities = runtimes.find((entry) => entry.id === runtime && entry.available)?.capabilities;
	const list = useMemo<CommandList>(
		() => ({
			// There is no history to compact, fork or hand off on the new-chat screen.
			commands: workspaceId
				? builtinCommands(capabilities, runtime).filter(
						(command) => command.name !== "compact" && command.name !== "fork" && command.name !== "handoff",
					)
				: [],
			known: false,
		}),
		[workspaceId, runtime, capabilities],
	);
	const loadOptions = useCallback(
		async (command: string) => {
			if (!workspaceId) return [];
			const result = await store.listModels(workspaceId, runtime, true);
			return loadArgumentOptions(
				{
					chat: {
						model:
							result.models.find((m) => m.provider === choice?.model?.provider && m.id === choice.model.id) ??
							result.current,
						thinkingLevel: choice?.thinkingLevel ?? result.thinkingLevel ?? "medium",
						speed: choice?.speed,
						runState: "idle",
					},
					listModels: async () => result,
					forkPoints: async () => ({ points: [] }),
				},
				command,
			);
		},
		[store, workspaceId, runtime, choice],
	);
	const menu = useSlashMenuState(text, list, loadOptions);
	return {
		...menu,
		status: workspaceId ? (menu.status ?? "创建会话后可使用更多命令") : "请先选择一个工作区",
	};
}
