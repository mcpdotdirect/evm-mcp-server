import type { McpServer } from "@modelcontextprotocol/server";
import { withRedaction } from "./redaction.js";
import { registerCoreTool } from "./register.js";
import { registerSubmit } from "./submit.js";
import { toolDefinitions } from "../core/tools/index.js";
import type { SignerConfig } from "../signing/signer.js";

/**
 * Registers every tool. Each lives in src/core/tools and answers in the 3.0 format through
 * registerCoreTool, on the redacting view of the server.
 *
 * `prepare` hands an unsigned transaction to the human's wallet and nothing here signs it. The
 * one exception is `submit`, which exists only when a stdio server has a signer configured: it
 * signs and sends a transfer or approval from the server's own account after the signing policy
 * and the person allow it. Keys are never tool arguments. `inspect` and `balances` also take
 * ENS names, resolved on Ethereum mainnet.
 */
export function registerEVMTools(mcpServer: McpServer, options: { signing?: SignerConfig } = {}) {
  const server = withRedaction(mcpServer);
  for (const tool of toolDefinitions) registerCoreTool(server, tool);
  if (options.signing?.mode === "signing") registerSubmit(server, { signing: options.signing });
}
