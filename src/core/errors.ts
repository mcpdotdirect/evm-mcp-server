/**
 * Errors that name the next step. Every error a tool returns carries a stable `code` an agent can
 * branch on, a `next` action it can take, and whether retrying the same call may help. The
 * message ends with the next action, so a client that shows only text still gets it.
 */
import { decodeErrorResult, type Abi, type Hex } from "viem";
import { positionalErrors } from "./abi.js";
import { onchainText } from "./output.js";
import { redactSecrets } from "./rpc.js";

export type EvmErrorCode =
  | "CHAIN_UNKNOWN"
  | "CHAIN_CONFIG_INVALID"
  | "RPC_CONFIG_INVALID"
  | "SIGNER_CONFIG_INVALID"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "CONTRACT_REVERTED"
  | "RPC_UNAVAILABLE"
  | "RPC_ERROR"
  | "DELIVERY_UNKNOWN"
  | "SIGNER_ERROR"
  | "EXPLORER_UNAVAILABLE"
  | "INTERNAL";

export class EvmError extends Error {
  readonly code: EvmErrorCode;
  /** What went wrong, without the next step that `message` appends. */
  readonly detail: string;
  readonly next: string;
  readonly retriable: boolean;

  constructor(code: EvmErrorCode, detail: string, next: string, retriable = false) {
    super(`${detail}. ${next}`);
    this.name = "EvmError";
    this.code = code;
    this.detail = detail;
    this.next = next;
    this.retriable = retriable;
  }
}

/** The error as a tool returns it in structuredContent; `message` omits the next step. */
export interface ToolErrorData {
  code: EvmErrorCode;
  message: string;
  next: string;
  retriable: boolean;
}

const UNAVAILABLE = new Set(["HttpRequestError", "TimeoutError", "WebSocketRequestError", "SocketClosedError"]);
const REVERTED = new Set(["ContractFunctionRevertedError", "ExecutionRevertedError", "RawContractError"]);
const NOT_FOUND = new Set(["BlockNotFoundError", "TransactionNotFoundError", "TransactionReceiptNotFoundError"]);
const NO_DATA = new Set(["ContractFunctionZeroDataError", "AbiDecodingZeroDataError", "AbiDecodingDataSizeTooSmallError", "PositionOutOfBoundsError"]);
const INVALID = new Set(["InvalidAddressError", "AbiFunctionNotFoundError", "AbiEncodingLengthMismatchError", "InvalidAbiEncodingTypeError", "IntegerOutOfRangeError", "InvalidBytesLengthError", "BytesSizeMismatchError", "AbiEncodingBytesSizeMismatchError", "AbiEncodingArrayLengthMismatchError", "ZodError"]);

function names(error: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    found.push(current.name);
  }
  return found;
}

/**
 * viem's short message (without its URL and version lines) plus the details the node or server
 * sent, which often say what went wrong ("invalid API key"). A server can send anything, so the
 * details are sanitized like onchain text, after configured secrets are redacted: the cap could
 * otherwise cut a key short enough that redaction no longer recognises it.
 */
function shortMessage(error: Error): string {
  const { shortMessage: short, details } = error as { shortMessage?: unknown; details?: unknown };
  const head = (typeof short === "string" && short) || error.message.split("\n")[0] || error.name;
  const detail = typeof details === "string" ? onchainText(redactSecrets(details)) : "";
  return (detail && !head.includes(detail) ? `${head.replace(/\.$/, "")}: ${detail}` : head).replace(/\.$/, "");
}

/** The first numeric property `key` along the cause chain, optionally only on errors named `name`. */
function causeNumber(error: unknown, key: "status" | "code", name?: string): number | undefined {
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    const value = (current as unknown as Record<string, unknown>)[key];
    if (typeof value === "number" && (!name || current.name === name)) return value;
  }
  return undefined;
}

/** A decoded custom error as `Name(arg, ...)`, sanitized as onchain text: integers and strings bare, anything else as JSON. */
export function errorCall(errorName: string, args: readonly unknown[]): string {
  const shown = args.map(arg => (typeof arg === "string" || typeof arg === "bigint"
    ? String(arg)
    : JSON.stringify(arg, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))));
  return onchainText(`${errorName}(${shown.join(", ")})`);
}

/** Hex revert data anywhere along an error's cause chain. */
function revertData(error: unknown): Hex | undefined {
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    const { data } = current as { data?: unknown };
    if (typeof data === "string" && /^0x[0-9a-f]*$/i.test(data) && data.length > 2) return data as Hex;
    const nested = data && typeof data === "object" ? (data as { data?: unknown }).data : undefined;
    if (typeof nested === "string" && /^0x[0-9a-f]*$/i.test(nested) && nested.length > 2) return nested as Hex;
  }
  return undefined;
}

/**
 * The revert data an error carries, decoded and sanitized: a reason string in quotes, a panic or a
 * custom error from `abi` with its arguments, or an unknown error's selector. Undefined when the
 * error carries no revert data.
 */
export function decodedRevert(error: unknown, abi: Abi = []): string | undefined {
  const data = revertData(error);
  if (!data) return undefined;
  try {
    // By position: viem drops a tuple component named __proto__ when it decodes into an object.
    const { errorName, args = [] } = decodeErrorResult({ abi: positionalErrors(abi), data });
    return errorName === "Error" ? `"${onchainText(args[0])}"` : errorCall(errorName, args);
  } catch {
    return `an unknown error ${onchainText(data.slice(0, 10))}`;
  }
}

/**
 * What a revert said, built from viem's decoded fields rather than its message: the reason
 * string or custom error is written by the contract's author, so it is sanitized like any
 * onchain text, and so are the arguments of a custom error.
 */
function revertMessage(error: Error): string {
  const seen = new Set<unknown>();
  for (let current: unknown = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (current.name !== "ContractFunctionRevertedError") continue;
    const { reason, data, signature } = current as { reason?: unknown; data?: { errorName?: unknown; args?: unknown }; signature?: unknown };
    if (typeof reason === "string" && reason) return `The call reverted: "${onchainText(reason)}"`;
    if (data && typeof data.errorName === "string") return `The call reverted with ${errorCall(data.errorName, Array.isArray(data.args) ? data.args : [])}`;
    if (typeof signature === "string") return `The call reverted with an unknown error ${onchainText(signature)}`;
  }
  const { details } = error as { details?: unknown };
  return typeof details === "string" && details ? `The call reverted: ${onchainText(redactSecrets(details))}` : "The call reverted without a reason";
}

/**
 * viem reports a JSON-RPC -32603 answer to eth_call as a revert, because some development nodes
 * signal reverts that way. A -32603 that carries no revert data and does not mention a revert is
 * the node failing (a provider's "upstream unavailable"), not the contract.
 */
function nodeFailureAsRevert(error: Error): boolean {
  const seen = new Set<unknown>();
  let internal = false;
  for (let current: unknown = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    const { code, data } = current as { code?: unknown; data?: unknown };
    if (typeof data === "string" && data.length > 2) return false;
    if (code === -32603) {
      internal = true;
      const { details } = current as { details?: unknown };
      if (/revert/i.test(`${current.message} ${typeof details === "string" ? details : ""}`)) return false;
    }
  }
  return internal;
}

/** JSON-RPC codes that mean the node is busy or limited, not that the request is wrong. */
const TRANSIENT_RPC_CODES = new Set([-32000, -32002, -32005, -32603]);

/**
 * Classifies any thrown value into an EvmError. viem's transport errors are RPC_UNAVAILABLE and
 * worth retrying, a revert is CONTRACT_REVERTED, a missing block or transaction is NOT_FOUND, and
 * a malformed address or ABI call is INVALID_INPUT. Anything else is INTERNAL.
 */
export function toEvmError(error: unknown): EvmError {
  if (error instanceof EvmError) return error;
  if (!(error instanceof Error)) return new EvmError("INTERNAL", String(error), "Report this as a bug if it repeats");
  const chain = names(error);
  const message = shortMessage(error);
  if (chain.some(name => REVERTED.has(name)) && !nodeFailureAsRevert(error)) {
    return new EvmError("CONTRACT_REVERTED", revertMessage(error), "Check the arguments and the contract's state; the call reverts as sent");
  }
  if (chain.some(name => UNAVAILABLE.has(name))) {
    const status = causeNumber(error, "status");
    if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return new EvmError("RPC_ERROR", message, "The endpoint refused the request; check its API key, or set EVM_RPC_<chainId> to another endpoint");
    }
    return new EvmError("RPC_UNAVAILABLE", message, "Try again shortly, or set EVM_RPC_<chainId> to another endpoint", true);
  }
  if (chain.some(name => NOT_FOUND.has(name))) {
    return new EvmError("NOT_FOUND", message, "Check the hash or number and the chain; it may not be mined yet", true);
  }
  if (chain.some(name => NO_DATA.has(name))) {
    return new EvmError("INVALID_INPUT", message, "Check that the address has code on this chain and that the function and its return types are right");
  }
  if (chain.some(name => INVALID.has(name))) {
    return new EvmError("INVALID_INPUT", message, "Correct the input and call again");
  }
  if (chain.includes("RpcRequestError")) {
    const transient = TRANSIENT_RPC_CODES.has(causeNumber(error, "code", "RpcRequestError") ?? 0);
    return transient
      ? new EvmError("RPC_ERROR", message, "The node could not answer; try again, or set EVM_RPC_<chainId> to another endpoint", true)
      : new EvmError("RPC_ERROR", message, "The node rejected the request; check the input");
  }
  return new EvmError("INTERNAL", message, "Report this as a bug if it repeats");
}

/** The structured form of an error, for a tool result. */
export function toolErrorData(error: unknown): ToolErrorData {
  const evmError = toEvmError(error);
  return { code: evmError.code, message: evmError.detail, next: evmError.next, retriable: evmError.retriable };
}
