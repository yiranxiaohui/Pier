/**
 * Run under Bun by `local-gateway.test.ts`: the local gateway on `Bun.serve`, as in the Pier
 * executable. Prints the scenario results as one JSON line.
 */
import { runGatewayScenarios } from "./local-gateway-scenarios.ts";

const results = await runGatewayScenarios();
console.log(JSON.stringify(results));
process.exit(0);
