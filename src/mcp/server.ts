import { McpServer } from "@modelcontextprotocol/server";
import { registerEVMResources } from "./resources.js";
import { registerEVMTools } from "./tools.js";
import { registerEVMPrompts } from "./prompts.js";
import { SERVER_INFO, SERVER_INSTRUCTIONS } from "./protocol.js";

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
  });
  registerEVMResources(server);
  registerEVMTools(server);
  registerEVMPrompts(server);
  return server;
}
