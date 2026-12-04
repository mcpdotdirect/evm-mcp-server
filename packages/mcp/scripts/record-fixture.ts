/**
 * Records a tool fixture from a live RPC for packages/mcp/test/replay.test.ts.
 *
 *   bun packages/mcp/scripts/record-fixture.ts <name> <tool> '<json args>' "<description>"
 *
 * Uses the chain's configured RPC unless RECORD_RPC_URL is set. The fixture stores requests,
 * responses and the tool output, with every endpoint URL replaced by a placeholder. Pin a block
 * in the args where the tool takes one, so a re-record gives the same answer.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTransportProvider } from "@mcpdotdirect/evm-core/services/clients";
import { connectToolsClient, resultText, TOOL_FIXTURE_DIR } from "../test/helpers.js";
import { recordingProvider, type ToolFixture } from "@mcpdotdirect/evm-core/test/fixtures";

const [name, tool, argsJson = "{}", description = ""] = process.argv.slice(2);
if (!name || !tool) {
  console.error("usage: bun packages/mcp/scripts/record-fixture.ts <name> <tool> '<json args>' \"<description>\"");
  process.exit(2);
}

const { provider, calls, scrub } = recordingProvider(process.env.RECORD_RPC_URL);
setTransportProvider(provider);
const client = await connectToolsClient();
const args = JSON.parse(argsJson) as Record<string, unknown>;
const result = await client.callTool({ name: tool, arguments: args });

const fixture: ToolFixture = {
  description: description || `${tool} ${argsJson}`,
  recordedAt: new Date().toISOString().slice(0, 10),
  tool,
  args,
  calls,
  output: { isError: Boolean(result.isError), text: resultText(result) },
};
const path = join(TOOL_FIXTURE_DIR, `${name}.json`);
writeFileSync(path, `${scrub(JSON.stringify(fixture, null, 2))}\n`);
console.error(`wrote ${path}: ${calls.length} RPC calls, isError=${fixture.output.isError}`);
process.exit(0);
