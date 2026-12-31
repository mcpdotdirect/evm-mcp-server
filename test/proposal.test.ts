/**
 * The small pieces behind submit: the fee ceiling a person confirms, the description the policy
 * judges, and telling a node that refused a transaction from a send whose outcome is unknown.
 */
import { describe, expect, test } from "bun:test";
import { HttpRequestError, RpcRequestError, TimeoutError } from "viem";
import type { Plan } from "../src/core/tools/prepare.js";
import { check, presetPolicy } from "../src/signing/policy.js";
import { buildProposal, feeCeiling, feeCeilingsFrom } from "../src/signing/proposal.js";
import { rejectedByNode } from "../src/signing/send.js";

const URL = "http://127.0.0.1";
const TO = "0x2222222222222222222222222222222222222222";
const SPENDER = "0x4444444444444444444444444444444444444444";
const TOKEN = "0x3333333333333333333333333333333333333333";
const base = { id: 8453, nativeCurrency: { symbol: "ETH", decimals: 18 } };
const fee = { max: 32_760_000_000_000n, estimate: 27_300_000_000_000n };

describe("feeCeiling", () => {
  test("is the smallest 1, 2 or 5 times a power of ten that covers the cost", () => {
    const cases: Array<[bigint, bigint]> = [
      [0n, 1n], [1n, 1n], [2n, 2n], [3n, 5n], [5n, 5n], [6n, 10n], [11n, 20n], [21n, 50n], [51n, 100n],
      [32_760_000_000_000n, 50_000_000_000_000n],
      [78_000_000_000_000n, 100_000_000_000_000n],
      [100_000_000_000_000n, 100_000_000_000_000n],
      [100_000_000_000_001n, 200_000_000_000_000n],
      [500_000_000_000_000n, 500_000_000_000_000n],
      [500_000_000_000_001n, 1_000_000_000_000_000n],
    ];
    for (const [cost, ceiling] of cases) expect([cost, feeCeiling(cost)]).toEqual([cost, ceiling]);
  });

  test("always covers the cost, stays in the series, and is never more than two and a half times it", () => {
    for (let exponent = 0; exponent < 25; exponent++) {
      for (const mantissa of [1n, 2n, 3n, 4n, 5n, 6n, 7n, 9n, 11n, 25n, 51n, 99n]) {
        const cost = mantissa * 10n ** BigInt(exponent);
        for (const probe of [cost - 1n, cost, cost + 1n]) {
          if (probe < 1n) continue;
          const ceiling = feeCeiling(probe);
          expect(ceiling >= probe).toBe(true);
          expect(ceiling * 2n <= probe * 5n).toBe(true);
          expect(["1", "2", "5"]).toContain(ceiling.toString()[0]!);
          expect(ceiling.toString().slice(1)).toMatch(/^0*$/);
        }
      }
    }
  });
});

describe("feeCeilingsFrom", () => {
  test("starts at the ceiling that covers the cost and climbs the series", () => {
    expect(feeCeilingsFrom(32_760_000_000_000n, 5)).toEqual([50_000_000_000_000n, 100_000_000_000_000n, 200_000_000_000_000n, 500_000_000_000_000n, 1_000_000_000_000_000n]);
    expect(feeCeilingsFrom(2n, 4)).toEqual([2n, 5n, 10n, 20n]);
    expect(feeCeilingsFrom(100n, 1)).toEqual([100n]);
  });

  test("a fee that fell is covered by a ceiling shown at a higher fee, and one that rose past the window is not", () => {
    const shown = feeCeiling(32_760_000_000_000n);
    expect(feeCeilingsFrom(20_000_000_000_000n, 7)).toContain(shown);
    expect(feeCeilingsFrom(50_900_000_000_000n, 7)).not.toContain(shown);
  });
});

describe("buildProposal", () => {
  const plan = (effects?: Plan["effects"]) => ({ effects }) as Plan;
  const built = (effects?: Plan["effects"]) => buildProposal({ chain: base, plan: plan(effects), simulated: true, fee });

  test("a native transfer moves the chain's currency to one recipient", () => {
    const proposal = built({ kind: "transfer", amount: 10n ** 17n, recipient: TO });
    expect(proposal).toMatchObject({ chainId: 8453, classified: true, simulated: true, fee, recipients: [TO], spenders: [], risks: [] });
    expect(proposal.movements).toHaveLength(1);
    expect(proposal.movements[0]).toMatchObject({ kind: "send", amount: 10n ** 17n });
    expect(proposal.movements[0]!.asset.keys).toEqual(["ETH"]);
  });

  test("a listed token is named by chain and address, then by its list symbol, an unlisted one only by address", () => {
    const listed = built({ kind: "transfer", amount: 5n, recipient: TO, token: { address: TOKEN, decimals: 6, listed: "USDC" } });
    expect(listed.movements[0]!.asset.keys).toEqual([`8453:${TOKEN}`, "USDC"]);
    const unlisted = built({ kind: "transfer", amount: 5n, recipient: TO, token: { address: "0xAbCdEf0000000000000000000000000000000001", decimals: 6 } });
    expect(unlisted.movements[0]!.asset.keys).toEqual(["8453:0xabcdef0000000000000000000000000000000001"]);
  });

  test("an approval names the spender, and an unlimited one carries the risk the policy stops on", () => {
    const limited = built({ kind: "approve", amount: 7n, spender: SPENDER, token: { address: TOKEN, decimals: 6 } });
    expect(limited).toMatchObject({ classified: true, recipients: [], spenders: [SPENDER], risks: [] });
    expect(limited.movements[0]).toMatchObject({ kind: "approval", amount: 7n });
    const unlimited = built({ kind: "approve", amount: 7n, spender: SPENDER, unlimited: true, token: { address: TOKEN, decimals: 6 } });
    expect(unlimited.risks).toEqual([{ flag: "unlimited-approval", note: expect.stringContaining("with no limit") }]);
  });

  test("a cap set by address beats a cap set by symbol for the same listed token, and a symbol cap alone still applies", () => {
    const proposal = built({ kind: "transfer", amount: 50_000_000n, recipient: TO, token: { address: TOKEN, decimals: 6, listed: "USDC" } });
    const units = (amount: bigint) => amount * 10n ** 18n;
    const caps = {
      ETH: { perTx: 10n ** 18n, per24h: 10n ** 18n },
      USDC: { perTx: units(100n), per24h: units(500n) },
      [`8453:${TOKEN}`]: { perTx: units(10n), per24h: units(20n) },
    };
    expect(check({ ...presetPolicy("standard"), caps }, proposal)).toMatchObject({ ok: false, reason: expect.stringContaining("limit is 10 per transaction") });
    const looser = check({ ...presetPolicy("standard"), caps: { ...caps, [`8453:${TOKEN}`]: { perTx: units(60n), per24h: units(60n) } } }, proposal);
    expect(looser.ok && looser.debits.map((debit) => debit.key)).toEqual([`8453:${TOKEN}`, "8453:native"]);
    const symbolOnly = check({ ...presetPolicy("standard"), caps: { ETH: caps.ETH, USDC: caps.USDC } }, proposal);
    expect(symbolOnly.ok && symbolOnly.debits.map((debit) => debit.key)).toEqual([`8453:${TOKEN}`, "8453:native"]);
  });

  test("a refusal over a cap reads as a sentence, for the coin and for a token with no known name", () => {
    const cap = { perTx: 10n ** 18n, per24h: 10n ** 18n };
    const caps = { ETH: cap, [`8453:${TOKEN}`]: cap };
    const refusal = (token?: { address: typeof TOKEN; decimals: number }) =>
      check({ ...presetPolicy("standard"), caps }, built({ kind: "transfer", amount: 2n * 10n ** BigInt(token?.decimals ?? 18), recipient: TO, token }));
    // The fee counts against the coin's cap.
    expect(refusal()).toMatchObject({ reason: "The limit is 1 per transaction for ETH, and this would spend 2.00003276" });
    expect(refusal({ address: TOKEN, decimals: 6 })).toMatchObject({ reason: "The limit is 1 per transaction for an unnamed token (0x333333...3333), and this would spend 2" });
  });

  test("a call the server cannot classify says so", () => {
    expect(built(undefined)).toMatchObject({ classified: false, recipients: [], spenders: [], movements: [], risks: [] });
  });
});

describe("rejectedByNode", () => {
  const rpc = (code: number, message: string) => new RpcRequestError({ body: {}, error: { code, message }, url: URL });

  test("a node that answered with a refusal certainly did not take the transaction", () => {
    for (const code of [-32000, -32003, -32602]) expect(rejectedByNode(rpc(code, "insufficient funds for gas * price + value"))).toBe(true);
  });

  test("a refusal inside a wrapping error still counts", () => {
    expect(rejectedByNode(Object.assign(new Error("Transaction failed"), { cause: rpc(-32000, "intrinsic gas too low") }))).toBe(true);
  });

  test("wording that means an earlier attempt may have landed is not a refusal", () => {
    for (const message of ["already known", "known transaction: 0xabc", "transaction already imported", "tx already exists in cache", "nonce too low", "replacement transaction underpriced"]) {
      expect([message, rejectedByNode(rpc(-32000, message))]).toEqual([message, false]);
    }
  });

  test("an endpoint that did not answer, or an unknown error, is never a refusal", () => {
    expect(rejectedByNode(new HttpRequestError({ url: URL, body: {}, details: "fetch failed" }))).toBe(false);
    expect(rejectedByNode(new TimeoutError({ body: {}, url: URL }))).toBe(false);
    expect(rejectedByNode(rpc(-32603, "internal error"))).toBe(false);
    expect(rejectedByNode(new Error("boom"))).toBe(false);
    expect(rejectedByNode("a string")).toBe(false);
    expect(rejectedByNode(undefined)).toBe(false);
  });

  test("a refusal that follows a failed attempt on another endpoint is not trusted", () => {
    const failedOver = Object.assign(new Error("all endpoints failed"), { cause: Object.assign(rpc(-32000, "insufficient funds"), { cause: new HttpRequestError({ url: URL, body: {}, details: "down" }) }) });
    expect(rejectedByNode(failedOver)).toBe(false);
  });

  test("a cause that points back at itself ends", () => {
    const loop = new Error("loop");
    loop.cause = loop;
    expect(rejectedByNode(loop)).toBe(false);
  });
});
