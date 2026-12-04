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
    test.skipIf(!hasIPv6)("MCP_HOST=[::1] starts and binds IPv6 loopback", async () => {
      const server = await startHttpServer({ MCP_HOST: "[::1]" }, runtime);
      try {
        expect(server.logs()).toContain(`MCP endpoint: http://[::1]:${server.port}/mcp`);
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: [::1]:${server.port}\n`, "::1")).toBe(200);
      } finally {
        await server.stop();
      }
    });

    test.skipIf(!hasIPv6)("the long form of ::1 counts as loopback", async () => {
      const server = await startHttpServer({ MCP_HOST: "0:0:0:0:0:0:0:1" }, runtime);
      try {
        expect(server.logs()).toContain(`MCP endpoint: http://[::1]:${server.port}/mcp`);
      } finally {
        await server.stop();
      }
    });

    test("a loopback MCP_ALLOWED_HOSTS entry is accepted, and only that one", async () => {
      const server = await startHttpServer({ MCP_ALLOWED_HOSTS: "127.0.0.2" }, runtime);
      try {
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: 127.0.0.2:${server.port}\n`)).toBe(200);
        expect(await rawHttpStatus(server.port, `GET /health HTTP/1.1\nHost: 127.0.0.3:${server.port}\n`)).toBe(403);
      } finally {
        await server.stop();
      }
    });

    test("refuses to start when MCP_HOST is a wildcard or not loopback", async () => {
      for (const host of ["0", "0.0.0.0", "::", "192.168.1.10", "mcp.internal"]) {
        const { code, logs } = await startHttpServerExpectingExit({ MCP_HOST: host }, runtime);
        expect(code, host).toBe(1);
        expect(logs, host).toContain("is not a loopback address");
      }
    });

    test("refuses to start when an MCP_ALLOWED_HOSTS entry is not loopback", async () => {
      for (const entry of ["mcp.internal", "2001:db8::2", "localhost, evil.example"]) {
        const { code, logs } = await startHttpServerExpectingExit({ MCP_ALLOWED_HOSTS: entry }, runtime);
        expect(code, entry).toBe(1);
        expect(logs, entry).toContain("is not a loopback address");
      }
    });

    test("refuses to start when MCP_ALLOWED_HOSTS has a port or scheme", async () => {
      for (const entry of ["localhost:3001", "http://localhost"]) {
        const { code, logs } = await startHttpServerExpectingExit({ MCP_ALLOWED_HOSTS: entry }, runtime);
        expect(code, entry).toBe(1);
        expect(logs).toContain("Invalid MCP_HOST or MCP_ALLOWED_HOSTS");
      }
    });

    test("refuses to start when MCP_PORT is not a port number", async () => {
      for (const port of ["abc", "3001x", "-1", "0", "65536", "1e3"]) {
        const { code, logs } = await startHttpServerExpectingExit({ MCP_PORT: port }, runtime);
        expect(code, port).toBe(1);
        expect(logs, port).toContain("Invalid MCP_PORT");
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
