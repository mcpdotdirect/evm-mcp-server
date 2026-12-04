/**
 * balances against a fake RPC: native and ERC-20 balances in one Multicall3 batch or one call at a
 * time, allowances, NFT owners and URIs, input checked before any call, and node failures that
 * must not read as "not a token".
 */
import { afterEach, describe, expect, test } from "bun:test";
import { erc20Abi, maxUint256, parseAbi } from "viem";
import { setTransportProvider } from "../src/core/services/clients.js";
import { balancesTool } from "../src/core/tools/balances.js";
import { fakeChain, MULTICALL3 } from "./support/fake-chain.js";

const OWNER = "0x1111111111111111111111111111111111111111";
const SPENDER = "0x2222222222222222222222222222222222222222";
const USDC = "0x3333333333333333333333333333333333333333";
const WETH = "0x4444444444444444444444444444444444444444";
const NOT_TOKEN = "0x5555555555555555555555555555555555555555";
const NFT = "0x6666666666666666666666666666666666666666";
/** Past Base's Multicall3 deployment at block 5022. */
const LATER = 10_000n;

afterEach(() => setTransportProvider());

function erc20(symbol: string, decimals: number, balance: bigint, allowance = 0n) {
  return {
    abi: erc20Abi,
    handle: (name: string) => ({ symbol, decimals, balanceOf: balance, allowance })[name],
  };
}

const tokens = () => ({
  [USDC]: erc20(`USDC${String.fromCodePoint(0x202e)}`, 6, 1_234_567_890n, maxUint256),
  [WETH]: erc20("WETH", 18, 5n * 10n ** 17n, 10n ** 18n),
  [NOT_TOKEN]: { abi: parseAbi(["function owner() view returns (address)"]), handle: () => OWNER },
});

describe("balances", () => {
  test("native and ERC-20 balances in one Multicall3 call, with a contract that is not a token", async () => {
    const seen = fakeChain({ calls: tokens(), balances: { [OWNER]: 2n * 10n ** 18n }, blockNumber: LATER });
    const result = await balancesTool.run({ chain: "base", owner: OWNER, tokens: [USDC, WETH, NOT_TOKEN] });
    expect(seen).toEqual([MULTICALL3]);
    expect(result.data).toMatchObject({
      owner: OWNER,
      native: { symbol: "ETH", balance: { raw: "2000000000000000000", decimals: 18, formatted: "2" } },
      tokens: [
        { address: USDC, symbol: "USDC", decimals: 6, balance: { raw: "1234567890", formatted: "1234.56789" } },
        { address: WETH, symbol: "WETH", decimals: 18, balance: { formatted: "0.5" } },
        { address: NOT_TOKEN, error: "does not answer as an ERC-20 token" },
      ],
    });
    expect(result.summary).toBe([
      `${OWNER} at block 10,000 on Base holds 2 ETH.`,
      `"USDC" (unverified, 0x333333...3333): 1,234.56789.`,
      `"WETH" (unverified, 0x444444...4444): 0.5.`,
      `an unnamed token (0x555555...5555): does not answer as an ERC-20 token.`,
    ].join("\n"));
    expect(result.meta).toMatchObject({ chainId: 8453, blockNumber: "10000" });
  });

  test("before Multicall3 exists, and when the batch fails as a whole, each call goes alone", async () => {
    const before = fakeChain({ calls: tokens() });
    const early = await balancesTool.run({ chain: "base", owner: OWNER, tokens: [WETH] });
    expect(before).not.toContain(MULTICALL3);
    expect(early.data).toMatchObject({ tokens: [{ symbol: "WETH", balance: { formatted: "0.5" } }] });

    const failed = fakeChain({ calls: tokens(), blockNumber: LATER, failMulticall: true });
    const fallback = await balancesTool.run({ chain: "base", owner: OWNER, tokens: [WETH, NOT_TOKEN] });
    expect(failed[0]).toBe(MULTICALL3);
    expect(failed.slice(1)).toContain(WETH.toLowerCase());
    expect(fallback.data).toMatchObject({ tokens: [{ symbol: "WETH" }, { error: "does not answer as an ERC-20 token" }] });
  });

  test("allowances for a spender, with an unlimited approval named as such", async () => {
    fakeChain({ calls: tokens(), blockNumber: LATER });
    const result = await balancesTool.run({ chain: "base", owner: OWNER, tokens: [USDC, WETH], spender: SPENDER });
    expect(result.data).toMatchObject({
      spender: SPENDER,
      tokens: [
        { allowance: { raw: maxUint256.toString(), unlimited: true } },
        { allowance: { formatted: "1", unlimited: false } },
      ],
    });
    expect(result.summary).toContain(`"USDC" (unverified, 0x333333...3333): 1,234.56789; warning: ${SPENDER} may already spend an unlimited amount of this token, a standing permission worth reviewing.`);
    expect(result.summary).toContain(`"WETH" (unverified, 0x444444...4444): 0.5; ${SPENDER} may spend 1.`);
  });

  test("an allowance that does not answer is said, not read as none", async () => {
    const noAllowance = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
    fakeChain({ calls: { [USDC]: { abi: noAllowance, handle: (name) => (name === "decimals" ? 6 : name === "symbol" ? "USDC" : 5n) } }, blockNumber: LATER });
    const result = await balancesTool.run({ chain: "base", owner: OWNER, tokens: [USDC], spender: SPENDER });
    expect(result.data).toMatchObject({ tokens: [{ symbol: "USDC", balance: { raw: "5" }, allowance: null }] });
    expect(result.summary).toContain(`"USDC" (unverified, 0x333333...3333): 0.000005; allowance() did not answer for ${SPENDER}.`);
  });

  test("a batch where every call reverts is checked one call at a time", async () => {
    const seen = fakeChain({ calls: tokens(), blockNumber: LATER });
    const result = await balancesTool.run({ chain: "base", owner: OWNER, tokens: [NOT_TOKEN] });
    expect(seen).toEqual([MULTICALL3, NOT_TOKEN, NOT_TOKEN, NOT_TOKEN]);
    expect(result.data).toMatchObject({ tokens: [{ error: "does not answer as an ERC-20 token" }] });
  });

  test("decimals above 255 is not a token", async () => {
    const wide = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint256)", "function symbol() view returns (string)"]);
    fakeChain({ calls: { [USDC]: { abi: wide, handle: (name) => (name === "decimals" ? 300n : name === "symbol" ? "BIG" : 1n) } } });
    const result = await balancesTool.run({ chain: "base", owner: OWNER, tokens: [USDC] });
    expect(result.data).toMatchObject({ tokens: [{ address: USDC, error: "does not answer as an ERC-20 token" }] });
  });

  test("a node failure is an error, not a token that does not answer", async () => {
    fakeChain({ calls: tokens(), down: true });
    await expect(balancesTool.run({ chain: "base", owner: OWNER, tokens: [USDC] })).rejects.toMatchObject({ code: "RPC_UNAVAILABLE", retriable: true });
    fakeChain({ calls: tokens(), down: "internal", blockNumber: LATER });
    await expect(balancesTool.run({ chain: "base", owner: OWNER, tokens: [USDC, WETH] })).rejects.toMatchObject({ code: "RPC_ERROR", retriable: true });
  });

  test("input is checked before any call", async () => {
    const seen = fakeChain({});
    const cases = [
      {},
      { owner: "not an address" },
      { owner: "bad..eth" },
      { owner: OWNER, tokens: ["0x12"] },
      { owner: OWNER, spender: SPENDER },
      { owner: OWNER, contract: NFT },
      { tokenId: "1" },
      { contract: NFT, tokenId: "1", tokens: [USDC] },
      { contract: NFT, tokenId: (2n ** 256n).toString() },
      { owner: OWNER, tokens: [USDC], spender: "nobody" },
    ];
    for (const input of cases) {
      await expect(balancesTool.run({ chain: "base", ...input })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(seen).toEqual([]);
  });
});

describe("balances for an NFT", () => {
  const erc721 = parseAbi([
    "function supportsInterface(bytes4) view returns (bool)",
    "function ownerOf(uint256) view returns (address)",
    "function tokenURI(uint256) view returns (string)",
    "function name() view returns (string)",
  ]);
  const erc1155 = parseAbi([
    "function supportsInterface(bytes4) view returns (bool)",
    "function uri(uint256) view returns (string)",
    "function balanceOf(address, uint256) view returns (uint256)",
  ]);

  test("an ERC-721 token's owner and URI, checked against a given owner", async () => {
    fakeChain({
      calls: {
        [NFT]: {
          abi: erc721,
          handle: (name, args) => {
            if (name === "supportsInterface") return args[0] === "0x80ac58cd";
            if (name === "ownerOf") {
              if (args[0] !== 7n) throw new Error("nonexistent token");
              return OWNER;
            }
            return name === "name" ? "Punks" : `ipfs://meta/7${String.fromCodePoint(0x200b)}`;
          },
        },
      },
    });
    const result = await balancesTool.run({ chain: "base", contract: NFT, tokenId: "7" });
    expect(result.data).toEqual({ contract: NFT, tokenId: "7", standard: "ERC-721", name: "Punks", holder: OWNER, tokenURI: "ipfs://meta/7" });
    expect(result.summary).toBe(`Token 7 of "Punks" (${NFT}) is an ERC-721 token owned by ${OWNER}, with token URI "ipfs://meta/7". Read at block 100 on Base.`);

    const other = await balancesTool.run({ chain: "base", contract: NFT, tokenId: "7", owner: SPENDER });
    expect(other.data).toMatchObject({ ownedByOwner: false });
    expect(other.summary).toContain(`owned by ${OWNER}, not ${SPENDER}`);

    await expect(balancesTool.run({ chain: "base", contract: NFT, tokenId: "8" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("an ERC-1155 token's URI and the owner's balance", async () => {
    fakeChain({
      calls: {
        [NFT]: {
          abi: erc1155,
          handle: (name, args) => (name === "supportsInterface" ? args[0] === "0xd9b67a26" : name === "uri" ? "https://example.com/{id}.json" : 3n),
        },
      },
    });
    const result = await balancesTool.run({ chain: "base", contract: NFT, tokenId: "1", owner: OWNER });
    expect(result.data).toEqual({ contract: NFT, tokenId: "1", standard: "ERC-1155", uri: "https://example.com/{id}.json", owner: OWNER, balance: "3" });
    expect(result.summary).toBe(`Token 1 of ${NFT} is an ERC-1155 token with URI "https://example.com/{id}.json". ${OWNER} holds 3. Read at block 100 on Base.`);
  });

  test("a contract that reports both standards is read as ERC-721", async () => {
    fakeChain({ calls: { [NFT]: { abi: erc721, handle: (name) => (name === "supportsInterface" ? true : name === "ownerOf" ? OWNER : "") } } });
    const result = await balancesTool.run({ chain: "base", contract: NFT, tokenId: "1" });
    expect(result.data).toMatchObject({ standard: "ERC-721", holder: OWNER });
  });

  test("a node failure is an error, not a contract that is neither standard", async () => {
    fakeChain({ calls: { [NFT]: { abi: erc721, handle: () => OWNER } }, down: true });
    await expect(balancesTool.run({ chain: "base", contract: NFT, tokenId: "1" })).rejects.toMatchObject({ code: "RPC_UNAVAILABLE", retriable: true });
  });

  test("a contract that is neither standard is invalid input", async () => {
    fakeChain({ calls: { [NFT]: erc20("X", 18, 0n) } });
    await expect(balancesTool.run({ chain: "base", contract: NFT, tokenId: "1" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
