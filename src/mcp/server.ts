import { McpServer } from "@modelcontextprotocol/server";
import { registerEVMResources } from "./resources.js";
import { registerEVMTools } from "./tools.js";
import { registerEVMPrompts } from "./prompts.js";
import { SERVER_INFO, SERVER_INSTRUCTIONS } from "./protocol.js";
import { confirmations } from "./request-state.js";

/**
 * Builds one MCP server with every tool, resource and prompt registered. The stdio entry and
 * the stateless HTTP handler both call it, the HTTP handler once per request.
 */
export function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO, {
    capabilities: {
      tools: { listChanged: false },
      resources: { listChanged: false, subscribe: false },
      prompts: { listChanged: false },
    },
    instructions: SERVER_INSTRUCTIONS,
    // A requestState comes back through the client, so it is checked before any handler sees it.
    requestState: { verify: confirmations.codec.verify },
  });
  registerEVMResources(server);
  registerEVMTools(server);
  registerEVMPrompts(server);
  return server;
}
