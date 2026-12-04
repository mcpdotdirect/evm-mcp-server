import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import startServer from "./server.js";
import express, { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildAllowedHostnames, formatHostForUrl, hostOriginGuard, isLoopbackHost, resolveBindHost } from "./security.js";
import { isSigningEnabled } from "../core/signing.js";
import { redactSecrets } from "../core/rpc.js";

// Environment variables
const PORT = parseInt(process.env.MCP_PORT || "3001", 10);
let HOST: string;
let ALLOWED_HOSTNAMES: Set<string>;
try {
  // Canonical and unbracketed, so Bun and Node bind the same interface and "[::1]" works on both.
  HOST = resolveBindHost(process.env.MCP_HOST);
  ALLOWED_HOSTNAMES = buildAllowedHostnames(HOST, process.env.MCP_ALLOWED_HOSTS);
} catch (error) {
  console.error(`Invalid MCP_HOST or MCP_ALLOWED_HOSTS: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
const HOST_URL = `${formatHostForUrl(HOST)}:${PORT}`;

console.error(`Configured to listen on ${HOST_URL}`);

if (!isLoopbackHost(HOST)) {
  console.error([
    "",
    "!".repeat(78),
    `WARNING: MCP_HOST=${HOST} exposes this server beyond localhost.`,
    "The HTTP transport has NO authentication. Anyone who can reach this port can call every tool.",
    isSigningEnabled()
      ? "Signing is ENABLED, so they can sign messages and move funds from the configured wallet."
      : "Signing is disabled. If you enable it, they can also sign messages and move funds from the configured wallet.",
    "Never expose HTTP mode on a public or shared network. Put it behind an authenticating proxy instead.",
    `Accepted Host/Origin hostnames: ${Array.from(ALLOWED_HOSTNAMES).join(", ")} (extend with MCP_ALLOWED_HOSTS)`,
    "!".repeat(78),
    ""
  ].join("\n"));
}

// Setup Express
const app = express();
app.use(hostOriginGuard(ALLOWED_HOSTNAMES)); // Reject DNS-rebinding and cross-site requests
app.use(express.json({ limit: '10mb' })); // Prevent DoS attacks with huge payloads

// Track active transports by session ID with cleanup
const transports = new Map<string, StreamableHTTPServerTransport>();
const sessionTimestamps = new Map<string, number>();
const SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

// Cleanup stale sessions periodically
setInterval(() => {
  const now = Date.now();
  for (const [sessionId, timestamp] of sessionTimestamps.entries()) {
    if (now - timestamp > SESSION_TIMEOUT_MS) {
      console.error(`Cleaning up stale session: ${sessionId}`);
      const transport = transports.get(sessionId);
      if (transport) {
        transport.close().catch(err =>
          console.error(`Error closing stale session ${sessionId}: ${redactSecrets(String(err))}`)
        );
      }
      transports.delete(sessionId);
      sessionTimestamps.delete(sessionId);
    }
  }
}, 5 * 60 * 1000); // Check every 5 minutes

// Initialize the MCP server
let server: McpServer | null = null;
startServer().then(s => {
  server = s;
  console.error("MCP Server initialized successfully");
}).catch(error => {
  console.error(`Failed to initialize server: ${redactSecrets(String(error))}`);
  process.exit(1);
});

// Handle all MCP requests through POST /mcp
app.post("/mcp", async (req: Request, res: Response) => {
  console.error(`Received POST /mcp request from ${req.ip}`);

  if (!server) {
    console.error("Server not initialized yet");
    res.status(503).json({ error: "Server not initialized" });
    return;
  }

  // Check for existing session
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  let transport: StreamableHTTPServerTransport;

  if (sessionId && transports.has(sessionId)) {
    // Reuse existing transport for this session
    transport = transports.get(sessionId)!;
    sessionTimestamps.set(sessionId, Date.now()); // Update last activity
    console.error(`Reusing transport for session: ${sessionId}`);
  } else if (!sessionId) {
    // New session - create transport with session ID generator
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId) => {
        console.error(`Session initialized: ${newSessionId}`);
        transports.set(newSessionId, transport);
        sessionTimestamps.set(newSessionId, Date.now());
      },
      onsessionclosed: (closedSessionId) => {
        console.error(`Session closed: ${closedSessionId}`);
        transports.delete(closedSessionId);
        sessionTimestamps.delete(closedSessionId);
      }
    });

    // Connect the transport to the server
    try {
      await server.connect(transport);
    } catch (error) {
      console.error(`Error connecting transport: ${redactSecrets(String(error))}`);
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
      return;
    }
    console.error("New transport connected to server");
  } else {
    // Invalid session ID provided
    console.error(`Invalid session ID: ${sessionId}`);
    res.status(404).json({ error: "Session not found" });
    return;
  }

  // Handle the request
  try {
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error(`Error handling request: ${redactSecrets(String(error))}`);
    if (!res.headersSent) {
      res.status(500).json({ error: `Internal server error: ${redactSecrets(String(error))}` });
    }
  }
});

// Handle GET requests for SSE streams (server-to-client notifications)
app.get("/mcp", async (req: Request, res: Response) => {
  console.error(`Received GET /mcp request from ${req.ip}`);

  if (!server) {
    res.status(503).json({ error: "Server not initialized" });
    return;
  }

  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (!sessionId || !transports.has(sessionId)) {
    res.status(400).json({ error: "Invalid or missing session ID" });
    return;
  }

  const transport = transports.get(sessionId)!;

  try {
    await transport.handleRequest(req, res);
  } catch (error) {
    console.error(`Error handling SSE request: ${redactSecrets(String(error))}`);
    if (!res.headersSent) {
      res.status(500).json({ error: `Internal server error: ${redactSecrets(String(error))}` });
    }
  }
});

// Handle DELETE requests to close sessions
app.delete("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (!sessionId || !transports.has(sessionId)) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  const transport = transports.get(sessionId)!;

  try {
    await transport.handleRequest(req, res);
  } catch (error) {
    console.error(`Error closing session: ${redactSecrets(String(error))}`);
    if (!res.headersSent) {
      res.status(500).json({ error: `Internal server error: ${redactSecrets(String(error))}` });
    }
  }
});

// Health check endpoint
app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    server: server ? "initialized" : "initializing",
    activeSessions: transports.size
  });
});

// Root endpoint for basic info
app.get("/", (_req: Request, res: Response) => {
  res.status(200).json({
    name: "EVM MCP Server",
    version: "2.0.0",
    protocol: "MCP 2025-06-18",
    transport: "Streamable HTTP",
    endpoints: {
      mcp: "/mcp",
      health: "/health"
    },
    status: server ? "ready" : "initializing",
    activeSessions: transports.size
  });
});

// Handle process termination gracefully
process.on('SIGINT', async () => {
  console.error('Shutting down server...');

  // Close all active transports
  for (const [sessionId, transport] of transports) {
    console.error(`Closing transport for session: ${sessionId}`);
    await transport.close().catch(error => console.error(`Error closing session ${sessionId}: ${redactSecrets(String(error))}`));
  }
  transports.clear();

  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.error('Received SIGTERM, shutting down...');

  for (const [sessionId, transport] of transports) {
    console.error(`Closing transport for session: ${sessionId}`);
    await transport.close().catch(error => console.error(`Error closing session ${sessionId}: ${redactSecrets(String(error))}`));
  }
  transports.clear();

  process.exit(0);
});

// Start the HTTP server
const httpServer = app.listen(PORT, HOST, () => {
  console.error(`EVM MCP Server running at http://${HOST_URL}`);
  console.error(`MCP endpoint: http://${HOST_URL}/mcp`);
  console.error(`Health check: http://${HOST_URL}/health`);
  console.error(`Protocol: MCP 2025-06-18 (Streamable HTTP)`);
}).on('error', (err: Error) => {
  console.error(`Server error: ${redactSecrets(String(err))}`);
  process.exit(1);
});

// Set server timeout to prevent hanging connections
httpServer.timeout = 120000; // 2 minutes
httpServer.keepAliveTimeout = 65000; // 65 seconds
