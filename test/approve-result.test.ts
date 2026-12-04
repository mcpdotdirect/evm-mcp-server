import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { encodeAbiParameters } from "viem";
import { SIGNING_FLAG } from "../src/core/signing.js";
import { ANVIL_ADDRESS_1, ANVIL_KEY, connectToolsClient, resultText } from "./helpers.js";

const TOKEN = "0x0000000000000000000000000000000000000001";
const TX_HASH = `0x${"ab".repeat(32)}`;

// Stand-in RPC that accepts a broadcast: a token with 6 decimals and symbol "TKN", and
// just enough chain state for viem to fill in and sign a transaction.
function rpcResult(method: string, params: any[]): unknown {
  switch (method) {
    case "eth_chainId": return "0x1";
    case "eth_call": {
      const selector = String(params[0].data).slice(0, 10);
      if (selector === "0x313ce567") return encodeAbiParameters([{ type: "uint8" }], [6]);
      if (selector === "0x95d89b41") return encodeAbiParameters([{ type: "string" }], ["TKN"]);
      return "0x";
    }
    case "eth_getTransactionCount": return "0x0";
    case "eth_estimateGas": return "0x186a0";
    case "eth_maxPriorityFeePerGas": return "0x3b9aca00";
    case "eth_gasPrice": return "0x3b9aca00";
    case "eth_getBlockByNumber": return {
      number: "0x1", hash: `0x${"11".repeat(32)}`, parentHash: `0x${"00".repeat(32)}`, timestamp: "0x1",
      baseFeePerGas: "0x3b9aca00", gasLimit: "0x1c9c380", gasUsed: "0x0", transactions: [],
    };
    case "eth_sendRawTransaction": return TX_HASH;
    default: throw new Error(`unexpected RPC method ${method}`);
  }
}

describe("approve_token_spending", () => {
  const realFetch = globalThis.fetch;
  const saved = { key: process.env.EVM_PRIVATE_KEY, flag: process.env[SIGNING_FLAG] };
  let client: Client;
  let broadcasts = 0;

  beforeAll(async () => {
    client = await connectToolsClient();
  });

  beforeEach(() => {
    process.env[SIGNING_FLAG] = "1";
    process.env.EVM_PRIVATE_KEY = ANVIL_KEY;
    broadcasts = 0;
    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.method === "eth_sendRawTransaction") broadcasts += 1;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: rpcResult(body.method, body.params) }), {
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  afterAll(async () => {
    await client.close();
    for (const [name, value] of [["EVM_PRIVATE_KEY", saved.key], [SIGNING_FLAG, saved.flag]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  test("returns the transaction hash after the approval is broadcast", async () => {
    const result = await client.callTool({
      name: "approve_token_spending",
      arguments: { tokenAddress: TOKEN, spenderAddress: ANVIL_ADDRESS_1, amount: "100" },
    });

    expect(broadcasts).toBe(1);
    expect(resultText(result)).not.toContain("BigInt");
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(resultText(result))).toMatchObject({
      txHash: TX_HASH,
      approvalAmount: "100",
      symbol: "TKN",
      decimals: 6,
    });
  });
});
