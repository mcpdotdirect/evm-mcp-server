import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as viemChains from "viem/chains";
import { base, hyperEvm, xLayerTestnet } from "viem/chains";
import { getChain, getRpcUrl, getSupportedChainCount, getSupportedNetworks, isPublicHttpsUrl, networkNameMap, resetChainRegistry, resolveChainId } from "../src/core/chains.js";
import { EvmError } from "../src/core/errors.js";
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

    await expect(fetchContractABI(ANVIL_ADDRESS, "ethreum")).rejects.toThrow("Unsupported network: ethreum");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("rejects a prototype property name without querying the explorer", async () => {
    process.env.ETHERSCAN_API_KEY = "test";
    const fetchMock = mock(() => Promise.reject(new Error("fetch must not be called")));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    for (const key of ["constructor", "__proto__"]) {
      await expect(fetchContractABI(ANVIL_ADDRESS, key)).rejects.toThrow(`Unsupported network: ${key}`);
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

describe("chain registry from viem plus a chains file", () => {
  const dir = mkdtempSync(join(tmpdir(), "evm-chains-"));
  const write = (name: string, body: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
    return path;
  };

  afterEach(() => resetChainRegistry({}));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("any viem chain resolves by id or export name, with viem's default RPC", () => {
    expect(getChain("hyperEvm").id).toBe(999);
    expect(getChain(4326).name).toBe("MegaETH");
    expect(getRpcUrl("base")).toBe(base.rpcUrls.default.http[0]);
  });

  test("chains from the trimmed backlog resolve by name", () => {
    expect(resolveChainId("megaeth")).toBe(4326);
    expect(resolveChainId("megaeth-testnet")).toBe(6343);
    expect(resolveChainId("plasma")).toBe(9745);
    expect(resolveChainId("xlayer-testnet")).toBe(1952);
    expect(getChain("megaeth-testnet").name).toBe("MegaETH Testnet");
    expect(getChain("plasma").name).toBe("Plasma");
    expect(getChain("plasma-testnet").id).toBe(9746);
    expect(getChain("xlayer").id).toBe(196);
  });

  test("where viem exports several chains with one id, the preferred export or the first by name wins", () => {
    expect(getChain(8453)).toBe(base);
    expect(getChain(1952)).toBe(xLayerTestnet);
    expect(getChain("xlayer-testnet")).toBe(xLayerTestnet);
    expect(getChain(999)).toBe(hyperEvm);
  });

  test("a viem export name resolves to its own network, or is unknown", () => {
    for (const name of ["zoraTestnet", "wanchainTestnet"]) {
      expect(() => getChain(name), name).toThrow("Unsupported network");
    }
    expect(getChain("hyperliquid")).toBe(hyperEvm);
    expect(getChain("x1Testnet")).toBe(xLayerTestnet);
    for (const [key, value] of Object.entries(viemChains)) {
      if (Object.hasOwn(networkNameMap, key.toLowerCase())) continue;
      const exported = value as { id?: number; testnet?: boolean; nativeCurrency?: { symbol: string } };
      let chain;
      try {
        chain = getChain(key);
      } catch {
        continue;
      }
      expect(chain.id, key).toBe(exported.id!);
      expect(Boolean(chain.testnet), key).toBe(Boolean(exported.testnet));
      expect(chain.nativeCurrency.symbol, key).toBe(exported.nativeCurrency!.symbol);
    }
  });

  test("old export names of networks that renamed their token still resolve to them", () => {
    expect(getChain("klaytn").name).toBe("Kaia");
    expect(getChain("klaytnBaobab").id).toBe(1001);
    expect(getChain("omni").name).toBe("Nomina");
    expect(getChain("weaveVMAlphanet").id).toBe(9496);
  });

  test("Goerli, Holesky and the testnets built on them are retired: not listed and not resolved", () => {
    for (const name of ["goerli", "holesky", "optimismGoerli", "baseGoerli", "arbitrumGoerli", "lineaGoerli", "lineaTestnet", "metisGoerli", "morphHolesky", "polygonMumbai"]) {
      expect(() => getChain(name), name).toThrow("Unsupported network");
      expect(getSupportedNetworks()).not.toContain(name);
    }
    expect(() => getChain(5)).toThrow("Unsupported network: 5");
    expect(() => getChain(17000)).toThrow("Unsupported network: 17000");
  });

  test("the chains file adds a chain and its aliases", () => {
    resetChainRegistry({
      EVM_CHAINS_FILE: write("add.json", {
        chains: [{
          id: 777001,
          name: "Devnet",
          aliases: ["Devnet-1"],
          nativeCurrency: { name: "Dev", symbol: "DEV", decimals: 18 },
          rpcUrls: ["https://rpc.devnet.example/"],
        }],
      }),
    });
    expect(resolveChainId("devnet-1")).toBe(777001);
    expect(resolveChainId("DEVNET")).toBe(777001);
    expect(getChain("devnet-1").name).toBe("Devnet");
    expect(getRpcUrl(777001)).toBe("https://rpc.devnet.example/");
    expect(getSupportedNetworks()).toContain("devnet-1");
  });

  test("the chains file can replace a viem chain", () => {
    resetChainRegistry({
      EVM_CHAINS_FILE: write("replace.json", {
        chains: [{ id: 8453, name: "Base (own node)", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://base.node.example/"] }],
      }),
    });
    expect(getRpcUrl("base")).toBe("https://base.node.example/");
    expect(getChain(8453).name).toBe("Base (own node)");
  });

  test("a duplicate id or name inside the chains file is rejected", () => {
    const chain = (id: number, name: string) => ({ id, name, nativeCurrency: { name: "Dev", symbol: "DEV", decimals: 18 }, rpcUrls: ["https://rpc.example/"] });
    expect(() => resetChainRegistry({ EVM_CHAINS_FILE: write("dup-id.json", { chains: [chain(5001, "A"), chain(5001, "B")] }) })).toThrow("duplicate chain id 5001");
    expect(() => resetChainRegistry({ EVM_CHAINS_FILE: write("dup-name.json", { chains: [chain(5001, "Same"), chain(5002, "same")] }) })).toThrow('duplicate name "same"');
  });

  test("an invalid chains file is a CHAIN_CONFIG_INVALID error naming the field", () => {
    const path = write("bad.json", { chains: [{ id: -1, name: "x" }] });
    let error: unknown;
    try {
      resetChainRegistry({ EVM_CHAINS_FILE: path });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EvmError);
    expect((error as EvmError).code).toBe("CHAIN_CONFIG_INVALID");
    expect((error as EvmError).message).toContain("chains.0.id");
    expect(() => resetChainRegistry({ EVM_CHAINS_FILE: write("garbled.json", "{nope") })).toThrow("Cannot read chains file");
  });

  test("a chains file that is not JSON is refused without quoting its contents", () => {
    const path = write("leaky.json", '{"chains":[{"rpcUrls":["https://rpc.example/v2/SECRETKEY123"]}');
    let error: unknown;
    try {
      resetChainRegistry({ EVM_CHAINS_FILE: path });
    } catch (caught) {
      error = caught;
    }
    expect((error as EvmError).code).toBe("CHAIN_CONFIG_INVALID");
    expect((error as EvmError).message).toContain("not valid JSON");
    expect((error as EvmError).message).not.toContain("SECRETKEY123");
    expect((error as EvmError).message).not.toContain("rpc.example");
  });

  test("an unknown name is CHAIN_UNKNOWN and says how to add a chain", () => {
    let error: unknown;
    try {
      resolveChainId("ethreum");
    } catch (caught) {
      error = caught;
    }
    expect((error as EvmError).code).toBe("CHAIN_UNKNOWN");
    expect((error as EvmError).next).toContain("EVM_CHAINS_FILE");
  });

  test("viem dev chains with a loopback RPC do not resolve unless the chains file adds them", () => {
    for (const name of ["anvil", "hardhat", "foundry", "localhost"]) {
      expect(() => getChain(name), name).toThrow("Unsupported network");
    }
    expect(() => getChain(31337)).toThrow("Unsupported network: 31337");
    resetChainRegistry({
      EVM_CHAINS_FILE: write("anvil.json", {
        chains: [{ id: 31337, name: "anvil", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["http://127.0.0.1:8545"] }],
      }),
    });
    expect(getRpcUrl("anvil")).toBe("http://127.0.0.1:8545");
  });

  test("isPublicHttpsUrl rejects plain http and private, loopback and link-local hosts", () => {
    expect(isPublicHttpsUrl("https://mainnet.base.org")).toBe(true);
    expect(isPublicHttpsUrl("https://8.8.8.8/rpc")).toBe(true);
    for (const url of ["http://rpc.example.com", "https://127.0.0.1:8545", "https://10.1.2.3", "https://192.168.1.1", "https://172.20.0.1", "https://169.254.169.254", "https://localhost:8545", "https://[::1]:8545", "https://[fd00::1]", "not a url"]) {
      expect(isPublicHttpsUrl(url), url).toBe(false);
    }
  });

  test("the curated name list stays short", () => {
    const names = getSupportedNetworks();
    expect(names).toContain("ethereum");
    expect(names).not.toContain("hyperevm");
    expect(names.length).toBeLessThan(150);
    expect(getSupportedChainCount()).toBeGreaterThan(500);
  });
});
