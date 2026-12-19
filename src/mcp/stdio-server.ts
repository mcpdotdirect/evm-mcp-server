import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { redactSecrets } from "../core/rpc.js";
import { createServer } from "./server.js";
import { prepareStartup } from "./startup.js";

/** Serves MCP over stdio, negotiating 2026-07-28 or the 2025-11-25 revision per client. */
export function runStdioServer(): StdioServerHandle {
  const signing = prepareStartup("stdio");
  return serveStdio(() => createServer({ signing }), {
    legacy: "serve",
    onerror: (error) => {
      console.error(`MCP stdio error: ${redactSecrets(String(error))}`);
    },
  });
}
