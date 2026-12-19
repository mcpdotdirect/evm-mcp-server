import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { Hex, PublicClient } from "viem";

/**
 * What happens after a transaction is signed: telling a node that refused it from a send whose
 * outcome is unknown, and waiting for the receipt.
 */

/** JSON-RPC codes a node uses to refuse a transaction outright: generic server error, transaction rejected, invalid params. */
const REFUSAL_CODES = new Set([-32000, -32003, -32602]);

/**
 * What a node says when it rejects the transaction itself. The codes above are generic (a proxy's
 * "upstream timeout" can arrive as -32000), so a code alone is not a refusal: the wording has to
 * say the transaction was turned away.
 */
const REFUSAL_WORDING = new RegExp([
  "insufficient (funds|balance)",
  "intrinsic gas too low",
  "exceeds (the )?(block )?gas limit|gas limit (exceeded|too)",
  "(max )?fee( per gas)? (cap )?(less|lower) than|below (the )?(block )?base fee|max fee per gas less",
  "max priority fee per gas higher than max fee per gas|tip higher than fee cap",
  "tx fee .* exceeds|fee cap exceeds|exceeds the configured cap",
  "(transaction|tx) underpriced",
  "invalid (sender|chain id|signature)|oversized data|transaction too large|nonce too high|gas uint64 overflow",
].join("|"), "i");

/** The request never got an answer, so the node may or may not have accepted it. */
const NO_ANSWER = new Set(["HttpRequestError", "TimeoutError", "WebSocketRequestError", "SocketClosedError"]);

/**
 * Wording nodes use when the transaction, or one with the same nonce, is already known. When a
 * send fails over from one endpoint to another, an earlier endpoint may have accepted it, so
 * these are not a refusal.
 */
const ALREADY_KNOWN = /already known|known transaction|already imported|already exists|already in (the )?(tx ?pool|mempool)|already pending|nonce too low|replacement transaction/i;

/**
 * True when the node itself answered that it rejects the transaction (a refusal code and wording
 * that says the transaction was turned away), so it was certainly not sent and its spend can be
 * released. False for everything else: an endpoint that did not answer, a timeout, an internal or
 * unrecognised error, or a refusal that could mean an earlier attempt landed. Counting a spend
 * that never happened only makes the cap tighter, so doubt is never resolved by refunding.
 */
export function rejectedByNode(error: unknown): boolean {
  let refused = false;
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (NO_ANSWER.has(current.name)) return false;
    const { code, details, shortMessage } = current as { code?: unknown; details?: unknown; shortMessage?: unknown };
    const said = [current.message, details, shortMessage].filter((text) => typeof text === "string").join(" ");
    if (ALREADY_KNOWN.test(said)) return false;
    if (current.name === "RpcRequestError" && typeof code === "number" && REFUSAL_CODES.has(code) && REFUSAL_WORDING.test(said)) refused = true;
  }
  return refused;
}

/**
 * Per in-flight send: whether an earlier endpoint's attempt left it in doubt that the transaction
 * was not taken. On a chain with more than one endpoint viem fails over silently between them, so
 * one endpoint can take the transaction and a later one still refuse the send. Unless an earlier
 * endpoint answered with a clean refusal, it may already hold the transaction, so a later refusal
 * is no proof the transaction was turned away.
 */
interface InFlight {
  ambiguous: boolean;
}
const inFlight = new AsyncLocalStorage<InFlight>();

/**
 * A viem fallback `onResponse` observer. For the send in flight it marks the attempt ambiguous
 * whenever an endpoint errors with anything other than a clean refusal: a timeout, an "already
 * known" reply, an internal or unrecognised error all leave open that the endpoint took the
 * transaction, so a later endpoint's refusal then cannot release the spend. It is a no-op outside a
 * send (no store, as on every read) and for any request other than the send.
 */
function observeAttempt(event: { method: string; status: "success" | "error"; error?: unknown }): void {
  const current = inFlight.getStore();
  if (!current || event.method !== "eth_sendRawTransaction") return;
  if (event.status === "error" && !rejectedByNode(event.error)) current.ambiguous = true;
}

/** What became of a broadcast: sent (with its hash), refused outright by the node, or of unknown delivery. */
export type Broadcast = { sent: Hex } | { refused: unknown } | { unknown: unknown };

/**
 * Sends the signed transaction and says what became of it. A node's refusal counts as a clean
 * refusal, whose spend can be released, only when every earlier endpoint also refused cleanly:
 * after a failover the refusal may come from a later endpoint while an earlier one already holds
 * the transaction, so its delivery is unknown and its spend has to stand. On a single-endpoint
 * chain no failover is possible and the refusal is taken at face value, as before.
 */
export async function broadcast(client: PublicClient, serialized: Hex): Promise<Broadcast> {
  const transport = client.transport as unknown as { onResponse?: (fn: typeof observeAttempt) => void };
  transport.onResponse?.(observeAttempt);
  const attempt: InFlight = { ambiguous: false };
  try {
    const sent = await inFlight.run(attempt, () => client.sendRawTransaction({ serializedTransaction: serialized }));
    return { sent };
  } catch (error) {
    if (rejectedByNode(error) && !attempt.ambiguous) return { refused: error };
    return { unknown: error };
  }
}

export interface Mined {
  status: "success" | "reverted";
  blockNumber: bigint;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
}

/**
 * Polls for the receipt until `timeoutMs`, and gives undefined when it has not appeared or the
 * endpoint cannot answer. A missing receipt is not a failure: the transaction was sent and may
 * still be mined, so the caller reports it as pending with its hash.
 */
export async function awaitReceipt(client: PublicClient, hash: Hex, timeoutMs: number, pollMs: number): Promise<Mined | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const receipt = await client.getTransactionReceipt({ hash });
      return { status: receipt.status, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice };
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TransactionReceiptNotFoundError") return undefined;
    }
    if (Date.now() + pollMs >= deadline) return undefined;
    await sleep(pollMs);
  }
}
