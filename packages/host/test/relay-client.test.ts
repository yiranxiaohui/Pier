import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type RelayAcceptResults, runRelayAcceptScenarios } from "./fixtures/relay-accept-scenarios.ts";

function expectScenarios(results: RelayAcceptResults): void {
	expect(results.accepts).toEqual(["gone", "slow"]);
	expect(results.incoming).toBe(0);
	const failures = results.logs.filter((line) => line.startsWith("relay: could not pick up a connection"));
	// Once per connection, however often the socket reports the failure.
	expect(failures).toHaveLength(2);
}

describe("relay client picking up connections", () => {
	it("logs connections it cannot pick up on Node (ws)", async () => {
		const results = await runRelayAcceptScenarios();
		expect(results.runtime).toBe("node");
		expectScenarios(results);
	});

	const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
	it.skipIf(bun.status !== 0)(
		"survives connections it cannot pick up on Bun (as in the Pier executable)",
		() => {
			// Bun's ws reported a failed pickup twice to a `once("error")` listener; the second report
			// had no listener and ended the Host with every agent it ran.
			const fixture = join(import.meta.dirname, "fixtures", "relay-accept.ts");
			const output = execFileSync("bun", [fixture], { encoding: "utf8", timeout: 60_000 });
			const results = JSON.parse(output.trim().split("\n").at(-1) ?? "") as RelayAcceptResults & {
				uncaught: string[];
			};
			expect(results.runtime).toBe("bun");
			expect(results.uncaught).toEqual([]);
			expectScenarios(results);
		},
		90_000,
	);
});
