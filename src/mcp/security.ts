import { isIP } from "node:net";
import type { Request, Response, NextFunction } from "express";

/**
 * Host and Origin validation for the HTTP transport.
 *
 * Binding to 127.0.0.1 keeps other machines out, but a web page open in the user's
 * browser can still reach a localhost port, and DNS rebinding lets it do so under an
 * attacker-controlled hostname. Checking the Host header (and the Origin header when a
 * browser sends one) against an allowlist closes that path.
 *
 * Parsing is deliberately strict. A Host header is `hostname[:port]` or `[ipv6][:port]` and
 * nothing else, and an Origin is `http(s)://` plus the same. Anything carrying userinfo, a
 * path, a query, a backslash or whitespace is rejected rather than handed to a lenient URL
 * parser, because a proxy in front of the server may read such a value differently. A
 * request with more than one Host or Origin header is rejected for the same reason: Bun keeps
 * the last copy and Node keeps the first, so the guard counts the raw headers itself.
 */

export const DEFAULT_HOST = "127.0.0.1";

const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "::1"];

/** Canonical forms of the addresses that bind every interface. */
const WILDCARD_ADDRESSES = new Set(["0.0.0.0", "::", "::ffff:0:0"]);

/**
 * A DNS name or dotted IPv4 address: letters, digits, dots, hyphens and underscores (Docker
 * Compose service names use them). Everything else a URL parser would treat as a delimiter or
 * escape, such as @ / \ ? # % and whitespace, is left out on purpose.
 */
const NAME_PATTERN = "[a-z0-9._-]+";
const NAME_RE = new RegExp(`^${NAME_PATTERN}$`, "i");
const HOST_PATTERN = `(?:\\[(?<ipv6>[0-9a-f:.]+)\\]|(?<name>${NAME_PATTERN}))(?::(?<port>\\d{1,5}))?`;
const HOST_HEADER_RE = new RegExp(`^${HOST_PATTERN}$`, "i");
const ORIGIN_RE = new RegExp(`^https?://${HOST_PATTERN}$`, "i");

/** Lowercases an IPv6 address and writes it in its shortest form, e.g. 2001:0db8::1 -> 2001:db8::1. */
function canonicalIPv6(address: string): string {
  return new URL(`http://[${address}]`).hostname.slice(1, -1);
}

/**
 * Parses a Host header value or the authority part of an Origin. Returns the canonical
 * hostname, or null when the value is not exactly `host[:port]`.
 */
function parseAuthority(match: RegExpExecArray | null): string | null {
  if (!match?.groups) return null;
  const { ipv6, name, port } = match.groups;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  if (ipv6 !== undefined) {
    return isIP(ipv6) === 6 ? canonicalIPv6(ipv6) : null;
  }
  return name.toLowerCase();
}

/** Extracts the hostname from a Host header value such as "localhost:3001" or "[::1]:3001". */
export function hostnameFromHostHeader(hostHeader: string): string | null {
  return parseAuthority(HOST_HEADER_RE.exec(hostHeader));
}

/** Extracts the hostname from an Origin such as "http://localhost:5173". "null" and non-http(s) origins return null. */
export function hostnameFromOrigin(origin: string): string | null {
  return parseAuthority(ORIGIN_RE.exec(origin));
}

/**
 * Canonicalizes a hostname or address from configuration (MCP_HOST, MCP_ALLOWED_HOSTS).
 * Accepts a DNS name, an IPv4 address, or an IPv6 address with or without brackets, and
 * throws on anything else, including a port or a scheme. IPv4 shorthand is expanded the way
 * the OS resolver reads it ("0" is 0.0.0.0, "127.1" is 127.0.0.1), so the address that gets
 * classified is the address that gets bound.
 */
export function canonicalConfigHost(value: string): string {
  const trimmed = value.trim();
  const unbracketed = trimmed.replace(/^\[(.*)\]$/, "$1");
  if (isIP(unbracketed) === 6) {
    if (unbracketed.includes("%")) {
      throw new Error(`Invalid host "${value}": IPv6 zone ids (%) are not supported`);
    }
    return canonicalIPv6(unbracketed);
  }
  if (unbracketed !== trimmed || !NAME_RE.test(trimmed)) {
    throw new Error(`Invalid host "${value}": expected a bare hostname or IP address, without a scheme or port`);
  }
  try {
    return new URL(`http://${trimmed}`).hostname;
  } catch {
    throw new Error(`Invalid host "${value}": not a valid hostname or IP address`);
  }
}

/** True when the host binds every interface. Throws, like canonicalConfigHost, on an invalid host. */
export function isWildcardHost(host: string): boolean {
  return host.trim() === "" || WILDCARD_ADDRESSES.has(canonicalConfigHost(host));
}

export function isLoopbackHost(host: string): boolean {
  let hostname: string;
  try {
    hostname = canonicalConfigHost(host);
  } catch {
    return false;
  }
  return hostname === "localhost" || hostname === "::1" || (isIP(hostname) === 4 && hostname.startsWith("127."));
}

/**
 * Resolves MCP_HOST into the address to pass to listen(). Brackets are stripped (Node's
 * listen() cannot resolve "[::1]") and the value is canonicalized, so Bun and Node bind the
 * same interface. Throws on a value that is not a bare hostname or address.
 */
export function resolveBindHost(value: string | undefined): string {
  if (value === undefined || value.trim() === "") return DEFAULT_HOST;
  return canonicalConfigHost(value);
}

/** Formats a bind address for a URL in log output, bracketing IPv6. */
export function formatHostForUrl(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}

/**
 * The hostnames the server accepts in Host and Origin headers: loopback names, the bind
 * host itself when it is a specific address, and anything listed in MCP_ALLOWED_HOSTS
 * (comma-separated hostnames, no ports). Throws on an entry that carries a port or scheme,
 * since it could never match and would only cause confusing 403s.
 */
export function buildAllowedHostnames(bindHost: string, extraHosts?: string): Set<string> {
  const allowed = new Set(LOOPBACK_HOSTNAMES);
  if (!isWildcardHost(bindHost)) {
    allowed.add(canonicalConfigHost(bindHost));
  }
  for (const entry of (extraHosts ?? "").split(",")) {
    if (entry.trim()) {
      allowed.add(canonicalConfigHost(entry));
    }
  }
  return allowed;
}

type HeaderValue = string | string[] | undefined;

/**
 * Returns a reason string when the request headers fail validation, or null when they pass.
 * Host is required and must appear exactly once. Origin is optional (non-browser clients do
 * not send it), but when present it must appear once and its hostname must be allowed too.
 * Pass an array when a header was repeated.
 */
export function validateRequestHeaders(
  headers: { host?: HeaderValue; origin?: HeaderValue },
  allowedHostnames: Set<string>
): string | null {
  const hosts = headers.host === undefined ? [] : [headers.host].flat();
  const origins = headers.origin === undefined ? [] : [headers.origin].flat();
  if (hosts.length === 0) {
    return "Missing Host header";
  }
  if (hosts.length > 1) {
    return "Multiple Host headers";
  }
  if (origins.length > 1) {
    return "Multiple Origin headers";
  }
  const host = hostnameFromHostHeader(hosts[0]);
  if (!host || !allowedHostnames.has(host)) {
    return `Host not allowed: ${JSON.stringify(hosts[0])}`;
  }
  if (origins.length === 1) {
    const origin = hostnameFromOrigin(origins[0]);
    if (!origin || !allowedHostnames.has(origin)) {
      return `Origin not allowed: ${JSON.stringify(origins[0])}`;
    }
  }
  return null;
}

/** Collects every value of a header from Node-style rawHeaders ([name, value, name, value, ...]). */
export function rawHeaderValues(rawHeaders: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === name) {
      values.push(rawHeaders[i + 1]);
    }
  }
  return values;
}

export function hostOriginGuard(allowedHostnames: Set<string>) {
  return (req: Request, res: Response, next: NextFunction) => {
    // Read rawHeaders rather than req.headers: both runtimes collapse duplicates there, in opposite ways.
    const reason = validateRequestHeaders(
      { host: rawHeaderValues(req.rawHeaders, "host"), origin: rawHeaderValues(req.rawHeaders, "origin") },
      allowedHostnames
    );
    if (reason) {
      console.error(`Rejected request from ${req.ip}: ${reason}`);
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: `Forbidden: ${reason}` },
        id: null
      });
      return;
    }
    next();
  };
}
