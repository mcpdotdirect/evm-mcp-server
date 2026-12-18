import { redactSecrets } from "./core/rpc.js";
import { runStdioServer } from "./mcp/stdio-server.js";

try {
  runStdioServer();
} catch (error) {
  console.error(`Error starting MCP server: ${redactSecrets(String(error))}`);
  process.exit(1);
}
