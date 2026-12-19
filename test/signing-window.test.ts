import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { createLedger } from "../src/signing/ledger.js";
import { check, presetPolicy, type Asset, type Cap, type Policy, type Proposal } from "../src/signing/policy.js";

/**
 * The policy and the ledger meet here: a send's 24-hour window is keyed by one canonical asset
 * identity, whichever cap key matched. Two servers that share one wallet and one ledger, one
 * capping a token by symbol and one by its address, must still share a single window.
 */

const BOB: Address = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const USDC_ADDRESS = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDC_KEY = `1:${USDC_ADDRESS}`;
const USDC: Asset = { keys: [USDC_KEY, "USDC"], label: "USDC", decimals: 6 };
const ETH: Asset = { keys: ["ETH"], label: "ETH", decimals: 18 };

const ether = (value: string): bigint => BigInt(Math.round(Number(value) * 1e6)) * 10n ** 12n;
const cap = (perTx: string, per24h: string): Cap => ({ perTx: ether(perTx), per24h: ether(per24h) });
const units = (value: string): bigint => BigInt(Math.round(Number(value) * 1e6));

const policy = (caps: Policy["caps"]): Policy => ({ ...presetPolicy("standard"), caps });

/** A USDC send of `amount` whole tokens on chain 1, with a tiny native fee. */
function usdcSend(amount: string): Proposal {
  return {
    chainId: 1,
    native: ETH,
    recipients: [BOB],
    spenders: [],
    movements: [{ asset: USDC, amount: units(amount), kind: "send" }],
    fee: { max: ether("0.001"), estimate: ether("0.001") },
    risks: [],
    simulated: true,
    classified: true,
  };
}

/** A native send of `amount` whole coins on `chainId`, with a tiny native fee on the same chain. */
function ethSend(amount: string, chainId = 1): Proposal {
  return {
    chainId,
    native: ETH,
    recipients: [BOB],
    spenders: [],
    movements: [{ asset: ETH, amount: ether(amount), kind: "send" }],
    fee: { max: ether("0.001"), estimate: ether("0.001") },
    risks: [],
    simulated: true,
    classified: true,
  };
}

let dir: string;
let path: string;
let clock: { t: number };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "evm-window-"));
  path = join(dir, "ledger.jsonl");
  clock = { t: 1_800_000_000_000 };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ledger = () => createLedger({ path, now: () => clock.t, lockWaitMs: 2000, pollMs: 2 });

function debitsOf(policyUnder: Policy, proposal: Proposal) {
  const verdict = check(policyUnder, proposal);
  if (!verdict.ok) throw new Error(`expected the policy to allow it: ${verdict.reason}`);
  return verdict.debits;
}

describe("a token capped by symbol and by address shares one window", () => {
  // Generous ETH caps on both, so the native fee never binds while the test exercises USDC.
  const bySymbol = policy({ ETH: cap("1", "1"), USDC: cap("400", "500") });
  const byAddress = policy({ ETH: cap("1", "1"), [USDC_KEY]: cap("400", "500") });

  test("both servers resolve the same send to the same canonical window key", () => {
    const fromSymbol = debitsOf(bySymbol, usdcSend("300")).find((d) => d.label === "USDC");
    const fromAddress = debitsOf(byAddress, usdcSend("300")).find((d) => d.label === "USDC");
    expect(fromSymbol?.key).toBe(USDC_KEY);
    expect(fromAddress?.key).toBe(USDC_KEY);
  });

  test("two servers on one ledger cannot spend the shared allowance twice", async () => {
    const a = ledger();
    const b = ledger();
    // Server A, capping USDC by symbol, spends 300 of the shared 500.
    expect((await a.reserve(debitsOf(bySymbol, usdcSend("300")))).ok).toBe(true);
    // Server B, capping USDC by address, tries another 300: only 200 is left in the one window.
    const second = await b.reserve(debitsOf(byAddress, usdcSend("300")));
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.kind).toBe("window");
    expect(second.reason).toContain("USDC");
    expect(second.reason).toContain("300");
    // What is left does fit, counted across the two ways the cap named the token.
    expect((await b.reserve(debitsOf(byAddress, usdcSend("200")))).ok).toBe(true);
  });
});

describe("an upgrade keeps counting spend written under the old symbol key", () => {
  const byAddress = policy({ ETH: cap("1", "1"), [USDC_KEY]: cap("400", "500") });

  test("a symbol-keyed debit still in the window counts against the canonical window", async () => {
    // A pre-upgrade server wrote this line a few hours ago, keyed by the symbol it capped.
    const old = JSON.stringify({ t: "debit", id: "old", ts: clock.t - 3_600_000, key: "USDC", amount: ether("300").toString() });
    writeFileSync(path, `${old}\n`);

    // 300 is already spent under the old key, so 300 more would pass the 500 cap: it is refused, not reset.
    const over = await ledger().reserve(debitsOf(byAddress, usdcSend("300")));
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.kind).toBe("window");
    expect(over.reason).toContain("USDC");
    expect(over.reason).toContain("300");

    // 200 does fit the remaining allowance, counting the old symbol entry.
    expect((await ledger().reserve(debitsOf(byAddress, usdcSend("200")))).ok).toBe(true);
  });

  test("old symbol spend and new canonical spend add up once each, neither dropped nor doubled", async () => {
    // 150 was spent before the upgrade, under the symbol key.
    const old = JSON.stringify({ t: "debit", id: "old", ts: clock.t - 3_600_000, key: "USDC", amount: ether("150").toString() });
    writeFileSync(path, `${old}\n`);

    // A new send of 150 writes the canonical key, so the window now holds 300 across the two keys.
    expect((await ledger().reserve(debitsOf(byAddress, usdcSend("150")))).ok).toBe(true);

    // 250 more would overrun the 500 cap only if the old 150 still counts: it is refused, so nothing was dropped.
    const over = await ledger().reserve(debitsOf(byAddress, usdcSend("250")));
    expect(over.ok).toBe(false);

    // 200 exactly fills what is left, which it could not if the old 150 were counted twice.
    expect((await ledger().reserve(debitsOf(byAddress, usdcSend("200")))).ok).toBe(true);
  });

  test("a native coin's old symbol spend counts against its per-chain window", async () => {
    // A pre-upgrade server wrote native spend under the bare symbol it capped.
    const old = JSON.stringify({ t: "debit", id: "old", ts: clock.t - 3_600_000, key: "ETH", amount: ether("0.6").toString() });
    writeFileSync(path, `${old}\n`);

    // 0.6 is already spent under "ETH", so another 0.6 (plus fee) overruns the 1-coin window: refused, not reset.
    const over = await ledger().reserve(debitsOf(byAddress, ethSend("0.6")));
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.kind).toBe("window");
    expect(over.reason).toContain("ETH");

    // 0.3 does fit what is left, counting the old symbol entry against the 1:native window.
    expect((await ledger().reserve(debitsOf(byAddress, ethSend("0.3")))).ok).toBe(true);
  });
});

describe("the same asset on two chains keeps a window each", () => {
  // One ETH cap names the native coin on every chain; each chain still spends it on its own.
  const caps = policy({ ETH: cap("2", "1") });

  test("spending a chain's whole allowance leaves another chain's untouched", async () => {
    const a = ledger();
    // Chain 1 takes 0.8 of its 1-coin window (0.801 with the fee).
    expect((await a.reserve(debitsOf(caps, ethSend("0.8", 1)))).ok).toBe(true);
    // The same 0.8 on Base draws from a separate 8453:native window, so it still fits.
    expect((await a.reserve(debitsOf(caps, ethSend("0.8", 8453)))).ok).toBe(true);
    // A second 0.8 back on chain 1 would double its own window, so that one is refused.
    const over = await a.reserve(debitsOf(caps, ethSend("0.8", 1)));
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.kind).toBe("window");
  });
});
