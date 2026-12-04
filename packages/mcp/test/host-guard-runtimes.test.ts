/**
 * Host/Origin guard and MCP_HOST handling, run against both runtimes the package ships on:
 * the TypeScript source under Bun (`bun start:http`) and the bundle built for Node
 * (`node build/http-server.js`, built by `bun run build:http`, which `npx @mcpdotdirect/evm-mcp-server --http` runs).
 * The two collapse repeated headers differently, so every case must hold on both.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { rawHttpStatus, RUNTIMES, startHttpServer, startHttpServerExpectingExit, type RunningServer } from "./helpers.js";

async function ipv6LoopbackAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(0, "::1", () => srv.close(() => resolve(true)));
  });
}
const hasIPv6 = await ipv6LoopbackAvailable();

for (const runtime of RUNTIMES) {
  describe(`[${runtime}] Host and Origin guard`, () => {
    let server: RunningServer;
    let port: number;

    beforeAll(async () => {
      server = await startHttpServer({}, runtime);
      port = server.port;
    });

    afterAll(async () => {
      await server.stop();
    });

    const get = (headers: string) => rawHttpStatus(port, `GET /health HTTP/1.1\n${headers}`);

    test("accepts a single localhost Host, with or without a localhost Origin", async () => {
      expect(await get(`Host: localhost:${port}\n`)).toBe(200);
      expect(await get(`Host: 127.0.0.1:${port}\n`)).toBe(200);
      expect(await get(`Host: [::1]:${port}\n`)).toBe(200);
      expect(await get(`Host: 127.0.0.1:${port}\nOrigin: http://localhost:5173\n`)).toBe(200);
    });

    test("rejects Host values a URL parser would read as localhost", async () => {
      for (const host of [
        `evil.com@localhost:${port}`,
        "localhost\\@evil.com",
        `localhost:${port}/evil`,
        `localhost:${port}?x`,
        `localhost:${port}#x`,
        "localhost:",
        "localhost:99999",
        `[::1%25lo0]:${port}`,
      ]) {
        expect(await get(`Host: ${host}\n`), host).toBe(403);
      }
    });

    test("rejects Origin values a URL parser would read as localhost", async () => {
      for (const origin of [
        "http://evil.com@localhost",
        "http://localhost\\@evil.com",
        "http://localhost/evil",
        "http://localhost/",
        "http://localhost?x",
        "http://localhost#x",
      ]) {
        expect(await get(`Host: 127.0.0.1:${port}\nOrigin: ${origin}\n`), origin).toBe(403);
      }
    });

    test("rejects a repeated Host header in either order", async () => {
      expect(await get(`Host: evil.com\nHost: localhost:${port}\n`)).toBe(403);
      expect(await get(`Host: localhost:${port}\nHost: evil.com\n`)).toBe(403);
      expect(await get(`Host: localhost:${port}\nHost: localhost:${port}\n`)).toBe(403);
    });

    test("rejects a repeated Origin header in either order", async () => {
      expect(await get(`Host: 127.0.0.1:${port}\nOrigin: https://evil.com\nOrigin: http://localhost:${port}\n`)).toBe(403);
      expect(await get(`Host: 127.0.0.1:${port}\nOrigin: http://localhost:${port}\nOrigin: https://evil.com\n`)).toBe(403);
    });

    test("header names are matched case-insensitively when counting", async () => {
      expect(await get(`Host: evil.com\nhOsT: localhost:${port}\n`)).toBe(403);
      expect(await get(`Host: 127.0.0.1:${port}\nOrigin: https://evil.com\nORIGIN: http://localhost\n`)).toBe(403);
    });

    test("the guard covers /mcp too", async () => {
      expect(await rawHttpStatus(port, `POST /mcp HTTP/1.1\nHost: evil.com\nHost: localhost:${port}\nContent-Length: 0\n`)).toBe(403);
      expect(await rawHttpStatus(port, `GET /mcp HTTP/1.1\nHost: evil.com@localhost:${port}\n`)).toBe(403);
      expect(await rawHttpStatus(port, `DELETE /mcp HTTP/1.1\nHost: evil.com@localhost:${port}\n`)).toBe(403);
      expect(await rawHttpStatus(port, `OPTIONS /mcp HTTP/1.1\nHost: evil.com@localhost:${port}\n`)).toBe(403);
    });
  });

  describe(`[${runtime}] MCP_HOST and MCP_ALLOWED_HOSTS`, () => {
    test.skipIf(!hasIPv6)("MCP_HOST=[::1] starts, binds IPv6 loopback and prints no warning", async () => {
      const server = await startHttpServer({ MCP_HOST: "[::1]" }, runtime);
      try {
        expect(server.logs()).toContain(`EVM MCP Server running at http://[::1]:${server.port}`);
        expect(server.logs()).not.toContain("WARNING: MCP_HOST");
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: [::1]:${server.port}\n`, "::1")).toBe(200);
      } finally {
        await server.stop();
      }
    });

    test.skipIf(!hasIPv6)("the long form of ::1 counts as loopback", async () => {
      const server = await startHttpServer({ MCP_HOST: "0:0:0:0:0:0:0:1" }, runtime);
      try {
        expect(server.logs()).toContain(`EVM MCP Server running at http://[::1]:${server.port}`);
        expect(server.logs()).not.toContain("WARNING: MCP_HOST");
      } finally {
        await server.stop();
      }
    });

    test("MCP_HOST=0 is recognised as a wildcard: warns and adds nothing to the allowlist", async () => {
      const server = await startHttpServer({ MCP_HOST: "0" }, runtime);
      try {
        expect(server.logs()).toContain("WARNING: MCP_HOST=0.0.0.0 exposes this server beyond localhost.");
        expect(server.logs()).toContain("Accepted Host/Origin hostnames: localhost, 127.0.0.1, ::1 (");
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: 0.0.0.0:${server.port}\n`)).toBe(403);
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: 0:${server.port}\n`)).toBe(403);
      } finally {
        await server.stop();
      }
    });

    test("MCP_ALLOWED_HOSTS entries are canonicalised, so a long-form IPv6 entry matches", async () => {
      const server = await startHttpServer({ MCP_ALLOWED_HOSTS: "2001:0DB8::2, Mcp.Internal, evm_mcp" }, runtime);
      try {
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: [2001:db8::2]:${server.port}\n`)).toBe(200);
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: [2001:0db8:0::2]:${server.port}\n`)).toBe(200);
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: mcp.internal\nOrigin: https://MCP.internal\n`)).toBe(200);
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: evm_mcp:${server.port}\n`)).toBe(200);
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: [2001:db8::3]:${server.port}\n`)).toBe(403);
      } finally {
        await server.stop();
      }
    });

    test("refuses to start when MCP_ALLOWED_HOSTS has a port or scheme", async () => {
      for (const entry of ["mcp.internal:3001", "http://mcp.internal"]) {
        const { code, logs } = await startHttpServerExpectingExit({ MCP_ALLOWED_HOSTS: entry }, runtime);
        expect(code, entry).toBe(1);
        expect(logs).toContain("Invalid MCP_HOST or MCP_ALLOWED_HOSTS");
      }
    });

    test("refuses to start when MCP_HOST is not a bare host or address", async () => {
      for (const host of ["127.999.999.999", "localhost:3001", "evil.com@127.0.0.1"]) {
        const { code, logs } = await startHttpServerExpectingExit({ MCP_HOST: host }, runtime);
        expect(code, host).toBe(1);
        expect(logs).toContain("Invalid MCP_HOST or MCP_ALLOWED_HOSTS");
      }
    });
  });
}
