import { McpServer } from "@modelcontextprotocol/server";
import { registerEVMResources } from "./resources.js";
import { registerEVMTools } from "./tools.js";
import { registerEVMPrompts } from "./prompts.js";
import { SERVER_INFO, serverInstructions } from "./protocol.js";
import { confirmations } from "./request-state.js";
import type { SignerConfig } from "../signing/signer.js";

export interface ServerOptions {
  /** The signer configuration. Only a stdio server passes one; without it the server cannot sign and has no submit tool. */
  signing?: SignerConfig;
}

/**
 * Builds one MCP server with every tool, resource and prompt registered. The stdio entry and
 * the stateless HTTP handler both call it, the HTTP handler once per request. The stdio entry
 * passes the signer configuration; the HTTP handler never does, so HTTP never has `submit`.
 */
export function createServer(options: ServerOptions = {}): McpServer {
  const { signing } = options;
  const server = new McpServer(SERVER_INFO, {
    capabilities: {
      tools: { listChanged: false },
      resources: { listChanged: false, subscribe: false },
      prompts: { listChanged: false },
    },
    instructions: serverInstructions(signing?.mode === "signing"),
    // A requestState comes back through the client, so it is checked before any handler sees it.
    requestState: { verify: confirmations.codec.verify },
  });
  registerEVMResources(server);
  registerEVMTools(server, { signing });
  registerEVMPrompts(server);
  return server;
}
