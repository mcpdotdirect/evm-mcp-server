import { describe, expect, test } from "bun:test";
import { getAddress } from "viem";
import { checkedAddress, looksLikeAddress } from "../src/core/address.js";
import { EvmError } from "../src/core/errors.js";

const MIXED = getAddress("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
const LOWER = MIXED.toLowerCase();
const UPPER = `0x${MIXED.slice(2).toUpperCase()}`;

describe("checkedAddress", () => {
  test("accepts all-lowercase, all-uppercase and correctly checksummed hex, and returns the checksummed form", () => {
    for (const form of [LOWER, UPPER, MIXED, `  ${LOWER}  `]) expect(checkedAddress(form)).toBe(MIXED);
  });

  test("refuses mixed case that does not match the checksum, and anything that is not 40 hex characters", () => {
    // Flip the case of the first letter in the hex part, which keeps it mixed case with a wrong checksum.
    const at = MIXED.slice(2).search(/[a-fA-F]/) + 2;
    const flipped = MIXED[at] === MIXED[at].toUpperCase() ? MIXED[at].toLowerCase() : MIXED[at].toUpperCase();
    const wrongCase = `${MIXED.slice(0, at)}${flipped}${MIXED.slice(at + 1)}`;
    expect(wrongCase).not.toBe(MIXED);
    expect(wrongCase.slice(2)).not.toBe(wrongCase.slice(2).toLowerCase());
    expect(wrongCase.slice(2)).not.toBe(wrongCase.slice(2).toUpperCase());
    expect(() => checkedAddress(wrongCase)).toThrow(EvmError);
    for (const bad of ["", "0x", LOWER.slice(0, 41), `${LOWER}0`, `0x${"g".repeat(40)}`, "vitalik.eth", `0x${"a".repeat(100_000)}`]) {
      expect(() => checkedAddress(bad), bad.slice(0, 20)).toThrow(EvmError);
    }
  });

  test("looksLikeAddress ignores the checksum", () => {
    expect(looksLikeAddress(UPPER)).toBe(true);
    expect(looksLikeAddress("vitalik.eth")).toBe(false);
  });
});
