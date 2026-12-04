/**
 * Records a tool fixture from a live RPC for test/replay.test.ts.
 *
 *   bun scripts/record-fixture.ts <name> <tool> '<json args>' "<description>"
 *
 * Uses the chain's configured RPC unless RECORD_RPC_URL is set. The fixture stores requests,
 * responses and the tool output, with every endpoint URL replaced by a placeholder. Pin a block
 * in the args where the tool takes one, so a re-record gives the same answer.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTransportProvider } from "../src/core/services/clients.js";
import { connectToolsClient, resultText } from "../test/helpers.js";
import { setExplorerFetch } from "../src/core/explorers.js";
import { recordingFetch, recordingProvider, TOOL_FIXTURE_DIR, type ToolFixture } from "../test/support/fixtures.js";

const [name, tool, argsJson = "{}", description = ""] = process.argv.slice(2);
if (!name || !tool) {
  console.error("usage: bun scripts/record-fixture.ts <name> <tool> '<json args>' \"<description>\"");
  process.exit(2);
}

// No explorer URL may carry a key into a fixture, so Etherscan is skipped while recording.
delete process.env.ETHERSCAN_API_KEY;
const { provider, calls, scrub } = recordingProvider(process.env.RECORD_RPC_URL);
setTransportProvider(provider);
const explorer = recordingFetch();
setExplorerFetch(explorer.fetch);
const client = await connectToolsClient();
const args = JSON.parse(argsJson) as Record<string, unknown>;
const result = await client.callTool({ name: tool, arguments: args });

const fixture: ToolFixture = {
  description: description || `${tool} ${argsJson}`,
  recordedAt: new Date().toISOString().slice(0, 10),
  tool,
  args,
  calls,
  ...(explorer.fetches.length ? { fetches: explorer.fetches } : {}),
  output: {
    isError: Boolean(result.isError),
    text: resultText(result),
    ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
  },
};
const path = join(TOOL_FIXTURE_DIR, `${name}.json`);
const text = scrub(JSON.stringify(fixture, null, 2));
if (/apikey=/i.test(text)) {
  console.error("refusing to write a fixture that contains an API key parameter");
  process.exit(1);
}
writeFileSync(path, `${text}\n`);
console.error(`wrote ${path}: ${calls.length} RPC calls, ${explorer.fetches.length} explorer fetches, isError=${fixture.output.isError}`);
process.exit(0);
