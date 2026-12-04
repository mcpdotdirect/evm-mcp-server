import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import { httpRequest, openSession, startHttpServer, type RunningServer } from "./helpers.js";

function firstExternalIPv4(): string | undefined {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  return undefined;
}

describe("HTTP server defaults", () => {
  let server: RunningServer;

  beforeAll(async () => {
    server = await startHttpServer();
  });

  afterAll(async () => {
    await server.stop();
  });

  test("binds 127.0.0.1 and prints no exposure warning", () => {
    expect(server.logs()).toContain(`EVM MCP Server running at http://127.0.0.1:${server.port}`);
    expect(server.logs()).not.toContain("WARNING: MCP_HOST");
  });

  const lanAddress = firstExternalIPv4();
  test.skipIf(!lanAddress)("is not reachable on a non-loopback interface", async () => {
    await expect(httpRequest({ port: server.port, address: lanAddress, path: "/health" })).rejects.toThrow();
  });

  test("/health reports a count but no session ids", async () => {
    const sessionId = await openSession(server.port);
    const res = await httpRequest({ port: server.port, path: "/health" });
    expect(res.status).toBe(200);
    const health = JSON.parse(res.body);
    expect(health.activeSessions).toBeGreaterThanOrEqual(1);
    expect(health).not.toHaveProperty("sessionIds");
    expect(res.body).not.toContain(sessionId);
  });

  test("Host and Origin checks cover every route, not only /mcp", async () => {
    for (const path of ["/", "/health", "/mcp"]) {
      const res = await httpRequest({ port: server.port, path, headers: { Host: "attacker-rebind.com" } });
      expect(res.status, path).toBe(403);
    }
  });

  test("a localhost Origin is accepted", async () => {
    await expect(openSession(server.port, { Origin: "http://localhost:5173" })).resolves.toBeString();
  });
});

describe("HTTP server with an explicit non-loopback MCP_HOST", () => {
  test("logs a loud warning and still enforces the Host allowlist", async () => {
    const server = await startHttpServer({ MCP_HOST: "0.0.0.0" });
    try {
      expect(server.logs()).toContain("WARNING: MCP_HOST=0.0.0.0 exposes this server beyond localhost.");
      expect(server.logs()).toContain("Signing is disabled.");
      const rebound = await httpRequest({ port: server.port, path: "/health", headers: { Host: "attacker-rebind.com" } });
      expect(rebound.status).toBe(403);
    } finally {
      await server.stop();
    }
  });

  test("names enabled signing in the warning", async () => {
    const server = await startHttpServer({ MCP_HOST: "0.0.0.0", EVM_MCP_ENABLE_SIGNING: "1" });
    try {
      expect(server.logs()).toContain("Signing is ENABLED");
    } finally {
      await server.stop();
    }
  });
});
