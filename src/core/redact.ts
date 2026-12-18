/**
 * Redaction for anything bound for a caller: every string in a result, and a thrown error, with
 * configured RPC URLs, private keys, mnemonics and API keys removed. The MCP server and the CLI
 * both pass their answers through it, and so does `callTool` in the library.
 */
import { secretRedactor } from './rpc.js';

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
