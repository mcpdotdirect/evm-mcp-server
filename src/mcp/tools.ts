import type { McpServer } from "@modelcontextprotocol/server";
import { withRedaction } from "./redaction.js";
import { registerCoreTool } from "./register.js";
import { balancesTool } from "../core/tools/balances.js";
import { chainsTool } from "../core/tools/chains.js";
import { explainTxTool } from "../core/tools/explain-tx.js";
import { inspectTool } from "../core/tools/inspect.js";
import { prepareTool } from "../core/tools/prepare.js";
import { readTool } from "../core/tools/read.js";
import { sourceTool } from "../core/tools/source.js";
import { tokenTool } from "../core/tools/token.js";

/**
 * Registers every tool. Each lives in src/core/tools and answers in the 3.0 format through
 * registerCoreTool, on the redacting view of the server.
 *
 * No tool signs or sends: `prepare` hands an unsigned transaction to the human's wallet. Keys are never tool arguments. `inspect` and `balances` also take
 * ENS names, resolved on Ethereum mainnet.
 */
export function registerEVMTools(mcpServer: McpServer) {
  const server = withRedaction(mcpServer);
  for (const tool of [chainsTool, inspectTool, tokenTool, balancesTool, explainTxTool, readTool, sourceTool, prepareTool]) registerCoreTool(server, tool);
}
