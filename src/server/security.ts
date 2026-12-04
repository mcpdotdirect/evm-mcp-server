import type { Request, Response, NextFunction } from "express";

/**
 * Host and Origin validation for the HTTP transport.
 *
 * Binding to 127.0.0.1 keeps other machines out, but a web page open in the user's
 * browser can still reach a localhost port, and DNS rebinding lets it do so under an
 * attacker-controlled hostname. Checking the Host header (and the Origin header when a
 * browser sends one) against an allowlist closes that path.
 */

export const DEFAULT_HOST = "127.0.0.1";

const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "::1"];
const WILDCARD_BIND_HOSTS = new Set(["0.0.0.0", "::", ""]);

/** Lowercases a hostname and strips IPv6 brackets. */
function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
}

export function isLoopbackHost(host: string): boolean {
  const hostname = normalizeHostname(host);
  return hostname === "localhost" || hostname === "::1" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * The hostnames the server accepts in Host and Origin headers: loopback names, the bind
 * host itself when it is a specific address, and anything listed in MCP_ALLOWED_HOSTS
 * (comma-separated hostnames, no ports).
 */
export function buildAllowedHostnames(bindHost: string, extraHosts?: string): Set<string> {
  const allowed = new Set(LOOPBACK_HOSTNAMES);
  const bind = normalizeHostname(bindHost);
  if (!WILDCARD_BIND_HOSTS.has(bind)) {
    allowed.add(bind);
  }
  for (const entry of (extraHosts ?? "").split(",")) {
    const hostname = normalizeHostname(entry);
    if (hostname) {
      allowed.add(hostname);
    }
  }
  return allowed;
}

/** Extracts the hostname from a Host header value such as "localhost:3001" or "[::1]:3001". */
function hostnameFromHostHeader(hostHeader: string): string | null {
  try {
    return normalizeHostname(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return null;
  }
}

function hostnameFromOrigin(origin: string): string | null {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return normalizeHostname(url.hostname);
  } catch {
    return null;
  }
}

/**
 * Returns a reason string when the request headers fail validation, or null when they pass.
 * Host is required. Origin is optional (non-browser clients do not send it), but when it is
 * present its hostname must be allowed too.
 */
export function validateRequestHeaders(
  headers: { host?: string; origin?: string },
  allowedHostnames: Set<string>
): string | null {
  if (!headers.host) {
    return "Missing Host header";
  }
  const host = hostnameFromHostHeader(headers.host);
  if (!host || !allowedHostnames.has(host)) {
    return `Host not allowed: ${headers.host}`;
  }
  if (headers.origin !== undefined) {
    const origin = hostnameFromOrigin(headers.origin);
    if (!origin || !allowedHostnames.has(origin)) {
      return `Origin not allowed: ${headers.origin}`;
    }
  }
  return null;
}

export function hostOriginGuard(allowedHostnames: Set<string>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const reason = validateRequestHeaders(
      { host: req.headers.host, origin: req.headers.origin },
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
