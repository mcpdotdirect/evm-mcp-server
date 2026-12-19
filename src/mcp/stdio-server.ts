import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { redactedMessage, redactSecrets } from "../core/rpc.js";
import { verifySigner } from "../signing/startup.js";
import { createServer } from "./server.js";
import { prepareStartup } from "./startup.js";

/**
 * Serves MCP over stdio, negotiating 2026-07-28 or the 2025-11-25 revision per client. A remote
 * signer is checked before anything is served, and a failed check stops the server.
 */
export async function runStdioServer(): Promise<StdioServerHandle> {
  const signing = prepareStartup("stdio");
  try {
    await verifySigner(signing);
  } catch (error) {
    console.error(`Failed to start: ${redactedMessage(error)}`);
    process.exit(1);
  }
  return serveStdio(() => createServer({ signing }), {
    legacy: "serve",
    onerror: (error) => {
      console.error(`MCP stdio error: ${redactSecrets(String(error))}`);
    },
  });
}
