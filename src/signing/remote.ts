import { randomBytes } from "node:crypto";
import {
  getAddress,
  isAddress,
  isAddressEqual,
  parseTransaction,
  recoverMessageAddress,
  recoverTransactionAddress,
  stringToHex,
  toHex,
  type Address,
  type Hex,
  type TransactionSerializable,
  type TransactionSerialized,
} from "viem";
import { EvmError } from "../core/errors.js";
import { redactSecrets } from "../core/rpc.js";
import { invalid } from "./invalid.js";
import type { Signer } from "./signer.js";

/** The two remote signing services this server speaks to. */
export type RemoteProtocol = "web3signer" | "clef";

const REMOTE_PROTOCOLS: readonly RemoteProtocol[] = ["web3signer", "clef"];

const PROTOCOL_NAMES: Record<RemoteProtocol, string> = { web3signer: "Web3Signer", clef: "Clef" };

/** Clef can wait on a person at its own terminal, so signing gets a long time before it is given up on. */
const SIGN_TIMEOUT_MS = 120_000;
/** The startup check: long enough for a person to approve it at Clef, short enough not to hang a start. */
const VERIFY_TIMEOUT_MS = 30_000;
/** A signature or a signed transaction is a few kilobytes; anything far larger is not an answer. */
const MAX_BODY_BYTES = 1_048_576;

export interface RemoteOptions {
  url: string;
  address: Address;
  protocol: RemoteProtocol;
  /** Overrides for tests. */
  signTimeoutMs?: number;
  verifyTimeoutMs?: number;
  fetch?: typeof fetch;
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

/**
 * The URL of the signing service, checked without ever quoting it: it may carry a token or a
 * password. Plain http is accepted only for a service on this machine.
 */
export function parseSignerUrl(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) {
    throw invalid("EVM_SIGNER=remote needs EVM_SIGNER_URL", "Set EVM_SIGNER_URL to the URL of your Web3Signer or Clef, or remove EVM_SIGNER to keep preparing transactions only");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid("EVM_SIGNER_URL is not a URL", "Set it to a full URL such as http://127.0.0.1:9000 for Web3Signer or http://127.0.0.1:8550 for Clef");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw invalid("EVM_SIGNER_URL must start with https:// or http://", "Use the URL of your signing service");
  }
  if (url.protocol === "http:" && !LOOPBACK.test(url.hostname)) {
    throw invalid("EVM_SIGNER_URL uses http:// for a host that is not on this machine", "Use https://, or run the signing service on this machine");
  }
  try {
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    throw invalid("EVM_SIGNER_URL has a user or password that is not validly percent-encoded", "Encode special characters in them, such as %40 for @");
  }
  return url.toString();
}

/** EVM_SIGNER_ADDRESS: the account the remote service is expected to sign for. It is always explicit, never taken from the service. */
export function parseSignerAddress(raw: string | undefined): Address {
  const address = optionalSignerAddress(raw);
  if (address === undefined) {
    throw invalid("EVM_SIGNER=remote needs EVM_SIGNER_ADDRESS", "Set EVM_SIGNER_ADDRESS to the account the remote signer signs for, as a 0x address");
  }
  return address;
}

/** EVM_SIGNER_ADDRESS when it is set, checksummed; undefined when it is not. */
export function optionalSignerAddress(raw: string | undefined): Address | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (!isAddress(value)) {
    throw invalid("EVM_SIGNER_ADDRESS is not a valid address", "Set it to a 0x address; check its capitals if it is mixed-case, since they are a checksum");
  }
  return getAddress(value);
}

export function parseSignerProtocol(raw: string | undefined): RemoteProtocol {
  const value = raw?.trim().toLowerCase();
  if (!value) {
    throw invalid("EVM_SIGNER=remote needs EVM_SIGNER_PROTOCOL", "Set EVM_SIGNER_PROTOCOL to web3signer or clef");
  }
  const found = REMOTE_PROTOCOLS.find((protocol) => protocol === value);
  // Only an exact protocol name is ever repeated back: the value could be a secret pasted into the wrong variable.
  if (!found) throw invalid("EVM_SIGNER_PROTOCOL is not web3signer or clef", "Set it to web3signer or clef");
  return found;
}

const quantity = (value: bigint | number): Hex => toHex(value);

/** The transaction as the services take it: hex quantities, the fields they document, nothing else. */
function requestFor(protocol: RemoteProtocol, from: Address, transaction: TransactionSerializable): Record<string, unknown> {
  const body: Record<string, unknown> = {
    from,
    nonce: quantity(transaction.nonce ?? 0),
    gas: quantity(transaction.gas ?? 0n),
    value: quantity(transaction.value ?? 0n),
    chainId: quantity(transaction.chainId ?? 0),
  };
  if (transaction.to) body.to = transaction.to;
  body[protocol === "clef" ? "input" : "data"] = transaction.data ?? "0x";
  if (transaction.type === "eip1559") {
    body.type = "0x2";
    body.maxFeePerGas = quantity(transaction.maxFeePerGas ?? 0n);
    body.maxPriorityFeePerGas = quantity(transaction.maxPriorityFeePerGas ?? 0n);
  } else {
    body.gasPrice = quantity((transaction as { gasPrice?: bigint }).gasPrice ?? 0n);
  }
  return body;
}

/** A remote service's own words, made safe to show: one line, capped, no control characters. */
function remoteText(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 160);
}

function failed(detail: string, next = "Check that the signing service is running and has the account unlocked, then try again"): EvmError {
  return new EvmError("SIGNER_ERROR", detail, next);
}

const same = (a: Hex | undefined, b: Hex | undefined): boolean => (a ?? "0x").toLowerCase() === (b ?? "0x").toLowerCase();

/**
 * Checks that the service signed exactly what it was asked to, and for the expected account. A
 * remote service is outside this process, so what it returns is not trusted to be the transaction
 * the person approved.
 */
async function verifySigned(raw: Hex, expected: TransactionSerializable, account: Address): Promise<void> {
  let parsed: TransactionSerializable;
  let signer: Address;
  try {
    parsed = parseTransaction(raw);
    signer = await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized });
  } catch {
    throw failed("The signing service returned something that is not a signed transaction", "Nothing was sent; check the signing service and try again");
  }
  const field = (t: TransactionSerializable, name: "gasPrice" | "maxFeePerGas" | "maxPriorityFeePerGas"): bigint =>
    (name in t ? (t as Record<string, bigint | undefined>)[name] : undefined) ?? 0n;
  const matches =
    isAddressEqual(signer, account) &&
    parsed.type === expected.type &&
    parsed.chainId === expected.chainId &&
    (parsed.nonce ?? 0) === (expected.nonce ?? 0) &&
    parsed.gas === expected.gas &&
    (parsed.value ?? 0n) === (expected.value ?? 0n) &&
    same(parsed.data, expected.data) &&
    (parsed.to?.toLowerCase() ?? "") === (expected.to?.toLowerCase() ?? "") &&
    field(parsed, "gasPrice") === field(expected, "gasPrice") &&
    field(parsed, "maxFeePerGas") === field(expected, "maxFeePerGas") &&
    field(parsed, "maxPriorityFeePerGas") === field(expected, "maxPriorityFeePerGas") &&
    !("accessList" in parsed && parsed.accessList && parsed.accessList.length > 0);
  if (!matches) {
    throw failed("The signing service returned a transaction that is not the one that was approved, or is signed by another account", "Nothing was sent; check the signing service and its account before trying again");
  }
}

/**
 * A signer that holds no key: it asks a Web3Signer (`eth_sign*`) or a Clef (`account_sign*`) to
 * sign. The account is the one the person named, and `verify` proves at startup that the service
 * really signs for it.
 */
export function remoteSigner(options: RemoteOptions): Signer {
  const { url, address, protocol } = options;
  const signTimeoutMs = options.signTimeoutMs ?? SIGN_TIMEOUT_MS;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? VERIFY_TIMEOUT_MS;
  const doFetch = options.fetch ?? fetch;
  // Node's fetch refuses a URL with a user and password in it, so they travel as a Basic header.
  const target = new URL(url);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (target.username || target.password) {
    const user = decodeURIComponent(target.username);
    const password = decodeURIComponent(target.password);
    headers.authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
    target.username = "";
    target.password = "";
  }
  const endpoint = target.toString();
  // The service's own words may echo its URL, so the URL is scrubbed from them like any configured secret.
  const scrub = (text: string): string => redactSecrets(text, { ...process.env, EVM_SIGNER_URL: url });
  let id = 0;

  async function readBody(response: Response): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw failed("The signing service sent an answer too large to be a signature");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async function call(method: string, params: unknown[], timeoutMs: number): Promise<unknown> {
    let response: Response;
    try {
      response = await doFetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        // A redirect could send a transaction somewhere the person did not name.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw failed(
        timedOut ? "The signing service did not answer in time" : "The signing service could not be reached",
        "Nothing was signed. Check that it is running and that EVM_SIGNER_URL is right, then try again",
      );
    }
    if (!response.ok) throw failed(`The signing service answered with HTTP ${response.status}`);
    let body: { result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
      body = JSON.parse(await readBody(response)) as typeof body;
    } catch (error) {
      if (error instanceof EvmError) throw error;
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw failed("The signing service did not answer in time", "Nothing was signed. Check that it is running, then try again");
      }
      throw failed("The signing service did not answer with JSON");
    }
    if (body === null || typeof body !== "object") throw failed("The signing service did not answer with JSON");
    if (body.error) {
      const said = remoteText(scrub(typeof body.error.message === "string" ? body.error.message : ""));
      throw failed(`The signing service refused: ${said || "no reason given"}`, "Nothing was signed. Approve it in the signing service if it asks, or check its rules");
    }
    return body.result;
  }

  async function sign(transaction: TransactionSerializable): Promise<Hex> {
    const request = requestFor(protocol, address, transaction);
    const result = await call(protocol === "clef" ? "account_signTransaction" : "eth_signTransaction", [request], signTimeoutMs);
    const raw = typeof result === "string" ? result : (result as { raw?: unknown } | null)?.raw;
    if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) {
      throw failed("The signing service returned something that is not a signed transaction", "Nothing was sent; check the signing service and try again");
    }
    await verifySigned(raw as Hex, transaction, address);
    return raw as Hex;
  }

  async function verify(): Promise<void> {
    // A fresh message each start, so a signature captured earlier cannot answer for this one.
    const message = stringToHex(`evm-mcp-server signer check ${randomBytes(16).toString("hex")}`);
    const result = await call(protocol === "clef" ? "account_signData" : "eth_sign", protocol === "clef" ? ["text/plain", address, message] : [address, message], verifyTimeoutMs);
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(result)) {
      throw invalid("The signing service did not return a signature for the check", "Check the signing service, and that it has the account in EVM_SIGNER_ADDRESS unlocked");
    }
    let recovered: Address | undefined;
    try {
      recovered = await recoverMessageAddress({ message: { raw: message }, signature: result as Hex });
    } catch {
      recovered = undefined;
    }
    if (!recovered || !isAddressEqual(recovered, address)) {
      throw invalid("The signing service does not sign for the account in EVM_SIGNER_ADDRESS", "Set EVM_SIGNER_ADDRESS to the account the service signs for, or unlock that account in the service");
    }
  }

  return {
    backend: "remote",
    address: () => address,
    signTransaction: sign,
    describe: () => `a remote signer (${PROTOCOL_NAMES[protocol]}), which holds the key`,
    verify,
  };
}
