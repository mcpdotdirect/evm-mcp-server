import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { encodeAbiParameters } from "viem";
import { fetchContractABI } from "../src/core/services/abi.js";
import { approveERC20, parseExactAmount, transferERC20, transferETH } from "../src/core/services/transfer.js";
import { SIGNING_FLAG } from "../src/core/signing.js";
import { ANVIL_ADDRESS, ANVIL_ADDRESS_1, ANVIL_KEY, connectToolsClient, resultText } from "./helpers.js";

// Inputs viem's parseUnits silently reads as zero.
const ZERO_LOOKALIKES = ["", "-", "."];

describe("parseExactAmount", () => {
  test("rejects rounding, malformed amounts and uint256 overflow", () => {
    for (const value of ["0.0000006", "0.0000004", "1.0000006"]) {
      expect(() => parseExactAmount(value, 6)).toThrow("rounding is not allowed");
    }
    for (const value of [...ZERO_LOOKALIKES, "-1", "1e6", "NaN", " 1", "1.", ".5", "1,000"]) {
      expect(() => parseExactAmount(value, 18)).toThrow("non-negative decimal");
    }
    expect(() => parseExactAmount((2n ** 256n).toString(), 0)).toThrow("uint256");
    expect(() => parseExactAmount("1", 1.5)).toThrow("Invalid token decimals");
  });

  test("accepts exact amounts, including zero", () => {
    expect(parseExactAmount("0", 6)).toBe(0n);
    expect(parseExactAmount("1.2300000", 6)).toBe(1230000n);
    expect(parseExactAmount("0.000000000000000001", 18)).toBe(1n);
    expect(parseExactAmount("2.000", 0)).toBe(2n);
    expect(parseExactAmount((2n ** 256n - 1n).toString(), 0)).toBe(2n ** 256n - 1n);
  });
});

describe("transfers refuse malformed amounts before sending", () => {
  const realFetch = globalThis.fetch;
  const savedFlag = process.env[SIGNING_FLAG];
  let methods: string[] = [];

  beforeEach(() => {
    process.env[SIGNING_FLAG] = "1";
    methods = [];
    // Stand-in RPC: a token with 6 decimals and symbol "TKN". Records every method called.
    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      methods.push(body.method);
      const selector = body.method === "eth_call" ? String(body.params[0].data).slice(0, 10) : "";
      const result = selector === "0x313ce567"
        ? encodeAbiParameters([{ type: "uint8" }], [6])
        : selector === "0x95d89b41"
          ? encodeAbiParameters([{ type: "string" }], ["TKN"])
          : "0x";
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (savedFlag === undefined) delete process.env[SIGNING_FLAG]; else process.env[SIGNING_FLAG] = savedFlag;
  });

  test("transferETH rejects zero lookalikes and extra decimals without any RPC call", async () => {
    for (const amount of [...ZERO_LOOKALIKES, "0.0000000000000000001"]) {
      await expect(transferETH(ANVIL_KEY, ANVIL_ADDRESS_1, amount)).rejects.toThrow();
    }
    expect(methods).toEqual([]);
  });

  test("transferERC20 and approveERC20 reject amounts the token cannot represent", async () => {
    for (const send of [transferERC20, approveERC20]) {
      await expect(send(ANVIL_ADDRESS_1, ANVIL_ADDRESS, "1.0000001", ANVIL_KEY)).rejects.toThrow("rounding is not allowed");
      await expect(send(ANVIL_ADDRESS_1, ANVIL_ADDRESS, ".", ANVIL_KEY)).rejects.toThrow("non-negative decimal");
    }
    expect(methods.every((method) => method === "eth_call")).toBe(true);
  });
});

describe("write_contract value", () => {
  const realFetch = globalThis.fetch;
  const saved = { key: process.env.EVM_PRIVATE_KEY, flag: process.env[SIGNING_FLAG] };
  let client: Client;

  beforeAll(async () => {
    client = await connectToolsClient();
  });

  beforeEach(() => {
    process.env[SIGNING_FLAG] = "1";
    process.env.EVM_PRIVATE_KEY = ANVIL_KEY;
    globalThis.fetch = mock(() => Promise.reject(new Error("fetch must not be called"))) as unknown as typeof fetch;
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

  test("rejects a value viem would read as zero before sending", async () => {
    const abiJson = JSON.stringify([{ type: "function", name: "deposit", inputs: [], outputs: [], stateMutability: "payable" }]);
    for (const value of ["-", "."]) {
      const result = await client.callTool({
        name: "write_contract",
        arguments: { contractAddress: ANVIL_ADDRESS_1, functionName: "deposit", value, abiJson },
      });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain("non-negative decimal");
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe("fetchContractABI address check", () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.ETHERSCAN_API_KEY;

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ETHERSCAN_API_KEY; else process.env.ETHERSCAN_API_KEY = realKey;
  });

  test("rejects a malformed address without querying the explorer", async () => {
    process.env.ETHERSCAN_API_KEY = "test";
    const fetchMock = mock(() => Promise.reject(new Error("fetch must not be called")));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    for (const address of ["0x1234", "foo.eth", `0x${"g".repeat(40)}`]) {
      await expect(fetchContractABI(address as `0x${string}`, "ethereum")).rejects.toThrow("Invalid contract address");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
