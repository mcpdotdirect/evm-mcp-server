import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import { connectHttpClient, httpRequest, INITIALIZE, postMcp, rpcMessage, startHttpServer, type RunningServer } from "./helpers.js";

function firstExternalIPv4(): string | undefined {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  return undefined;
}

describe("HTTP server and signer settings", () => {
  const key = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

  // HTTP never signs, so EVM_SIGNER is ignored with a notice and a bad key cannot stop the server.
  for (const [label, privateKey] of [["a valid key", key], ["a key that would be refused over stdio", "not a key"]] as const) {
    test(`ignores EVM_SIGNER=env with ${label} and still serves`, async () => {
      const server = await startHttpServer({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: privateKey });
      try {
        expect(server.logs()).toContain("HTTP mode never signs");
        expect(server.logs()).not.toContain("Signer: ");
        expect(server.logs()).not.toContain("Failed to start");
        expect(server.logs()).not.toContain(privateKey.slice(2, 20));
        const health = await httpRequest({ port: server.port, address: "127.0.0.1", path: "/health" });
        expect(health.status).toBe(200);
      } finally {
        await server.stop();
      }
    }, 30_000);
  }
});

describe("HTTP server defaults", () => {
  let server: RunningServer;

  beforeAll(async () => {
    server = await startHttpServer();
  });

  afterAll(async () => {
    await server.stop();
  });

  test("binds 127.0.0.1", () => {
    expect(server.logs()).toContain(`MCP endpoint: http://127.0.0.1:${server.port}/mcp`);
  });

  const lanAddress = firstExternalIPv4();
  test.skipIf(!lanAddress)("is not reachable on a non-loopback interface", async () => {
    await expect(httpRequest({ port: server.port, address: lanAddress, path: "/health" })).rejects.toThrow();
  });

  for (const era of ["modern", "legacy"] as const) {
    test(`an SDK client on the ${era} protocol lists and calls tools`, async () => {
      const client = await connectHttpClient(server.port, era);
      try {
        expect(client.getNegotiatedProtocolVersion()).toBe(era === "modern" ? "2026-07-28" : "2025-11-25");
        const { tools } = await client.listTools();
        expect(tools.length).toBe(8);
        const result = await client.callTool({ name: "chains", arguments: {} });
        expect(result.isError).toBeFalsy();
      } finally {
        await client.close();
      }
    });
  }

  test("serving is stateless: no session id is issued, and session operations are refused", async () => {
    const init = await postMcp(server.port, INITIALIZE);
    expect(init.status).toBe(200);
    expect(init.headers["mcp-session-id"]).toBeUndefined();
    const list = await postMcp(server.port, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(rpcMessage(list.body).result.tools.length).toBe(8);
    for (const method of ["GET", "DELETE"]) {
      expect((await httpRequest({ port: server.port, method, path: "/mcp" })).status, method).toBe(405);
    }
  });

  test("a body over 1 MiB is refused before it is parsed", async () => {
    const res = await postMcp(server.port, { jsonrpc: "2.0", id: 3, method: "tools/list", params: { pad: "x".repeat(1024 * 1024) } });
    expect(res.status).toBe(413);
  });

  test("/health answers ok", async () => {
    const res = await httpRequest({ port: server.port, path: "/health" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "ok" });
  });

  test("Host and Origin checks cover every route, not only /mcp", async () => {
    for (const path of ["/", "/health", "/mcp", "/unknown"]) {
      const res = await httpRequest({ port: server.port, path, headers: { Host: "attacker-rebind.com" } });
      expect(res.status, path).toBe(403);
    }
  });

  test("a localhost Origin is accepted", async () => {
    const res = await postMcp(server.port, INITIALIZE, { Origin: "http://localhost:5173" });
    expect(res.status).toBe(200);
  });
});
