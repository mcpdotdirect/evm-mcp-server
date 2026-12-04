import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerEVMResources } from "./resources.js";
import { registerEVMTools } from "./tools.js";
import { registerEVMPrompts } from "./prompts.js";
import { getSupportedNetworks, loadChainRegistry } from "../core/chains.js";
import { isSigningEnabled, SIGNING_FLAG } from "../core/signing.js";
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
          },
          logging: {}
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
    console.error(isSigningEnabled()
      ? `WARNING: signing and sending tools are ENABLED (${SIGNING_FLAG} is set). Any client of this server can sign and send from the configured wallet.`
      : `Signing and sending tools are disabled. Set ${SIGNING_FLAG}=1 to enable them.`);
    console.error("Server is ready to handle requests");

    return server;
  } catch (error) {
    console.error(`Failed to initialize server: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
    process.exit(1);
  }
}

// Export the server creation function
export default startServer;
