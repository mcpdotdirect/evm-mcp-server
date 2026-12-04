import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerEVMResources } from "./resources.js";
import { registerEVMTools } from "./tools.js";
import { registerEVMPrompts } from "./prompts.js";
import { getSupportedNetworks, loadChainRegistry } from "../core/chains.js";
import { redactSecrets, validateRpcOverrides } from "../core/rpc.js";

// Create and start the MCP server
async function startServer() {
  try {
    // Fail at startup, with the error's next step, if EVM_CHAINS_FILE or an EVM_RPC_<chainId> is broken
    loadChainRegistry();
    validateRpcOverrides();

    // Create a new MCP server instance with capabilities
    const server = new McpServer(
      {
        name: "evm-mcp-server",
        version: "2.0.0"
      },
      {
        capabilities: {
          tools: {
            listChanged: true
          },
          resources: {
            subscribe: false,
            listChanged: true
          },
          prompts: {
            listChanged: true
          }
        }
      }
    );

    // Register all resources, tools, and prompts
    registerEVMResources(server);
    registerEVMTools(server);
    registerEVMPrompts(server);

    // Log server information
    console.error(`EVM MCP Server v2.0.0 initialized`);
    console.error(`Protocol: MCP 2025-06-18`);
    console.error(`Supported networks: ${getSupportedNetworks().length} networks`);
    console.error("Server is ready to handle requests");

    return server;
  } catch (error) {
    console.error(`Failed to initialize server: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
    process.exit(1);
  }
}

// Export the server creation function
export default startServer;
