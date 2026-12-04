import { request } from "node:http";
import { createServer } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerEVMTools } from "../src/core/tools.js";

// anvil's well-known account #0. Throwaway test key, never funded on a live network.
export const ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const ANVIL_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
export const ANVIL_ADDRESS_1 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

/** Connects an in-memory MCP client to a server with only the EVM tools registered. */
export async function connectToolsClient(): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerEVMTools(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

export function resultText(result: any): string {
  return (result.content ?? []).map((c: any) => c.text ?? "").join("\n");
}


export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export interface RunningServer {
  port: number;
  logs: () => string;
  stop: () => Promise<void>;
}

/** Starts src/server/http-server.ts as a child process and waits until it is listening. */
export async function startHttpServer(env: Record<string, string> = {}): Promise<RunningServer> {
  const port = await freePort();
  const proc = Bun.spawn(["bun", "run", "src/server/http-server.ts"], {
    env: { PATH: process.env.PATH ?? "", MCP_PORT: String(port), ...env },
    stdout: "ignore",
    stderr: "pipe",
  });
  let output = "";
  const reader = proc.stderr.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      output += decoder.decode(value);
    }
  })();
  const deadline = Date.now() + 15_000;
  while (!output.includes("MCP Server initialized successfully") || !output.includes("EVM MCP Server running at")) {
    if (proc.exitCode !== null || Date.now() > deadline) {
      proc.kill();
      throw new Error(`HTTP server did not start:\n${output}`);
    }
    await Bun.sleep(25);
  }
  return {
    port,
    logs: () => output,
    stop: async () => {
      proc.kill();
      await proc.exited;
      await pump.catch(() => {});
    },
  };
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Plain HTTP request with full control over the Host header (fetch rewrites it). */
export function httpRequest(opts: {
  port: number;
  method?: string;
  path?: string;
  address?: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<HttpResponse> {
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: opts.address ?? "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path ?? "/",
        headers: {
          Host: `127.0.0.1:${opts.port}`,
          ...(payload ? { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } : {}),
          ...opts.headers,
        },
        timeout: 5_000,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    if (payload) req.write(payload);
    req.end();
  });
}

/** Extracts the JSON-RPC message from a JSON or SSE response body. */
export function rpcMessage(body: string): any {
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice("data: ".length) : body);
}

export const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "attacker", version: "1" } },
};

/** Runs the MCP handshake over HTTP and returns the session id. */
export async function openSession(port: number, headers: Record<string, string> = {}): Promise<string> {
  const init = await httpRequest({ port, method: "POST", path: "/mcp", headers, body: INITIALIZE });
  const sessionId = init.headers["mcp-session-id"];
  if (init.status !== 200 || typeof sessionId !== "string") {
    throw new Error(`initialize failed: ${init.status} ${init.body}`);
  }
  await httpRequest({
    port, method: "POST", path: "/mcp",
    headers: { ...headers, "mcp-session-id": sessionId },
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  return sessionId;
}

export async function callToolOverHttp(port: number, sessionId: string, name: string, args: Record<string, unknown>) {
  const res = await httpRequest({
    port, method: "POST", path: "/mcp",
    headers: { "mcp-session-id": sessionId },
    body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
  });
  return rpcMessage(res.body);
}
