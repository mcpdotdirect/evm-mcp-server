/**
 * Regenerates one tool fixture's `output` by replaying its recorded RPC calls through the current
 * tool. No network, no block drift: the recorded calls stay as they are, only the golden output is
 * refreshed after an intentional format change.
 *
 *   bun scripts/regen-fixture.ts <fixture-name>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTransportProvider } from "../src/core/services/clients.js";
import { setExplorerFetch } from "../src/core/explorers.js";
import { connectToolsClient, resultText } from "../test/helpers.js";
import { replayFetch, replayProvider, TOOL_FIXTURE_DIR, type ToolFixture } from "../test/support/fixtures.js";

const name = process.argv[2];
if (!name) {
  console.error("usage: bun scripts/regen-fixture.ts <fixture-name>");
  process.exit(2);
}

delete process.env.ETHERSCAN_API_KEY;
const path = join(TOOL_FIXTURE_DIR, `${name}.json`);
const fixture = JSON.parse(readFileSync(path, "utf8")) as ToolFixture;

const replay = replayProvider(fixture.calls);
setTransportProvider(replay.provider);
const explorer = replayFetch(fixture.fetches);
setExplorerFetch(explorer.fetch);

const client = await connectToolsClient();
const result = await client.callTool({ name: fixture.tool, arguments: fixture.args });

fixture.output = {
  isError: Boolean(result.isError),
  text: resultText(result),
  ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
};

const unusedCalls = replay.unused();
const unusedFetches = explorer.unused();
if (unusedCalls.length || unusedFetches.length) {
  console.error(`warning: ${unusedCalls.length} unused calls, ${unusedFetches.length} unused fetches; the tool's reads changed, re-record instead`);
}

writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
console.error(`rewrote output of ${path}: isError=${fixture.output.isError}`);
process.exit(0);
