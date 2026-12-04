import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { redactSecrets, secretRedactor } from "../core/rpc.js";

type Redact = (text: string) => string;

function walk<T>(value: T, redact: Redact): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(item => walk(item, redact)) as T;
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), walk(item, redact)])) as T;
    }
  }
  return value;
}

/** Redacts every string inside a result, keys included, at any depth, without serializing it. */
export function redactValue<T>(value: T): T {
  return walk(value, secretRedactor());
}

/**
 * Redacts a thrown error in place, so its class and JSON-RPC code (an McpError's InvalidParams,
 * say) survive. The cause is dropped, since it can carry the unredacted original.
 */
function redactError(error: unknown): unknown {
  if (!(error instanceof Error)) return new Error(redactSecrets(String(error)));
  const redact = secretRedactor();
  if (Object.isFrozen(error)) return new Error(redact(error.message));
  error.message = redact(error.message);
  if (error.stack) error.stack = redact(error.stack);
  delete (error as { cause?: unknown }).cause;
  const withData = error as { data?: unknown };
  if (withData.data !== undefined) withData.data = walk(withData.data, redact);
  return error;
}

/** Registration methods whose last argument is a handler that returns content to the caller. */
const HANDLER_METHODS = new Set(["registerTool", "registerResource", "registerPrompt", "tool", "resource", "prompt"]);

function wrapHandler(handler: (...args: unknown[]) => unknown) {
  return async (...args: unknown[]) => {
    try {
      return redactValue(await handler(...args));
    } catch (error) {
      throw redactError(error);
    }
  };
}

/**
 * Returns a view of the server whose registration methods wrap every handler, so no tool,
 * resource or prompt result, and no thrown error, can carry a configured RPC URL, private key,
 * mnemonic or API key back to the caller. viem puts the request URL into its error text, and
 * keyed URLs carry the key. A ResourceTemplate's list and complete callbacks are not wrapped; the
 * server registers none.
 */
export function withRedaction(server: McpServer): McpServer {
  return new Proxy(server, {
    get(target, property, receiver) {
      const member = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || !HANDLER_METHODS.has(property) || typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const last = args.length - 1;
        const wrapped = typeof args[last] === "function" ? [...args.slice(0, last), wrapHandler(args[last] as (...a: unknown[]) => unknown)] : args;
        return (member as (...a: unknown[]) => unknown).apply(target, wrapped);
      };
    },
  });
}
