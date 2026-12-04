/**
 * The known-token and known-spender registry: the labels a summary shows for a token or a spender.
 * These decide whether something is named as itself or flagged as only wearing a symbol, so they
 * are the safety-labelling layer and are tested against the vendored lists directly, no network.
 */
import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import { knownSpender, knownToken, shortAddress, spenderName, tokenName, tokenShortLabel } from "../src/core/registry.js";

const USDC_ETH = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as Address;
const PERMIT2_ZKSYNC = "0x0000000000225e31D15943971F47aD3022F714Fa" as Address;
const NOT_LISTED = "0x1234567890abcDEF1234567890aBCdef12345678" as Address;
const RLO = String.fromCodePoint(0x202e);

describe("known tokens", () => {
  test("a token on the list is found by chain and address, case-insensitively", () => {
    expect(knownToken(1, USDC_ETH)).toMatchObject({ symbol: "USDC", decimals: 6 });
    expect(knownToken(1, USDC_ETH.toLowerCase() as Address)).toMatchObject({ symbol: "USDC" });
    expect(knownToken(8453, USDC_BASE)).toMatchObject({ symbol: "USDC", decimals: 6 });
  });

  test("the same address on a chain it is not listed for is unknown", () => {
    // USDC's Ethereum address is not Base's USDC, so a chain-blind match would be a lookalike bug.
    expect(knownToken(8453, USDC_ETH)).toBeUndefined();
    expect(knownToken(1, NOT_LISTED)).toBeUndefined();
  });

  test("a listed token is named by the list; an unlisted one is flagged, never passed off as real", () => {
    expect(tokenName(1, USDC_ETH, "USDC")).toBe("USDC (on Uniswap's token list)");
    expect(tokenName(1, NOT_LISTED, "USDC")).toBe(`a token calling itself "USDC" at 0x123456...5678 (not on Uniswap's token list)`);
    expect(tokenName(1, NOT_LISTED)).toBe("an unnamed token at 0x123456...5678 (not on Uniswap's token list)");
  });

  test("the onchain symbol of an unlisted token is sanitized before it is shown", () => {
    expect(tokenName(1, NOT_LISTED, `USDC${RLO}`)).toBe(`a token calling itself "USDC" at 0x123456...5678 (not on Uniswap's token list)`);
  });

  test("the short label names a listed token by its symbol and flags an unlisted one as unverified", () => {
    expect(tokenShortLabel(1, USDC_ETH, "USDC")).toBe("USDC");
    expect(tokenShortLabel(1, NOT_LISTED, "FAKE")).toBe(`"FAKE" (unverified, 0x123456...5678)`);
    expect(tokenShortLabel(1, NOT_LISTED)).toBe("an unnamed token (0x123456...5678)");
  });
});

describe("known spenders", () => {
  test("Permit2 is named on every chain it is deployed to the shared address", () => {
    expect(knownSpender(1, PERMIT2)).toMatchObject({ name: "Uniswap Permit2" });
    expect(knownSpender(8453, PERMIT2)).toMatchObject({ name: "Uniswap Permit2" });
    expect(knownSpender(1, PERMIT2)?.source).toContain("docs.uniswap.org");
  });

  test("zkSync has its own Permit2 address, so the shared one is not matched there", () => {
    // Permit2's deterministic address differs on zkSync; a chain-blind match would mislabel.
    expect(knownSpender(324, PERMIT2)).toBeUndefined();
    expect(knownSpender(324, PERMIT2_ZKSYNC)).toMatchObject({ name: "Uniswap Permit2" });
  });

  test("a spender not on the curated list is unknown and shown as a bare short address", () => {
    expect(knownSpender(1, NOT_LISTED)).toBeUndefined();
    expect(spenderName(1, NOT_LISTED)).toBe("0x123456...5678");
    expect(spenderName(1, PERMIT2)).toBe("Uniswap Permit2 (0x000000...8BA3)");
  });
});

describe("shortAddress", () => {
  test("is the first six and last four hex characters, the form the verify card uses", () => {
    expect(shortAddress(USDC_ETH)).toBe("0xA0b869...eB48");
    expect(shortAddress(PERMIT2)).toBe("0x000000...8BA3");
  });
});
