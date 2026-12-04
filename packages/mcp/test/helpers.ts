import { request } from "node:http";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerEVMTools } from "../src/tools.js";

/** The mcp package directory, so spawned servers and builds do not depend on the cwd. */
export const PACKAGE_DIR = join(import.meta.dir, "..");
export const TOOL_FIXTURE_DIR = join(import.meta.dir, "fixtures/tools");

// anvil's well-known account #0. Throwaway test key, never funded on a live network.
export const ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const ANVIL_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
export const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";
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

export type Runtime = "bun" | "node";
export const RUNTIMES: Runtime[] = ["bun", "node"];

let nodeBundlePath: Promise<string> | undefined;

/**
 * Runs `bun run build:http` once per test run and returns build/http-server.js, the file
 * bin/cli.js starts for `npx @mcpdotdirect/evm-mcp-server --http`.
 */
export function nodeBundle(): Promise<string> {
  nodeBundlePath ??= (async () => {
    const build = Bun.spawn(["bun", "run", "build:http"], { cwd: PACKAGE_DIR, stdout: "ignore", stderr: "pipe" });
    if ((await build.exited) !== 0) {
      throw new Error(`bun run build:http failed:\n${await new Response(build.stderr).text()}`);
    }
    return join(PACKAGE_DIR, "build/http-server.js");
  })();
  return nodeBundlePath;
}

/** Spawns the HTTP server on a free port: the TypeScript source under Bun, or the built bundle under Node. */
async function spawnServer(env: Record<string, string>, runtime: Runtime) {
  const port = await freePort();
  const command = runtime === "bun" ? ["bun", "run", join(PACKAGE_DIR, "src/server/http-server.ts")] : ["node", await nodeBundle()];
  const proc = Bun.spawn(command, {
    env: { PATH: process.env.PATH ?? "", MCP_PORT: String(port), ...env },
    stdout: "ignore",
    stderr: "pipe",
  });
  return { port, proc };
}

/** Starts the HTTP server as a child process and waits until it is listening. */
export async function startHttpServer(env: Record<string, string> = {}, runtime: Runtime = "bun"): Promise<RunningServer> {
  const { port, proc } = await spawnServer(env, runtime);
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

/** Runs the HTTP server with a config that should make it refuse to start; returns its exit code and stderr. */
export async function startHttpServerExpectingExit(env: Record<string, string>, runtime: Runtime): Promise<{ code: number; logs: string }> {
  const { proc } = await spawnServer(env, runtime);
  const timer = setTimeout(() => proc.kill(), 15_000);
  const [code, logs] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  clearTimeout(timer);
  return { code, logs };
}

/**
 * Sends a hand-written HTTP/1.1 request over a raw socket and returns the status code. Used
 * for requests node:http will not produce, such as a repeated Host header.
 */
export function rawHttpStatus(port: number, head: string, address = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port });
    let data = "";
    socket.setTimeout(5_000, () => socket.destroy(new Error("raw request timed out")));
    socket.on("connect", () => socket.write(`${head.replace(/\n/g, "\r\n")}Connection: close\r\n\r\n`));
    socket.on("data", (chunk) => (data += chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      const status = /^HTTP\/1\.1 (\d{3})/.exec(data);
      status ? resolve(Number(status[1])) : reject(new Error(`no HTTP status in response: ${JSON.stringify(data.slice(0, 200))}`));
    });
  });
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
