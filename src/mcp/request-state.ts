import { createRequestStateCodec, type RequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";

/**
 * Sealed, single-use confirmation state for operations that move funds.
 *
 * A tool that needs the person's go-ahead returns a `requestState` and waits. The client hands it
 * back with the answer, and because it passes through the client it is untrusted input: the SDK
 * applies no protection of its own. This module seals it (HMAC, 5 minute lifetime, bound to the
 * request method and the caller), ties it to one operation by a digest of that operation, and lets
 * it be spent once. A tampered, expired, replayed or re-targeted state is refused.
 *
 * A valid state proves only that this process asked about this operation a moment ago. It is not
 * the person's answer: the tool must also require an accepted reply to its form before it sends.
 *
 * The key is random per process, so a restart invalidates anything pending, and every round of a
 * confirmation has to reach the same process: replicas share neither the key nor the spent list.
 * The state is bound to the caller's sign-in token, and HTTP here has no sign-in, so `mint` refuses
 * over HTTP without one. The confirmed tools are for stdio.
 */

export const CONFIRMATION_TTL_SECONDS = 5 * 60;

export interface ConfirmationState {
  purpose: "wallet-operation-confirmation";
  /** Digest of the operation the person is confirming, see {@link createOperationDigest}. */
  operationDigest: string;
  /** Unique per confirmation, so each can be spent once. */
  nonce: string;
  /** Unix seconds. */
  expiresAt: number;
}

export interface Confirmations {
  /** `codec.verify` goes in the server's `requestState.verify` option; it throws on a bad state. */
  codec: RequestStateCodec<ConfirmationState>;
  /**
   * Seals a confirmation for the operation with this digest. Refuses over HTTP when the caller is
   * not signed in, since every such caller would share one binding.
   */
  mint(operationDigest: string, ctx: ServerContext): Promise<string>;
  /**
   * Spends a verified confirmation for this operation. True exactly once; false when the state is
   * for a different operation, has expired, or was already spent. A different operation does not
   * spend it. True means a round was issued for this operation, not that the person agreed.
   */
  consume(state: unknown, operationDigest: string): boolean;
  /** How many spent nonces are still remembered. They are dropped once they would have expired. */
  spentCount(): number;
}

/**
 * Makes a confirmation codec with its own key and spent list. The server uses one for the whole
 * process (see `confirmations`); tests make their own to prove a state from another process is
 * refused.
 */
export function createConfirmations(key: Uint8Array = crypto.getRandomValues(new Uint8Array(32))): Confirmations {
  const spent = new Map<string, number>();

  // The clock never reads earlier than it already has, so stepping the system clock back cannot
  // bring a forgotten nonce back to life.
  let latest = 0;
  const clock = () => (latest = Math.max(latest, Math.floor(Date.now() / 1000)));

  const forget = (now: number) => {
    for (const [nonce, expiresAt] of spent) {
      if (expiresAt <= now) spent.delete(nonce);
    }
  };

  const codec = createRequestStateCodec<ConfirmationState>({
    key,
    ttlSeconds: CONFIRMATION_TTL_SECONDS,
    bind: (ctx) => [ctx.mcpReq.method, ctx.http ? `http:${ctx.http.authInfo?.token ?? ""}` : "stdio"].join("\0"),
  });

  return {
    codec,
    async mint(operationDigest, ctx) {
      if (ctx.http && !ctx.http.authInfo?.token) {
        throw new Error("A confirmation needs a signed-in caller, and this HTTP request has none");
      }
      const now = clock();
      forget(now);
      return codec.mint(
        {
          purpose: "wallet-operation-confirmation",
          operationDigest,
          nonce: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex"),
          expiresAt: now + CONFIRMATION_TTL_SECONDS,
        },
        ctx,
      );
    },
    consume(state, operationDigest) {
      if (!isConfirmationState(state) || state.operationDigest !== operationDigest) return false;
      const now = clock();
      forget(now);
      if (state.expiresAt <= now || spent.has(state.nonce)) return false;
      spent.set(state.nonce, state.expiresAt);
      return true;
    },
    spentCount: () => spent.size,
  };
}

export function isConfirmationState(value: unknown): value is ConfirmationState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<ConfirmationState>;
  return (
    state.purpose === "wallet-operation-confirmation" &&
    typeof state.operationDigest === "string" &&
    typeof state.nonce === "string" &&
    state.nonce.length > 0 &&
    typeof state.expiresAt === "number" &&
    Number.isFinite(state.expiresAt)
  );
}

/** The process-wide confirmations. The HTTP handler builds a server per request, so this is module state. */
export const confirmations = createConfirmations();

const NOT_JSON = "An operation to confirm must be JSON";

/**
 * JSON with object keys sorted by code unit, so the same operation always serialises the same way.
 * Anything JSON would change or drop is refused rather than hashed as something else: an
 * `undefined`, a number that is not finite, and any object that is not a plain one (a Date, a Map,
 * a class instance), since two different values of those would otherwise share a digest.
 */
function canonicalJson(value: unknown): string {
  const sorted = (node: unknown, path: string): unknown => {
    if (node === null || typeof node === "string" || typeof node === "boolean") return node;
    if (typeof node === "number") {
      if (!Number.isFinite(node)) throw new TypeError(`${NOT_JSON}: ${path} is not a finite number`);
      return node;
    }
    // Array.from visits holes as undefined, so a sparse array is refused instead of hashing as null.
    if (Array.isArray(node)) return Array.from(node, (child, index) => sorted(child, `${path}[${index}]`));
    if (typeof node === "object") {
      const prototype = Object.getPrototypeOf(node);
      if (prototype !== Object.prototype && prototype !== null) throw new TypeError(`${NOT_JSON}: ${path} is not a plain object`);
      return Object.fromEntries(
        Object.entries(node)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, child]) => [name, sorted(child, `${path}.${name}`)]),
      );
    }
    throw new TypeError(`${NOT_JSON}: ${path} is ${typeof node}`);
  };
  return JSON.stringify(sorted(value, "$"));
}

/**
 * SHA-256 of one tool call, hex. The tool name is part of the digest, so a confirmation cannot be
 * carried from one tool to another. Pass everything the person is agreeing to as the operation
 * (the arguments, and anything the server resolved for them such as the chain, the sending account
 * and the fee bounds), so a confirmation cannot be carried over to a different send. Key order does
 * not matter.
 */
export async function createOperationDigest(tool: string, operation: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson({ tool, operation })));
  return Buffer.from(digest).toString("hex");
}
