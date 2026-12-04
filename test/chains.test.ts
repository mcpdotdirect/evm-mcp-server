import { afterEach, describe, expect, mock, test } from "bun:test";
import { getChain, getRpcUrl, resolveChainId } from "../src/core/chains.js";
import { fetchContractABI } from "../src/core/services/abi.js";
import { ANVIL_ADDRESS } from "./helpers.js";

describe("network resolution never falls back to mainnet", () => {
  test("known names and numeric ids still resolve", () => {
    expect(resolveChainId("ethereum")).toBe(1);
    expect(resolveChainId("Base")).toBe(8453);
    expect(resolveChainId("10")).toBe(10);
    expect(resolveChainId(137)).toBe(137);
  });

  test("an unknown or misspelled name throws", () => {
    expect(() => resolveChainId("ethreum")).toThrow("Unsupported network: ethreum");
    expect(() => resolveChainId("mybank")).toThrow("Unsupported network: mybank");
    expect(() => resolveChainId("10abc")).toThrow("Unsupported network: 10abc");
  });

  test("getChain and getRpcUrl throw for an unknown chain id", () => {
    expect(() => getChain(99999999)).toThrow("Unsupported network: 99999999");
    expect(() => getRpcUrl(99999999)).toThrow("Unsupported network: 99999999");
    expect(() => getRpcUrl("ethreum")).toThrow("Unsupported network: ethreum");
  });
});

describe("fetchContractABI", () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.ETHERSCAN_API_KEY;

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ETHERSCAN_API_KEY; else process.env.ETHERSCAN_API_KEY = realKey;
  });

  test("rejects an unknown network without querying the explorer", async () => {
    process.env.ETHERSCAN_API_KEY = "test";
    const fetchMock = mock(() => Promise.reject(new Error("fetch must not be called")));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(fetchContractABI(ANVIL_ADDRESS, "ethreum")).rejects.toThrow('Network "ethreum" is not supported');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("queries the chain that was asked for", async () => {
    process.env.ETHERSCAN_API_KEY = "test";
    let requested = "";
    globalThis.fetch = mock((url: string) => {
      requested = url;
      return Promise.resolve(new Response(JSON.stringify({ status: "1", result: "[]" })));
    }) as unknown as typeof fetch;

    await fetchContractABI(ANVIL_ADDRESS, "base");
    expect(new URL(requested).searchParams.get("chainid")).toBe("8453");
  });
});
