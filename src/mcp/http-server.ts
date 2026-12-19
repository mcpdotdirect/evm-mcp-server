import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { redactSecrets } from "../core/rpc.js";
import { createServer } from "./server.js";
import { prepareStartup } from "./startup.js";
import { MODERN_PROTOCOL_VERSION, SERVER_INFO } from "./protocol.js";
import {
  buildAllowedHostnames,
  formatHostForUrl,
  isLoopbackHost,
  rawHeaderValues,
  resolveBindHost,
  validateRequestHeaders,
} from "./security.js";

/**
 * Stateless Streamable HTTP for local clients. Every POST to /mcp is answered by a fresh
 * server from the factory, so there are no sessions to track or expire. The transport has
 * no authentication, so it only binds to loopback: a non-loopback MCP_HOST or
 * MCP_ALLOWED_HOSTS entry stops the server at startup.
 */

/** Read-only tool calls carry small arguments; anything larger is answered 413. */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const PORT_TEXT = process.env.MCP_PORT?.trim() || "3001";
// Port 0 would bind a random port that no client is configured to reach.
if (!/^\d{1,5}$/.test(PORT_TEXT) || Number(PORT_TEXT) < 1 || Number(PORT_TEXT) > 65535) {
  fail(`Invalid MCP_PORT: ${JSON.stringify(PORT_TEXT)} is not a port number from 1 to 65535.`);
}
const PORT = Number(PORT_TEXT);
let HOST: string;
let ALLOWED_HOSTNAMES: Set<string>;
try {
  // Canonical and unbracketed, so Bun and Node bind the same interface and "[::1]" works on both.
  HOST = resolveBindHost(process.env.MCP_HOST);
  ALLOWED_HOSTNAMES = buildAllowedHostnames(HOST, process.env.MCP_ALLOWED_HOSTS);
} catch (error) {
  fail(`Invalid MCP_HOST or MCP_ALLOWED_HOSTS: ${error instanceof Error ? error.message : String(error)}`);
}
const nonLoopback = [HOST, ...ALLOWED_HOSTNAMES].filter((host) => !isLoopbackHost(host));
if (nonLoopback.length > 0) {
  fail(
    `Refusing to start: ${nonLoopback.join(", ")} is not a loopback address. ` +
      "The HTTP transport has no authentication and serves local clients only, so MCP_HOST and " +
      "MCP_ALLOWED_HOSTS must name loopback addresses (127.0.0.1, ::1, localhost)."
  );
}
const HOST_URL = `${formatHostForUrl(HOST)}:${PORT}`;

prepareStartup("HTTP");

const logError = (error: Error) => console.error(`MCP HTTP error: ${redactSecrets(String(error))}`);
const mcpHandler = createMcpHandler(() => createServer(), { onerror: logError, maxRequestBodySize: MAX_REQUEST_BODY_BYTES });
const handleMcp = toNodeHandler(mcpHandler, { onerror: logError, maxRequestBodySize: MAX_REQUEST_BODY_BYTES });

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Read rawHeaders rather than req.headers: both runtimes collapse duplicates there, in opposite ways.
  const reason = validateRequestHeaders(
    { host: rawHeaderValues(req.rawHeaders, "host"), origin: rawHeaderValues(req.rawHeaders, "origin") },
    ALLOWED_HOSTNAMES
  );
  if (reason) {
    console.error(`Rejected request from ${req.socket.remoteAddress}: ${reason}`);
    sendJson(res, 403, { jsonrpc: "2.0", error: { code: -32000, message: `Forbidden: ${reason}` }, id: null });
    return;
  }

  const path = (req.url ?? "/").split("?")[0];
  if (path === "/mcp") {
    await handleMcp(req, res);
    return;
  }
  if (path === "/health" && req.method === "GET") {
    sendJson(res, 200, { status: "ok" });
    return;
  }
  if (path === "/" && req.method === "GET") {
    sendJson(res, 200, {
      name: SERVER_INFO.name,
      version: SERVER_INFO.version,
      protocol: MODERN_PROTOCOL_VERSION,
      transport: "Streamable HTTP (stateless)",
      endpoints: { mcp: "/mcp", health: "/health" },
    });
    return;
  }
  sendJson(res, 404, { error: "Not found" });
}

const httpServer = createHttpServer((req, res) => {
  route(req, res).catch((error) => {
    logError(error instanceof Error ? error : new Error(String(error)));
    if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
    else res.end();
  });
});
httpServer.requestTimeout = 120_000;
httpServer.keepAliveTimeout = 65_000;

httpServer
  .listen(PORT, HOST, () => {
    console.error(`MCP endpoint: http://${HOST_URL}/mcp`);
    console.error(`Health check: http://${HOST_URL}/health`);
  })
  .on("error", (error: Error) => fail(`Server error: ${redactSecrets(String(error))}`));

async function shutdown(): Promise<void> {
  console.error("Shutting down server...");
  httpServer.close();
  httpServer.closeAllConnections();
  await mcpHandler.close().catch(logError);
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
