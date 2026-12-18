import type { McpServer } from "@modelcontextprotocol/server";
import { withRedaction } from "./redaction.js";
import { registerCoreTool } from "./register.js";
import { toolDefinitions } from "../core/tools/index.js";

/**
 * Registers every tool. Each lives in src/core/tools and answers in the 3.0 format through
 * registerCoreTool, on the redacting view of the server.
 *
 * No tool signs or sends: `prepare` hands an unsigned transaction to the human's wallet. Keys are never tool arguments. `inspect` and `balances` also take
 * ENS names, resolved on Ethereum mainnet.
 */
export function registerEVMTools(mcpServer: McpServer) {
  const server = withRedaction(mcpServer);
  for (const tool of toolDefinitions) registerCoreTool(server, tool);
}
