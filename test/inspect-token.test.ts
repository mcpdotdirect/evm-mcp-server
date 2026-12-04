/**
 * inspect and token against a fake RPC: each proxy pattern, delegated wallets, ENS checks, tokens
 * with bytes32 metadata, and node failures that must not read as "not a proxy" or "not a token".
 */
import { afterEach, describe, expect, test } from "bun:test";
import { pad, parseAbi, stringToHex, type Hex } from "viem";
import { setExplorerFetch } from "../src/core/explorers.js";
import { setTransportProvider } from "../src/core/services/clients.js";
import { partyText, primaryName, resolveName, resolveParty, type EnsClient } from "../src/core/ens.js";
import { inspectTool } from "../src/core/tools/inspect.js";
import { tokenTool } from "../src/core/tools/token.js";
import { fakeChain } from "./support/fake-chain.js";

const TARGET = "0x1111111111111111111111111111111111111111";
const IMPL = "0x2222222222222222222222222222222222222222";
const BEACON = "0x3333333333333333333333333333333333333333";
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";

function noExplorer() {
  setExplorerFetch(async () => new Response("{}", { status: 404 }));
}

afterEach(() => {
  setTransportProvider();
  setExplorerFetch();
});

describe("inspect", () => {
  test("a wallet, and a wallet delegated by EIP-7702", async () => {
    noExplorer();
    fakeChain({ code: { [IMPL]: `0xef0100${TARGET.slice(2)}` } });
    expect((await inspectTool.run({ chain: "base", target: TARGET })).data).toMatchObject({ address: TARGET, kind: "wallet", ens: null });
    const delegated = await inspectTool.run({ chain: "base", target: IMPL });
    expect(delegated.data).toMatchObject({ kind: "delegated wallet", delegate: TARGET });
    expect(delegated.summary).toStartWith(`${IMPL} on Base is a wallet delegated to ${TARGET}.`);
  });

  test("ERC-1967 with an admin, a beacon, an ERC-1167 clone and a Diamond", async () => {
    noExplorer();
    const word = (address: string) => pad(address as Hex);
    const facets = parseAbi(["function facetAddresses() view returns (address[])"]);
    fakeChain({
      code: { [TARGET]: "0x60", [BEACON]: "0x60", [IMPL]: `0x363d3d373d3d3d363d73${TARGET.slice(2)}5af43d82803e903d91602b57fd5bf3`, "0x4444444444444444444444444444444444444444": "0x60" },
      storage: { [`${TARGET}:${IMPLEMENTATION_SLOT}`]: word(IMPL), [`${TARGET}:${ADMIN_SLOT}`]: word(BEACON), [`${BEACON}:${BEACON_SLOT}`]: word(TARGET) },
      calls: {
        [TARGET]: { abi: parseAbi(["function implementation() view returns (address)"]), handle: () => IMPL },
        "0x4444444444444444444444444444444444444444": { abi: facets, handle: () => [TARGET, IMPL] },
      },
    });
    expect((await inspectTool.run({ chain: "base", target: TARGET })).data).toMatchObject({ proxy: { kind: "ERC-1967", implementation: IMPL, admin: BEACON }, verified: false });
    expect((await inspectTool.run({ chain: "base", target: BEACON })).data).toMatchObject({ proxy: { kind: "ERC-1967 beacon", beacon: TARGET, implementation: IMPL } });
    expect((await inspectTool.run({ chain: "base", target: IMPL })).data).toMatchObject({ proxy: { kind: "ERC-1167 minimal", implementation: TARGET } });
    const diamond = await inspectTool.run({ chain: "base", target: "0x4444444444444444444444444444444444444444" });
    expect(diamond.data).toMatchObject({ proxy: { kind: "Diamond", facets: [TARGET, IMPL], facetCount: 2 } });
    expect(diamond.summary).toContain("a Diamond proxy, 2 facets; not verified.");
  });

  test("a node failure while probing is an error, not 'not a proxy', including a -32603 that viem reports as a revert", async () => {
    noExplorer();
    fakeChain({ code: { [TARGET]: "0x60" }, down: true });
    await expect(inspectTool.run({ chain: "base", target: TARGET })).rejects.toMatchObject({ retriable: true });
    fakeChain({ code: { [TARGET]: "0x60" }, down: "internal" });
    await expect(inspectTool.run({ chain: "base", target: TARGET })).rejects.toMatchObject({ code: "RPC_ERROR", retriable: true });
  });

  test("a PUSH0 clone, a slot whose upper bytes are set, and a Diamond with more facets than shown", async () => {
    noExplorer();
    const many = Array.from({ length: 25 }, (_, index) => `0x${(index + 1).toString(16).padStart(40, "0")}`);
    fakeChain({
      code: { [TARGET]: `0x365f5f375f5f365f73${IMPL.slice(2)}5af43d5f5f3e6029573d5ffd5b3d5ff3`, [IMPL]: "0x60", [BEACON]: "0x60" },
      storage: { [`${IMPL}:${IMPLEMENTATION_SLOT}`]: `0x01${"00".repeat(11)}${TARGET.slice(2)}` },
      calls: { [BEACON]: { abi: parseAbi(["function facetAddresses() view returns (address[])"]), handle: () => many } },
    });
    expect((await inspectTool.run({ chain: "base", target: TARGET })).data).toMatchObject({ proxy: { kind: "ERC-1167 minimal", from: "chain", implementation: IMPL } });
    expect((await inspectTool.run({ chain: "base", target: IMPL })).data).not.toHaveProperty("proxy");
    const diamond = await inspectTool.run({ chain: "base", target: BEACON });
    expect(diamond.data).toMatchObject({ proxy: { kind: "Diamond", facetCount: 25 } });
    expect((diamond.data as { proxy: { facets: string[] } }).proxy.facets).toHaveLength(20);
    expect(diamond.truncated).toBe(true);
  });

  test("a failed ENS lookup is flagged, not shown as 'no name'", async () => {
    noExplorer();
    fakeChain({ down: true });
    const result = await inspectTool.run({ chain: "base", target: TARGET });
    expect(result.data).toMatchObject({ kind: "wallet", ens: null, ensLookupFailed: true });
    expect(result.summary).toContain("The ENS lookup failed (ENS read on Ethereum mainnet at its latest block).");
  });

  test("bad input fails before any network call", async () => {
    await expect(inspectTool.run({ chain: "base", target: "not an address" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(inspectTool.run({ chain: "base", target: "bad..eth" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("ENS", () => {
  const stub = (names: Record<string, string | null>, addresses: Record<string, string | null>): EnsClient => ({
    getEnsName: (async ({ address }: { address: string }) => names[address] ?? null) as EnsClient["getEnsName"],
    getEnsAddress: (async ({ name }: { name: string }) => addresses[name] ?? null) as EnsClient["getEnsAddress"],
  });

  test("a primary name shows only when it resolves back to the same address", async () => {
    expect(await primaryName(TARGET, undefined, stub({ [TARGET]: "alice.eth" }, { "alice.eth": TARGET }))).toBe("alice.eth");
    expect(await primaryName(TARGET, undefined, stub({ [TARGET]: "alice.eth" }, { "alice.eth": IMPL }))).toBeUndefined();
    expect(await primaryName(TARGET, undefined, stub({ [TARGET]: "bad..eth" }, {}))).toBeUndefined();
    expect(await primaryName(TARGET, undefined, stub({}, {}))).toBeUndefined();
  });

  test("a name with no address is NOT_FOUND", async () => {
    await expect(resolveName("nobody.eth", undefined, stub({}, {}))).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("a party for funds off mainnet resolves through the name's record for that chain", async () => {
    const asked: unknown[] = [];
    const client: EnsClient = {
      getEnsName: (async () => null) as EnsClient["getEnsName"],
      getEnsAddress: (async ({ coinType }: { coinType?: bigint }) => { asked.push(coinType); return coinType === undefined ? TARGET : null; }) as EnsClient["getEnsAddress"],
    };
    const party = await resolveParty({ name: "alice.eth" }, 1, 100n, { forChain: true, client });
    expect(partyText(party, 1)).toBe(`"alice.eth" (${TARGET})`);
    await expect(resolveParty({ name: "alice.eth" }, 8453, 100n, { forChain: true, client }))
      .rejects.toMatchObject({ code: "NOT_FOUND", detail: '"alice.eth" has no address on ENS for this chain' });
    expect(asked).toEqual([undefined, 0x80000000n | 8453n]);
    const onBase = await resolveParty({ name: "alice.eth" }, 8453, 100n, { forChain: true, client: stub({}, { "alice.eth": IMPL }) });
    expect(partyText(onBase, 8453)).toBe(`"alice.eth" (${IMPL}, the name's ENS record for this chain)`);
  });

  test("a chain record that is not an address, or a chain ENS has no record type for, is refused", async () => {
    const raw = (value: string): EnsClient => ({ getEnsName: (async () => null) as EnsClient["getEnsName"], getEnsAddress: (async () => value) as EnsClient["getEnsAddress"] });
    await expect(resolveParty({ name: "alice.eth" }, 8453, 100n, { forChain: true, client: raw(`0x${"11".repeat(32)}`) }))
      .rejects.toMatchObject({ code: "NOT_FOUND", detail: '"alice.eth" has an ENS record for this chain that is not an address' });
    const lower = await resolveParty({ name: "alice.eth" }, 8453, 100n, { forChain: true, client: raw("0x52908400098527886e0f7030069857d2e4169ee7") });
    expect(lower.address).toBe("0x52908400098527886E0F7030069857D2E4169EE7");
    await expect(resolveParty({ name: "alice.eth" }, 2 ** 31, 100n, { forChain: true, client: raw(TARGET) }))
      .rejects.toMatchObject({ code: "INVALID_INPUT", detail: `ENS has no record type for chain ${2 ** 31}` });
  });
});

describe("token", () => {
  const bytes32 = parseAbi(["function name() view returns (bytes32)", "function symbol() view returns (bytes32)", "function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)"]);

  test("reads bytes32 metadata, sanitizes it, and groups the supply exactly", async () => {
    noExplorer();
    fakeChain({
      code: { [TARGET]: "0x60" },
      calls: {
        [TARGET]: {
          abi: bytes32,
          handle: (name) => name === "name" ? stringToHex(`Maker${String.fromCodePoint(0x202e)}`, { size: 32 }) : name === "symbol" ? stringToHex("MKR", { size: 32 }) : name === "decimals" ? 18 : 1234567890123456789012345678n,
        },
      },
    });
    const result = await tokenTool.run({ chain: "base", address: TARGET });
    expect(result.data).toMatchObject({ name: "Maker", symbol: "MKR", decimals: 18, totalSupply: { raw: "1234567890123456789012345678", formatted: "1234567890.123456789012345678" }, verified: false });
    expect(result.summary).toBe(`"MKR" (${TARGET}) on Base is "Maker", with 18 decimals and a total supply of 1,234,567,890.123456789012345678 "MKR", at block 100 on Base. Not verified.`);
  });

  test("an address with no code, and a contract that is not a token", async () => {
    noExplorer();
    fakeChain({ code: { [IMPL]: "0x60" } });
    await expect(tokenTool.run({ chain: "base", address: TARGET })).rejects.toMatchObject({ code: "INVALID_INPUT", detail: expect.stringContaining("has no code") });
    await expect(tokenTool.run({ chain: "base", address: IMPL })).rejects.toMatchObject({ code: "INVALID_INPUT", detail: expect.stringContaining("not an ERC-20 token") });
  });

  test("decimals above 255 is not a token, and a missing totalSupply is said", async () => {
    noExplorer();
    const abi = parseAbi(["function decimals() view returns (uint256)", "function symbol() view returns (string)"]);
    let decimals = 1000n;
    fakeChain({ code: { [TARGET]: "0x60" }, calls: { [TARGET]: { abi, handle: (name) => (name === "decimals" ? decimals : "T") } } });
    await expect(tokenTool.run({ chain: "base", address: TARGET })).rejects.toMatchObject({ code: "INVALID_INPUT", detail: expect.stringContaining("which is not a uint8") });
    decimals = 6n;
    const result = await tokenTool.run({ chain: "base", address: TARGET });
    expect(result.data).not.toHaveProperty("totalSupply");
    expect(result.summary).toContain("with 6 decimals (totalSupply() did not answer)");
  });

  test("a node failure is an error, not 'not a token'", async () => {
    noExplorer();
    fakeChain({ code: { [TARGET]: "0x60" }, down: true });
    await expect(tokenTool.run({ chain: "base", address: TARGET })).rejects.toMatchObject({ retriable: true });
  });
});
