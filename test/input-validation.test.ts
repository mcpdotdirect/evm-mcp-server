import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { encodeAbiParameters, encodeFunctionResult, multicall3Abi } from "viem";
import { fetchContractABI } from "../src/core/services/abi.js";
import { parseContractAddress } from "../src/core/services/address.js";
import { writeContract } from "../src/core/services/contracts.js";
import { approveERC20, parseExactAmount, transferERC1155, transferERC20, transferETH } from "../src/core/services/transfer.js";
import { SIGNING_FLAG } from "../src/core/signing.js";
import { ANVIL_ADDRESS, ANVIL_ADDRESS_1, ANVIL_KEY, connectToolsClient, resultText } from "./helpers.js";

// Inputs viem's parseUnits silently reads as zero.
const ZERO_LOOKALIKES = ["", "-", "."];
// USDC on Ethereum in the three accepted spellings, plus one with a broken checksum.
const USDC_CHECKSUM = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDC_LOWER = USDC_CHECKSUM.toLowerCase();
const USDC_UPPER = `0x${USDC_CHECKSUM.slice(2).toUpperCase()}`;
const USDC_BAD_CHECKSUM = "0xa0B86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const PAYABLE_ABI = JSON.stringify([{ type: "function", name: "deposit", inputs: [], outputs: [], stateMutability: "payable" }]);
const VIEW_ABI = JSON.stringify([{ type: "function", name: "name", inputs: [], outputs: [{ type: "string" }], stateMutability: "view" }]);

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
    for (const value of [[1], 1, 1n, null, undefined]) {
      expect(() => parseExactAmount(value as unknown as string, 18)).toThrow("non-negative decimal");
    }
  });

  test("accepts exact amounts, including zero", () => {
    expect(parseExactAmount("0", 6)).toBe(0n);
    expect(parseExactAmount("1.2300000", 6)).toBe(1230000n);
    expect(parseExactAmount("0.000000000000000001", 18)).toBe(1n);
    expect(parseExactAmount("2.000", 0)).toBe(2n);
    expect(parseExactAmount((2n ** 256n - 1n).toString(), 0)).toBe(2n ** 256n - 1n);
    expect(parseExactAmount("000123.4500", 2)).toBe(12345n);
  });

  test("handles very long amount strings in linear time", () => {
    const long = 200_000;
    const started = performance.now();
    expect(() => parseExactAmount(`0.${"0".repeat(long)}1`, 18)).toThrow("rounding is not allowed");
    expect(parseExactAmount(`1.${"0".repeat(long)}`, 18)).toBe(10n ** 18n);
    expect(parseExactAmount(`${"0".repeat(long)}1`, 0)).toBe(1n);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("rejects an oversized whole number by length, before any BigInt conversion", () => {
    // BigInt cannot hold 5,000,000 digits (Bun throws RangeError), so only the length check yields this error.
    const started = performance.now();
    expect(() => parseExactAmount(`1${"0".repeat(5_000_000)}`, 18)).toThrow("uint256");
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("parseContractAddress", () => {
  test("accepts lowercase, uppercase and checksummed hex, returning the checksum form", () => {
    for (const address of [USDC_CHECKSUM, USDC_LOWER, USDC_UPPER]) {
      expect(parseContractAddress(address)).toBe(USDC_CHECKSUM);
    }
  });

  test("rejects empty, malformed and badly checksummed addresses", () => {
    for (const address of ["", "0x", "0x1234", "foo.eth", `0x${"g".repeat(40)}`, `0X${USDC_LOWER.slice(2)}`]) {
      expect(() => parseContractAddress(address)).toThrow("Invalid contract address");
    }
    expect(() => parseContractAddress(USDC_BAD_CHECKSUM)).toThrow("checksum");
  });

  test("rejects an oversized string by length and keeps the error short", () => {
    const huge = `0x${"a".repeat(100_000)}`;
    let message = "";
    try { parseContractAddress(huge); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("Invalid contract address");
    expect(message.length).toBeLessThan(120);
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

  test("transferERC1155 rejects non-integer amounts without any RPC call", async () => {
    for (const amount of [...ZERO_LOOKALIKES, "   ", "0x10", "1.5"]) {
      await expect(transferERC1155(ANVIL_ADDRESS_1, ANVIL_ADDRESS, 1n, amount, ANVIL_KEY)).rejects.toThrow();
    }
    expect(methods).toEqual([]);
  });

  test("writeContract refuses an empty address instead of creating a contract", async () => {
    await expect(writeContract(ANVIL_KEY, { address: "", abi: JSON.parse(PAYABLE_ABI), functionName: "deposit", value: 1n })).rejects.toThrow("Invalid contract address");
    expect(methods).toEqual([]);
  });

  test("writeContract refuses a `to` that would override the validated address", async () => {
    for (const to of [undefined, ANVIL_ADDRESS]) {
      await expect(
        writeContract(ANVIL_KEY, { address: ANVIL_ADDRESS_1, to, abi: JSON.parse(PAYABLE_ABI), functionName: "deposit", value: 1n })
      ).rejects.toThrow("not `to`");
    }
    expect(methods).toEqual([]);
  });

  test("writeContract refuses a value that is not a uint256 bigint", async () => {
    for (const value of ["", "1", 1, -1n, 2n ** 256n]) {
      await expect(
        writeContract(ANVIL_KEY, { address: ANVIL_ADDRESS_1, abi: JSON.parse(PAYABLE_ABI), functionName: "deposit", value })
      ).rejects.toThrow("bigint in wei");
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

  test("rejects a value viem would read as zero before sending, including an empty string", async () => {
    for (const value of ZERO_LOOKALIKES) {
      const result = await client.callTool({
        name: "write_contract",
        arguments: { contractAddress: ANVIL_ADDRESS_1, functionName: "deposit", value, abiJson: PAYABLE_ABI },
      });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain("non-negative decimal");
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test("rejects an empty or malformed contract address even when abiJson is given", async () => {
    for (const contractAddress of ["", "0x1234", USDC_BAD_CHECKSUM]) {
      const result = await client.callTool({
        name: "write_contract",
        arguments: { contractAddress, functionName: "deposit", value: "1", abiJson: PAYABLE_ABI },
      });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain("Invalid contract address");
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test("read_contract and multicall reject a malformed address before any RPC call", async () => {
    for (const contractAddress of ["", "0x1234"]) {
      const read = await client.callTool({ name: "read_contract", arguments: { contractAddress, functionName: "name", abiJson: VIEW_ABI } });
      expect(read.isError).toBe(true);
      expect(resultText(read)).toContain("Invalid contract address");

      const readNoAbi = await client.callTool({ name: "read_contract", arguments: { contractAddress, functionName: "name" } });
      expect(readNoAbi.isError).toBe(true);
      expect(resultText(readNoAbi)).toContain("Invalid contract address");

      const strict = await client.callTool({ name: "multicall", arguments: { calls: [{ contractAddress, functionName: "name" }], allowFailure: false } });
      expect(strict.isError).toBe(true);
      expect(resultText(strict)).toContain("Invalid contract address");

      const lenient = await client.callTool({ name: "multicall", arguments: { calls: [{ contractAddress, functionName: "name" }] } });
      expect(lenient.isError).toBeFalsy();
      expect(JSON.parse(resultText(lenient))).toMatchObject({ failedCalls: 1, results: [{ status: "failure" }] });
      expect(resultText(lenient)).toContain("Invalid contract address");

      const misspelled = await client.callTool({ name: "multicall", arguments: { calls: [{ contractAddress, functionName: "name" }], network: "ethereun" } });
      expect(misspelled.isError).toBe(true);
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test("multicall with an empty batch still goes through the service checks", async () => {
    const result = await client.callTool({ name: "multicall", arguments: { calls: [], allowFailure: false, network: "filecoin-calibration" } });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("multicall3");
  });

  test("multicall with allowFailure still runs the valid calls around a malformed one", async () => {
    const nameResult = encodeAbiParameters([{ type: "string" }], ["USD Coin"]);
    let rpcCalls = 0;
    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const result = encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: [{ success: true, returnData: nameResult }] });
      rpcCalls += 1;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;

    const result = await client.callTool({
      name: "multicall",
      arguments: {
        calls: [
          { contractAddress: "0x1234", functionName: "name", abiJson: VIEW_ABI },
          { contractAddress: USDC_LOWER, functionName: "name", abiJson: VIEW_ABI },
        ],
      },
    });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(resultText(result));
    expect(parsed).toMatchObject({ totalCalls: 2, successfulCalls: 1, failedCalls: 1 });
    expect(parsed.results[0]).toMatchObject({ contractAddress: "0x1234", status: "failure" });
    expect(parsed.results[1]).toMatchObject({ status: "success", result: "USD Coin" });
    expect(rpcCalls).toBe(1);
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

  test("queries the explorer with the checksum form of an uppercase address", async () => {
    process.env.ETHERSCAN_API_KEY = "test";
    let requested = "";
    globalThis.fetch = mock((url: string) => {
      requested = url;
      return Promise.resolve(new Response(JSON.stringify({ status: "1", result: "[]" })));
    }) as unknown as typeof fetch;

    await fetchContractABI(USDC_UPPER as `0x${string}`, "ethereum");
    expect(new URL(requested).searchParams.get("address")).toBe(USDC_CHECKSUM);
  });
});
