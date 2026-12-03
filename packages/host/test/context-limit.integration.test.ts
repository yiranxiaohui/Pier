import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { PierClient } from "@pier/client";
import type { SessionSnapshot, SessionSummary, WorkspaceInfo } from "@pier/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PiManagedSession } from "../src/pi/pi-session.ts";
import { Recorder, startTestHost, type TestHost } from "./helpers.ts";

describe("pi provider context windows", () => {
	let t: TestHost;
	let client: PierClient;
	let workspace: WorkspaceInfo;

	beforeEach(async () => {
		t = await startTestHost();
		client = await t.connect();
		workspace = (await client.request("workspace.add", { path: t.workspaceDir, policy: "auto" })).workspace;
	});
	afterEach(() => t.close());

	async function newSession(): Promise<{ session: SessionSummary; rec: Recorder }> {
		const { session } = await client.request("session.create", { workspaceId: workspace.id });
		const rec = new Recorder();
		await client.subscribe(session.id, rec.handler, { workspaceId: workspace.id });
		await rec.waitForType("session.snapshot");
		return { session, rec };
	}

	function piSession(id: string): PiManagedSession {
		return t.host.pool.require(id) as PiManagedSession;
	}

	it("shares the saved window with open and new sessions using the same provider model", async () => {
		const { session, rec } = await newSession();
		const { session: second } = await newSession();
		const { session: other } = await newSession();
		await client.request("model.set", { sessionId: other.id, provider: "faux", modelId: "faux-2" });
		const otherWindow = piSession(other.id).session.model?.contextWindow;

		const from = rec.mark();
		const { model } = await client.request("model.setContextWindow", {
			provider: "faux",
			modelId: "faux-1",
			contextWindow: 1_000_000,
		});
		expect(model.contextWindow).toBe(1_000_000);
		const event = await rec.waitForType("session.model", from);
		expect(event.event.contextInfo).toMatchObject({
			canSetModelWindow: true,
			contextWindow: 1_000_000,
			compactionThreshold: 1_000_000 - 16_384,
		});
		const { session: fresh } = await newSession();
		for (const id of [session.id, second.id, fresh.id]) {
			expect(piSession(id).session.model?.contextWindow).toBe(1_000_000);
			expect((await client.request("session.snapshot", { sessionId: id })).contextInfo).not.toHaveProperty(
				"contextLimit",
			);
		}
		expect(piSession(other.id).session.model?.contextWindow).toBe(otherWindow);
		const saved = JSON.parse(readFileSync(join(t.root, "agent", "models.json"), "utf8"));
		expect(saved.providers.faux.modelOverrides["faux-1"]).toEqual({ contextWindow: 1_000_000 });
		await expect(client.request("contextLimit.set", { sessionId: session.id, limit: 64_000 })).rejects.toMatchObject({
			code: "UNSUPPORTED",
		});
	});

	it("uses the edited provider window for automatic compaction", async () => {
		// The faux model counts four characters as a token: two turns of about 30k tokens each.
		const big = (label: string) => `${label} ${"lorem ipsum ".repeat(10_000)}`;
		const run = async (limit: number | null) => {
			const { session, rec } = await newSession();
			if (limit)
				await client.request("model.setContextWindow", { provider: "faux", modelId: "faux-1", contextWindow: limit });
			t.faux.setResponses([
				fauxAssistantMessage("first"),
				fauxAssistantMessage("second"),
				fauxAssistantMessage("## Goal\nSummary of the conversation"),
			]);
			for (const text of [big("one"), big("two")]) {
				const from = rec.mark();
				await client.request("session.prompt", { sessionId: session.id, text });
				await rec.waitForType("agent_settled", from);
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
			return { rec, snapshot: await client.request("session.snapshot", { sessionId: session.id }) };
		};

		const unlimited = await run(null);
		expect(unlimited.rec.types()).not.toContain("compaction_start");

		const limited = await run(64_000);
		const end = limited.rec.frames.find((f) => f.event.type === "compaction_end");
		expect(end?.event).toMatchObject({ reason: "threshold", aborted: false });
		const roles = (limited.snapshot as SessionSnapshot).messages.map((m) => (m as { role: string }).role);
		expect(roles).toContain("compactionSummary");
	});
});
