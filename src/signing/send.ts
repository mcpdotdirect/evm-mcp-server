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

export interface Mined {
  status: "success" | "reverted";
  blockNumber: bigint;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
