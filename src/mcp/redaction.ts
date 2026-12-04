import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { secretRedactor } from "../core/rpc.js";

type Redact = (text: string) => string;

/**
 * Redacts every string reachable from a value, keys included. Anything that is not a plain object
 * or array is reduced to what JSON would send for it: its `toJSON()` result (a URL's href, a
 * Date's string) or its own enumerable properties (an Error's url and details, a class
 * instance's fields; a Map or Set has none and becomes `{}`). A cycle maps to the copy already
 * being built instead of recursing forever.
 */
function walk(value: unknown, redact: Redact, seen = new WeakMap<object, unknown>()): unknown {
  if (typeof value === "string") return redact(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(walk(item, redact, seen));
    return out;
  }
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === "function") {
    const json = toJSON.call(value);
    if (json !== value) {
      seen.set(value, undefined);
      const out = walk(json, redact, seen);
      seen.set(value, out);
      return out;
    }
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  // Defined rather than assigned: assigning a key named __proto__ would set the copy's prototype
  // and drop the field, and these keys can be parameter names a contract's deployer chose.
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(out, redact(key), { value: walk(item, redact, seen), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** Redacts every string inside a result, keys included, at any depth. */
export function redactValue<T>(value: T): T {
  return walk(value, secretRedactor()) as T;
}

/**
 * Redacts a thrown error. Every own property is redacted (message and stack, and the url,
 * details and metaMessages viem adds), an AggregateError's errors one by one, and the cause is
 * dropped, since it can carry the unredacted original. The error is changed in place so its
 * class and JSON-RPC code (a ProtocolError's InvalidParams, say) survive; one that is frozen or
 * has a read-only property is copied onto the same prototype instead.
 */
export function redactError(error: unknown, redact: Redact = secretRedactor()): Error {
  if (!(error instanceof Error)) return new Error(redact(String(error)));
  const target = error as unknown as Record<PropertyKey, unknown>;
  const redacted = new Map<PropertyKey, unknown>();
  // message and stack can be getters on a subclass's prototype rather than own properties.
  for (const key of new Set<PropertyKey>([...Reflect.ownKeys(error), "message", "stack"])) {
    if (key === "cause") continue;
    const value = target[key];
    redacted.set(
      key,
      key === "errors" && Array.isArray(value)
        ? value.map(item => (item instanceof Error ? redactError(item, redact) : walk(item, redact)))
        : walk(value, redact)
    );
  }
  try {
    delete target.cause;
    for (const [key, value] of redacted) if (target[key] !== value) target[key] = value;
    if ("cause" in error) throw new TypeError("cause is inherited");
    return error;
  } catch {
    const copy = Object.create(Object.getPrototypeOf(error)) as Error;
    for (const [key, value] of redacted) {
      const enumerable = Object.getOwnPropertyDescriptor(error, key)?.enumerable ?? true;
      Object.defineProperty(copy, key, { value, enumerable, writable: true, configurable: true });
    }
    Object.defineProperty(copy, "cause", { value: undefined, enumerable: false, writable: true, configurable: true });
    return copy;
  }
}

/** Registration methods whose last argument is a handler that returns content to the caller. */
const HANDLER_METHODS = new Set(["registerTool", "registerResource", "registerPrompt", "tool", "resource", "prompt"]);

function wrapHandler<F extends (...args: never[]) => unknown>(handler: F): F {
  return (async (...args: Parameters<F>) => {
    try {
      return redactValue(await handler(...args));
    } catch (error) {
      throw redactError(error);
    }
  }) as unknown as F;
}

/**
 * A view of a ResourceTemplate whose list and complete callbacks are redacted too. The template
 * is the receiver of its own getters, so its private state stays reachable.
 */
function redactTemplate(template: object): object {
  return new Proxy(template, {
    get(target, property) {
      const member = Reflect.get(target, property, target);
      if (property === "listCallback" && typeof member === "function") return wrapHandler(member as () => unknown);
      if (property === "completeCallback" && typeof member === "function") {
        return (variable: string) => {
          const callback = (member as (v: string) => unknown).call(target, variable);
          return typeof callback === "function" ? wrapHandler(callback as () => unknown) : callback;
        };
      }
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

/**
 * Returns a view of the server whose registration methods wrap every handler, so no tool,
 * resource or prompt result, and no thrown error, can carry a configured RPC URL, private key,
 * mnemonic or API key back to the caller. viem puts the request URL into its error text, and
 * keyed URLs carry the key. A ResourceTemplate's list and complete callbacks are wrapped too.
 * Completion callbacks inside a prompt's argument schema are not; the server registers none.
 */
export function withRedaction(server: McpServer): McpServer {
  return new Proxy(server, {
    get(target, property, receiver) {
      const member = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || !HANDLER_METHODS.has(property) || typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const last = args.length - 1;
        const wrapped = args.map((arg, index) => {
          if (index === last && typeof arg === "function") return wrapHandler(arg as (...a: unknown[]) => unknown);
          // registerResource(name, template, ...): a template carries list and complete callbacks.
          if (index === 1 && arg !== null && typeof arg === "object" && "uriTemplate" in arg) return redactTemplate(arg);
          return arg;
        });
        return (member as (...a: unknown[]) => unknown).apply(target, wrapped);
      };
    },
  });
}
