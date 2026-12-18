/**
 * A fake RPC for tool tests: code, storage and balances by address, and contracts that answer
 * eth_call by decoding against their ABI. Multicall3's aggregate3 is answered per inner call, the
 * way the real contract does. Nothing here touches a network.
 */
import { custom, decodeFunctionData, encodeFunctionResult, multicall3Abi, pad, HttpRequestError, RpcRequestError, type Abi, type Hex } from "viem";
import { setTransportProvider } from "../../src/core/services/clients.js";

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
  setTransportProvider((_endpoints, chainId) => custom({
    async request({ method, params }) {
      const args = params as unknown[];
      if (method === "eth_chainId") return `0x${(chain.chainId ?? chainId).toString(16)}`;
      if (method === "eth_getBlockByNumber" || method === "eth_getBlockByHash") {
        return { ...BLOCK, ...(chain.blockNumber === undefined ? {} : { number: `0x${chain.blockNumber.toString(16)}` }) };
      }
      if (method === "eth_getCode") return chain.code?.[(args[0] as string).toLowerCase()] ?? "0x";
      if (method === "eth_getStorageAt") return chain.storage?.[`${(args[0] as string).toLowerCase()}:${args[1]}`] ?? pad("0x0");
      if (method === "eth_getBalance") return `0x${(chain.balances?.[(args[0] as string).toLowerCase()] ?? 0n).toString(16)}`;
      if (method === "eth_maxPriorityFeePerGas") return "0x1";
      if (method === "eth_gasPrice") return "0x3b9aca00";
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
      if (method === "eth_getTransactionReceipt") return chain.transactions?.[(args[0] as string).toLowerCase()]?.receipt ?? null;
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
  }));
  return seen;
}
