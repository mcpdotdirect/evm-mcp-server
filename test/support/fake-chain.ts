/**
 * A fake RPC for tool tests: code, storage and balances by address, and contracts that answer
 * eth_call by decoding against their ABI. Multicall3's aggregate3 is answered per inner call, the
 * way the real contract does. Nothing here touches a network.
 */
import { custom, decodeFunctionData, encodeFunctionResult, fallback, keccak256, multicall3Abi, pad, parseTransaction, recoverTransactionAddress, HttpRequestError, RpcRequestError, TimeoutError, type Abi, type Hex, type Transport } from "viem";
import { isAnswerNotFailure, setTransportProvider } from "../../src/core/services/clients.js";

export const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";

/** Block 100 by default, before Base's Multicall3 (block 5022); pass a later `blockNumber` to batch. */
export const BLOCK = {
  number: "0x64", hash: `0x${"ab".repeat(32)}`, parentHash: `0x${"cd".repeat(32)}`, timestamp: "0x6553f100", transactions: [],
  gasUsed: "0x0", gasLimit: "0x1c9c380", miner: `0x${"00".repeat(20)}`, baseFeePerGas: "0x1", difficulty: "0x0", nonce: "0x0000000000000000",
  logsBloom: `0x${"00".repeat(256)}`, extraData: "0x", sha3Uncles: `0x${"00".repeat(32)}`, stateRoot: `0x${"00".repeat(32)}`,
  receiptsRoot: `0x${"00".repeat(32)}`, transactionsRoot: `0x${"00".repeat(32)}`, size: "0x0", totalDifficulty: "0x0", uncles: [],
};

/** Thrown by a handler to make the call revert with `data`, such as an encoded custom error. */
export class Revert {
  constructor(readonly data: Hex) {}
}

export interface FakeContract {
  abi: Abi;
  /** Returns the decoded result; throwing a Revert reverts with its data, and anything else reverts with none. */
  handle: (name: string, args: readonly unknown[]) => unknown;
}

export interface FakeChain {
  code?: Record<string, Hex>;
  storage?: Record<string, Hex>;
  /** Native balances in wei, by lower-case address. */
  balances?: Record<string, bigint>;
  /** eth_call handlers by lower-case address. A call to any other address reverts. */
  calls?: Record<string, FakeContract>;
  /** Makes every eth_call fail like an endpoint that is down (HTTP 503), or like a provider answering -32603 with no revert data. */
  down?: boolean | "internal";
  /** Makes a call to Multicall3 revert as a whole, as an out-of-gas batch would. */
  failMulticall?: boolean;
  blockNumber?: bigint;
  /** The chain id eth_chainId reports, for an endpoint serving another chain than the one asked for. */
  chainId?: number;
  /** eth_getTransactionByHash and eth_getTransactionReceipt answers by lower-case hash, as JSON-RPC objects; a missing hash is null. */
  transactions?: Record<string, { tx: Record<string, unknown>; receipt?: Record<string, unknown> }>;
  /** The next nonce for every account, as eth_getTransactionCount reports it. */
  nonce?: number;
  /** Fees in wei. Read at request time, so a test may raise them between two rounds; without it the fees are a wei or so. */
  fees?: { baseFee: bigint; priority: bigint; gasPrice: bigint };
  /** A chain from before EIP-1559: its blocks carry no base fee, so only a gasPrice applies. */
  legacy?: boolean;
  /** What happens to a raw transaction sent with eth_sendRawTransaction. */
  send?: FakeSend;
}

/** How one endpoint of a fallback treats the raw transaction: sends it on, never answers, refuses it on a local policy, or replies that it already knows it. */
export type EndpointFault = "ok" | "timeout" | "feecap" | "known";

export interface FakeSend {
  /** Collects each raw transaction as it arrives, in order. */
  raw?: Hex[];
  /**
   * The node refuses the transaction with a JSON-RPC error, answers 503, never answers in time, or
   * fails with the generic code in words that do not say the transaction was turned away
   * ("upstream"), or says it already knows the transaction ("known").
   */
  reject?: "explicit" | "unavailable" | "timeout" | "upstream" | "known";
  /**
   * Instead of a single transport, a fallback over two endpoints, each answering reads as usual but
   * on the raw transaction either sending it on ("ok"), never answering ("timeout"), refusing it on
   * a local node policy ("feecap"), or replying that it already knows it ("known"). The one setup
   * that drives viem's real failover between them.
   */
  endpoints?: readonly [EndpointFault, EndpointFault];
  /** What the receipt of a sent transaction shows: mined (the default), not yet mined, or mined and reverted. */
  receipt?: "mined" | "pending" | "reverted";
}

/** A revert as a node reports it: JSON-RPC error 3, which viem does not retry. */
const revert = (data: Hex = "0x") => new RpcRequestError({ body: {}, error: { code: 3, message: "execution reverted", data }, url: "http://127.0.0.1" });

/** Lower-cases the address keys of a record, so a test may key by a checksummed address. */
const lowerKeys = <T>(map: Record<string, T> | undefined): Record<string, T> | undefined =>
  map && Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));

/** Installs the fake for every chain, and returns the eth_call targets it saw, in order. */
export function fakeChain(chain: FakeChain): string[] {
  chain = { ...chain, code: lowerKeys(chain.code), storage: lowerKeys(chain.storage), balances: lowerKeys(chain.balances), calls: lowerKeys(chain.calls), transactions: lowerKeys(chain.transactions) };
  const seen: string[] = [];
  const sent = new Map<string, Record<string, unknown>>();
  /** The next nonce of each sender that has sent a transaction, as a node's pending pool reports it. */
  const pending = new Map<string, number>();
  const answer = (to: string, data: Hex): Hex => {
    const contract = chain.calls?.[to.toLowerCase()];
    if (!contract) throw revert();
    let decoded;
    try {
      decoded = decodeFunctionData({ abi: contract.abi, data });
    } catch {
      // A function the contract does not have reverts, as on a real node.
      throw revert();
    }
    const { functionName, args } = decoded;
    let result;
    try {
      result = contract.handle(functionName, args ?? []);
    } catch (error) {
      throw revert(error instanceof Revert ? error.data : "0x");
    }
    try {
      return encodeFunctionResult({ abi: contract.abi, functionName, result } as never);
    } catch {
      // A function the handler has no answer for reverts, as a contract without it would.
      throw revert();
    }
  };
  const single = (chainId: number) => custom({
    async request({ method, params }) {
      const args = params as unknown[];
      if (method === "eth_chainId") return `0x${(chain.chainId ?? chainId).toString(16)}`;
      if (method === "eth_getBlockByNumber" || method === "eth_getBlockByHash") {
        const block: Record<string, unknown> = {
          ...BLOCK,
          ...(chain.blockNumber === undefined ? {} : { number: `0x${chain.blockNumber.toString(16)}` }),
          ...(chain.fees ? { baseFeePerGas: `0x${chain.fees.baseFee.toString(16)}` } : {}),
        };
        if (chain.legacy) delete block.baseFeePerGas;
        return block;
      }
      if (method === "eth_getCode") return chain.code?.[(args[0] as string).toLowerCase()] ?? "0x";
      if (method === "eth_getStorageAt") return chain.storage?.[`${(args[0] as string).toLowerCase()}:${args[1]}`] ?? pad("0x0");
      if (method === "eth_getBalance") return `0x${(chain.balances?.[(args[0] as string).toLowerCase()] ?? 0n).toString(16)}`;
      if (method === "eth_maxPriorityFeePerGas") return `0x${(chain.fees?.priority ?? 1n).toString(16)}`;
      if (method === "eth_gasPrice") return `0x${(chain.fees?.gasPrice ?? 0x3b9aca00n).toString(16)}`;
      if (method === "eth_getTransactionCount") return `0x${Math.max(chain.nonce ?? 0, pending.get((args[0] as string).toLowerCase()) ?? 0).toString(16)}`;
      if (method === "eth_sendRawTransaction") {
        const raw = args[0] as Hex;
        chain.send?.raw?.push(raw);
        const url = "http://127.0.0.1";
        if (chain.send?.reject === "explicit") throw new RpcRequestError({ body: {}, error: { code: -32000, message: "insufficient funds for gas * price + value" }, url });
        if (chain.send?.reject === "unavailable") throw new HttpRequestError({ url, status: 503, details: "upstream unavailable" });
        if (chain.send?.reject === "timeout") throw new TimeoutError({ body: {}, url });
        if (chain.send?.reject === "upstream") throw new RpcRequestError({ body: {}, error: { code: -32000, message: "upstream request timeout" }, url });
        if (chain.send?.reject === "known") throw new RpcRequestError({ body: {}, error: { code: -32000, message: "already known" }, url });
        const hash = keccak256(raw);
        const parsed = parseTransaction(raw);
        const sender = await recoverTransactionAddress({ serializedTransaction: raw as never });
        pending.set(sender.toLowerCase(), Math.max(pending.get(sender.toLowerCase()) ?? 0, (parsed.nonce ?? 0) + 1));
        const status = chain.send?.receipt === "reverted" ? "0x0" : "0x1";
        if (chain.send?.receipt !== "pending") {
          sent.set(hash, {
            blockHash: BLOCK.hash, blockNumber: "0x65", contractAddress: null, cumulativeGasUsed: "0x5208", effectiveGasPrice: "0x3b9aca00",
            from: sender, gasUsed: "0x5208", logs: [], logsBloom: BLOCK.logsBloom,
            status, to: parsed.to ?? null, transactionHash: hash, transactionIndex: "0x0", type: "0x2",
          });
        }
        return hash;
      }
      if (method === "eth_estimateGas") {
        if (chain.down === "internal") throw new RpcRequestError({ body: {}, error: { code: -32603, message: "upstream unavailable" }, url: "http://127.0.0.1" });
        if (chain.down) throw new HttpRequestError({ url: "http://127.0.0.1", status: 503, details: "upstream unavailable" });
        const { from, to, data = "0x", value = "0x0" } = args[0] as { from: string; to: string; data?: Hex; value?: Hex };
        if (BigInt(value) > (chain.balances?.[from.toLowerCase()] ?? 0n)) {
          throw new RpcRequestError({ body: {}, error: { code: -32000, message: "insufficient funds for gas * price + value" }, url: "http://127.0.0.1" });
        }
        seen.push(to.toLowerCase());
        if (data !== "0x" || chain.calls?.[to.toLowerCase()]) answer(to, data);
        return data === "0x" ? "0x5208" : "0xc350";
      }
      if (method === "eth_getTransactionByHash") return chain.transactions?.[(args[0] as string).toLowerCase()]?.tx ?? null;
      if (method === "eth_getTransactionReceipt") {
        const hash = (args[0] as string).toLowerCase();
        return sent.get(hash) ?? chain.transactions?.[hash]?.receipt ?? null;
      }
      if (method !== "eth_call") throw new Error(`unexpected ${method}`);
      if (chain.down === "internal") throw new RpcRequestError({ body: {}, error: { code: -32603, message: "upstream unavailable" }, url: "http://127.0.0.1" });
      if (chain.down) throw new HttpRequestError({ url: "http://127.0.0.1", status: 503, details: "upstream unavailable" });
      const { to, data } = args[0] as { to: string; data: Hex };
      seen.push(to.toLowerCase());
      if (to.toLowerCase() !== MULTICALL3) return answer(to, data);
      if (chain.failMulticall) throw revert();
      const { args: [inner] } = decodeFunctionData({ abi: multicall3Abi, data }) as unknown as { args: [Array<{ target: string; callData: Hex }>] };
      const results = inner.map(({ target, callData }) => {
        try {
          return { success: true, returnData: answer(target, callData) };
        } catch (error) {
          return { success: false, returnData: (error instanceof RpcRequestError ? (error as { data?: Hex }).data : undefined) ?? "0x" };
        }
      });
      return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
    },
  });
  const faults = chain.send?.endpoints;
  setTransportProvider(faults
    ? (_endpoints, chainId) => fallback(faults.map((fault) => endpoint(single(chainId), fault, chain.send!)), { rank: false, shouldThrow: isAnswerNotFailure })
    : (_endpoints, chainId) => single(chainId));
  return seen;
}

/**
 * Wraps a transport as one endpoint of a fallback. Reads go through unchanged; a raw transaction is
 * recorded and then, by the endpoint's fault, left unanswered (a timeout), refused on a local node
 * policy (a fee-cap refusal), or answered with "already known" (the endpoint holds it), while an
 * "ok" endpoint sends it on as the single transport does. All three faults make viem fail over.
 */
function endpoint(inner: Transport, fault: EndpointFault, send: FakeSend): Transport {
  const base = inner({ retryCount: 0 } as never);
  return custom({
    async request(req: { method: string; params?: unknown }) {
      if (req.method === "eth_sendRawTransaction" && fault !== "ok") {
        send.raw?.push((req.params as Hex[])[0]);
        const url = "http://127.0.0.1";
        if (fault === "timeout") throw new TimeoutError({ body: {}, url });
        const message = fault === "known" ? "already known" : "tx fee (1 ether) exceeds the configured cap (0.1 ether)";
        throw new RpcRequestError({ body: {}, error: { code: -32000, message }, url });
      }
      return base.request(req as never);
    },
  });
}
