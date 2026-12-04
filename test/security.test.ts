import { describe, expect, test } from "bun:test";
import {
  buildAllowedHostnames,
  canonicalConfigHost,
  hostnameFromHostHeader,
  hostnameFromOrigin,
  isLoopbackHost,
  isWildcardHost,
  rawHeaderValues,
  resolveBindHost,
  validateRequestHeaders,
} from "../src/server/security.js";

describe("isLoopbackHost", () => {
  test("recognises loopback names and addresses", () => {
    for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "LOCALHOST"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
  });

  test("recognises the long form of ::1 and IPv4 shorthand for 127.0.0.1", () => {
    for (const host of ["0:0:0:0:0:0:0:1", "[0:0::1]", "127.1"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
  });

  test("treats everything else as exposed, including invalid addresses", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.com", "localhost.evil.com", "127.999.999.999", "localhost:3001"]) {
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

describe("strict Host and Origin parsing", () => {
  test("parses plain host[:port] and bracketed IPv6", () => {
    expect(hostnameFromHostHeader("LocalHost:3001")).toBe("localhost");
    expect(hostnameFromHostHeader("127.0.0.1")).toBe("127.0.0.1");
    expect(hostnameFromHostHeader("[::1]:3001")).toBe("::1");
    expect(hostnameFromHostHeader("[2001:0DB8::1]:3001")).toBe("2001:db8::1");
    expect(hostnameFromOrigin("http://localhost:5173")).toBe("localhost");
    expect(hostnameFromOrigin("HTTPS://[::1]")).toBe("::1");
  });

  test("accepts underscores, as in Docker Compose service names", () => {
    expect(hostnameFromHostHeader("my_service:3001")).toBe("my_service");
    expect(validateRequestHeaders({ host: "My_Service:3001", origin: "http://my_service" }, buildAllowedHostnames("127.0.0.1", "my_service"))).toBeNull();
  });

  test("rejects Host values with userinfo, paths, backslashes, whitespace or bad ports", () => {
    for (const host of [
      "evil.com@localhost:3001", "localhost\\@evil.com", "localhost:3001/evil", "localhost/", "localhost?x", "localhost#x",
      "local host", " localhost", "localhost:", "localhost:0", "localhost:65536", "localhost:3001:1",
      "[::1", "::1", "[evil.com]", "[::1%lo0]", "http://localhost", "",
    ]) {
      expect(hostnameFromHostHeader(host), JSON.stringify(host)).toBeNull();
    }
  });

  test("rejects Origins that are not exactly scheme://host[:port]", () => {
    for (const origin of [
      "http://evil.com@localhost", "http://localhost\\@evil.com", "http://localhost/", "http://localhost/evil",
      "http://localhost?x", "http://localhost#x", "http:/localhost", "ws://localhost", "file:///tmp/x.html", "null", "",
    ]) {
      expect(hostnameFromOrigin(origin), JSON.stringify(origin)).toBeNull();
    }
  });
});

describe("repeated headers", () => {
  const localOnly = buildAllowedHostnames("127.0.0.1");

  test("more than one Host or Origin is rejected even when every copy is allowed", () => {
    expect(validateRequestHeaders({ host: ["evil.com", "localhost:3001"] }, localOnly)).toBe("Multiple Host headers");
    expect(validateRequestHeaders({ host: ["localhost:3001", "localhost:3001"] }, localOnly)).toBe("Multiple Host headers");
    expect(validateRequestHeaders({ host: "localhost", origin: ["https://evil.com", "http://localhost"] }, localOnly)).toBe("Multiple Origin headers");
    expect(validateRequestHeaders({ host: [] }, localOnly)).toBe("Missing Host header");
  });

  test("rawHeaderValues collects every copy, matching names case-insensitively", () => {
    const raw = ["Host", "a", "host", "b", "Origin", "x", "ORIGIN", "y", "Accept", "z"];
    expect(rawHeaderValues(raw, "host")).toEqual(["a", "b"]);
    expect(rawHeaderValues(raw, "origin")).toEqual(["x", "y"]);
    expect(rawHeaderValues(raw, "cookie")).toEqual([]);
  });

  test("the reason quotes the rejected value instead of echoing it raw", () => {
    expect(validateRequestHeaders({ host: "evil\u001b[2J" }, localOnly)).toBe('Host not allowed: "evil\\u001b[2J"');
  });
});

describe("bind host and allowlist configuration", () => {
  test("resolveBindHost strips brackets and canonicalises", () => {
    expect(resolveBindHost(undefined)).toBe("127.0.0.1");
    expect(resolveBindHost("  ")).toBe("127.0.0.1");
    expect(resolveBindHost("[::1]")).toBe("::1");
    expect(resolveBindHost("0:0:0:0:0:0:0:1")).toBe("::1");
    expect(resolveBindHost("0")).toBe("0.0.0.0");
    expect(resolveBindHost("127.1")).toBe("127.0.0.1");
    expect(resolveBindHost("LocalHost")).toBe("localhost");
  });

  test("resolveBindHost and canonicalConfigHost refuse ports, schemes, userinfo and invalid addresses", () => {
    for (const host of ["localhost:3001", "http://localhost", "evil@127.0.0.1", "127.999.999.999", "[localhost]", "[::1]:3001", "local host"]) {
      expect(() => resolveBindHost(host), host).toThrow("Invalid host");
      expect(() => canonicalConfigHost(host), host).toThrow("Invalid host");
    }
  });

  test("an IPv6 zone id gets a clear error", () => {
    expect(() => resolveBindHost("fe80::1%en0")).toThrow("IPv6 zone ids (%) are not supported");
  });

  test("every spelling of a wildcard address counts as a wildcard", () => {
    for (const host of ["0.0.0.0", "0", "::", "[::]", "::0", "0:0:0:0:0:0:0:0", "::ffff:0:0", "::ffff:0.0.0.0", ""]) {
      expect(isWildcardHost(host), host).toBe(true);
      expect([...buildAllowedHostnames(host)].sort(), host).toEqual(["127.0.0.1", "::1", "localhost"]);
    }
  });

  test("IPv6 entries match the canonical form the Host parser produces", () => {
    const allowed = buildAllowedHostnames("2001:0db8::1", "2001:0DB8:0::2");
    expect(validateRequestHeaders({ host: "[2001:db8::1]:3001" }, allowed)).toBeNull();
    expect(validateRequestHeaders({ host: "[2001:0db8::1]:3001" }, allowed)).toBeNull();
    expect(validateRequestHeaders({ host: "[2001:db8::2]" }, allowed)).toBeNull();
  });

  test("MCP_ALLOWED_HOSTS entries with a port or scheme are refused", () => {
    expect(() => buildAllowedHostnames("127.0.0.1", "mcp.internal:3001")).toThrow("Invalid host");
    expect(() => buildAllowedHostnames("127.0.0.1", "https://mcp.internal")).toThrow("Invalid host");
    expect(() => buildAllowedHostnames("127.0.0.1", "mcp.internal, , ")).not.toThrow();
  });
});
