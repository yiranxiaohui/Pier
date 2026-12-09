/**
 * Run under Bun by `relay-client.test.ts`: the relay client on Bun's `ws`, as in the Pier
 * executable. Prints the scenario results as one JSON line, with the errors that would have
 * ended the Pier process (an `error` event nobody listens to throws).
 */
import { runRelayAcceptScenarios } from "./relay-accept-scenarios.ts";

const uncaught: string[] = [];
process.on("uncaughtException", (error) => uncaught.push(String(error)));
const results = await runRelayAcceptScenarios();
console.log(JSON.stringify({ ...results, uncaught }));
process.exit(0);
