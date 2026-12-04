import { describe, expect, test } from "bun:test";
import { buildAllowedHostnames, isLoopbackHost, validateRequestHeaders } from "../src/server/security.js";

describe("isLoopbackHost", () => {
  test("recognises loopback names and addresses", () => {
    for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "LOCALHOST"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
  });

  test("treats everything else as exposed", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.com", "localhost.evil.com"]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});

describe("validateRequestHeaders", () => {
  const localOnly = buildAllowedHostnames("127.0.0.1");

  test("accepts localhost hosts with no Origin (non-browser clients)", () => {
    expect(validateRequestHeaders({ host: "127.0.0.1:3001" }, localOnly)).toBeNull();
    expect(validateRequestHeaders({ host: "localhost:3001" }, localOnly)).toBeNull();
    expect(validateRequestHeaders({ host: "[::1]:3001" }, localOnly)).toBeNull();
  });

  test("accepts a localhost Origin", () => {
    expect(validateRequestHeaders({ host: "localhost:3001", origin: "http://localhost:5173" }, localOnly)).toBeNull();
  });

  test("rejects a rebound Host", () => {
    expect(validateRequestHeaders({ host: "attacker-rebind.com:3001" }, localOnly)).toContain("Host not allowed");
    expect(validateRequestHeaders({}, localOnly)).toBe("Missing Host header");
  });

  test("rejects a foreign, null or malformed Origin even with a valid Host", () => {
    expect(validateRequestHeaders({ host: "127.0.0.1:3001", origin: "https://evil.example" }, localOnly)).toContain("Origin not allowed");
    expect(validateRequestHeaders({ host: "127.0.0.1:3001", origin: "null" }, localOnly)).toContain("Origin not allowed");
    expect(validateRequestHeaders({ host: "127.0.0.1:3001", origin: "file:///tmp/x.html" }, localOnly)).toContain("Origin not allowed");
  });

  test("allows the specific bind host and MCP_ALLOWED_HOSTS entries", () => {
    const allowed = buildAllowedHostnames("192.168.1.10", "mcp.internal, Other.Internal ");
    expect(validateRequestHeaders({ host: "192.168.1.10:3001" }, allowed)).toBeNull();
    expect(validateRequestHeaders({ host: "mcp.internal" }, allowed)).toBeNull();
    expect(validateRequestHeaders({ host: "other.internal", origin: "https://other.internal" }, allowed)).toBeNull();
    expect(validateRequestHeaders({ host: "evil.example" }, allowed)).toContain("Host not allowed");
  });

  test("a wildcard bind host adds nothing to the allowlist", () => {
    expect([...buildAllowedHostnames("0.0.0.0")].sort()).toEqual(["127.0.0.1", "::1", "localhost"]);
  });
});
