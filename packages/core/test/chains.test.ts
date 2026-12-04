import { afterEach, describe, expect, mock, test } from "bun:test";
import { getChain, getRpcUrl, resolveChainId } from "../src/chains.js";
import { fetchContractABI } from "../src/services/abi.js";

// anvil's well-known account #0, used only as a syntactically valid address.
const ANVIL_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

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

describe("network lookups ignore Object.prototype", () => {
  const PROTOTYPE_KEYS = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf"];

  test("resolveChainId, getChain and getRpcUrl throw for prototype property names", () => {
    for (const key of PROTOTYPE_KEYS) {
      expect(() => resolveChainId(key), key).toThrow(`Unsupported network: ${key}`);
      expect(() => getChain(key), key).toThrow(`Unsupported network: ${key}`);
      expect(() => getRpcUrl(key), key).toThrow(`Unsupported network: ${key}`);
    }
  });
});

describe("chain id validation", () => {
  test("rejects ids that are not positive safe integers", () => {
    for (const id of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => resolveChainId(id), String(id)).toThrow("Unsupported network");
    }
    for (const id of ["0", "00", "999999999999999999999999"]) {
      expect(() => resolveChainId(id), id).toThrow(`Unsupported network: ${id}`);
    }
  });

  test("an unknown but well-formed numeric id still passes through resolveChainId", () => {
    expect(resolveChainId("99999")).toBe(99999);
  });
});

describe("getChain accepts a chain id as a string, like resolveChainId and getRpcUrl", () => {
  test("numeric strings resolve to the same chain as the number", () => {
    for (const id of [1, 10, 8453]) {
      expect(getChain(String(id)).id).toBe(id);
      expect(getChain(String(id))).toBe(getChain(id));
      expect(getRpcUrl(String(id))).toBe(getRpcUrl(id));
    }
  });

  test("an unknown numeric string still throws", () => {
    expect(() => getChain("99999999")).toThrow("Unsupported network: 99999999");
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

  test("rejects a prototype property name without querying the explorer", async () => {
    process.env.ETHERSCAN_API_KEY = "test";
    const fetchMock = mock(() => Promise.reject(new Error("fetch must not be called")));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    for (const key of ["constructor", "__proto__"]) {
      await expect(fetchContractABI(ANVIL_ADDRESS, key)).rejects.toThrow(`Network "${key}" is not supported`);
    }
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
