import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import { check, FLAGS, formatScaled, presetPolicy, type Asset, type Cap, type Policy, type Proposal, type Verdict } from "../src/signing/policy.js";

const ALICE: Address = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const BOB: Address = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const ROUTER: Address = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const TOKEN: Address = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";

const ETH: Asset = { keys: ["ETH"], label: "ETH", decimals: 18 };
const USDC: Asset = { keys: ["1:" + "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "USDC"], label: "USDC", decimals: 6 };
const UNLISTED: Asset = { keys: [`1:${TOKEN}`], label: "MEME", decimals: 18 };

const ether = (value: string): bigint => BigInt(Math.round(Number(value) * 1e6)) * 10n ** 12n;
const cap = (perTx: string, per24h: string): Cap => ({ perTx: ether(perTx), per24h: ether(per24h) });

function policy(mode: "strict" | "standard" | "off", over: Partial<Policy> = {}): Policy {
  return { ...presetPolicy(mode), ...over };
}

/** A standard policy with the usual caps, which most tests start from. */
const capped = (over: Partial<Policy> = {}): Policy => policy("standard", { caps: { ETH: cap("0.05", "0.2"), USDC: cap("100", "500") }, ...over });

/** A cheap native transfer of 0.01 ETH with a 0.001 ETH maximum fee. */
function proposal(over: Partial<Proposal> = {}): Proposal {
  return {
    chainId: 1,
    native: ETH,
    recipients: [BOB],
    spenders: [],
    movements: [{ asset: ETH, amount: ether("0.01"), kind: "send" }],
    fee: { max: ether("0.001"), estimate: ether("0.001") },
    risks: [],
    simulated: true,
    classified: true,
    ...over,
  };
}

function refused(verdict: Verdict): { reason: string; next: string } {
  if (verdict.ok) throw new Error("expected a refusal");
  return verdict;
}

function allowed(verdict: Verdict) {
  if (!verdict.ok) throw new Error(`expected the policy to allow it: ${verdict.reason}. ${verdict.next}`);
  return verdict;
}

describe("standard policy", () => {
  test("allows a capped native send to any address, asks for confirmation and reports what to debit", () => {
    const verdict = allowed(check(capped(), proposal()));
    expect(verdict.confirm).toBe(true);
    expect(verdict.notes).toEqual([]);
    // The value and the maximum fee are both native spend, so they are debited together, under one per-chain window.
    expect(verdict.debits).toEqual([{ key: "1:native", amount: ether("0.011"), cap: cap("0.05", "0.2"), label: "ETH", legacyKey: "ETH" }]);
  });

  test("refuses an asset with no cap, even the native currency that only pays the fee", () => {
    const noEth = capped({ caps: { USDC: cap("100", "500") } });
    const verdict = refused(check(noEth, proposal({ movements: [{ asset: USDC, amount: 1_000_000n, kind: "send" }] })));
    expect(verdict.reason).toContain("ETH");
    expect(verdict.reason).toContain("no cap");
    expect(verdict.next).toContain("EVM_SIGNING_CAPS");
    const none = refused(check(capped({ caps: {} }), proposal()));
    expect(none.reason).toContain("ETH");
  });

  test("refuses a token with no cap and says how to add one", () => {
    const verdict = refused(check(capped({ caps: { ETH: cap("0.05", "0.2") } }), proposal({
      movements: [{ asset: USDC, amount: 1_000_000n, kind: "send" }],
    })));
    expect(verdict.reason).toContain("USDC");
    expect(verdict.next).toContain("USDC:");
  });

  test("an unlisted token's cap is named by chain and address, which only a policy file can set", () => {
    const withMeme = capped({ caps: { ETH: cap("0.05", "0.2") } });
    const verdict = refused(check(withMeme, proposal({ movements: [{ asset: UNLISTED, amount: 10n ** 18n, kind: "send" }] })));
    expect(verdict.reason).toContain("MEME");
    expect(verdict.next).toContain("policy file");
    expect(verdict.next).toContain(`1:${TOKEN}`);
    const permitted = capped({ caps: { ETH: cap("0.05", "0.2"), [`1:${TOKEN}`]: cap("5", "10") } });
    expect(allowed(check(permitted, proposal({ movements: [{ asset: UNLISTED, amount: 10n ** 18n, kind: "send" }] }))).debits.map((d) => d.key))
      .toEqual([`1:${TOKEN}`, "1:native"]);
  });

  test("the address cap is used before the symbol cap when both exist", () => {
    const both = capped({ caps: { ETH: cap("0.05", "0.2"), USDC: cap("100", "500"), [USDC.keys[0]!]: cap("10", "20") } });
    const verdict = refused(check(both, proposal({ movements: [{ asset: USDC, amount: 50_000_000n, kind: "send" }] })));
    expect(verdict.reason).toContain("USDC");
    expect(verdict.reason).toContain("10");
  });

  test("scales every asset to the same precision, whatever its own decimals", () => {
    const usdcKey = USDC.keys[0]!;
    const verdict = allowed(check(capped(), proposal({ movements: [{ asset: USDC, amount: 25_500_000n, kind: "send" }] })));
    expect(verdict.debits.find((d) => d.key === usdcKey)).toEqual({ key: usdcKey, amount: ether("25.5"), cap: cap("100", "500"), label: "USDC", legacyKey: "USDC" });
    const token: Asset = { keys: [`1:${TOKEN}`], label: "MEME", decimals: 18 };
    const withToken = capped({ caps: { ETH: cap("0.05", "0.2"), [`1:${TOKEN}`]: cap("100", "500") } });
    const wide = allowed(check(withToken, proposal({ movements: [{ asset: token, amount: 25n * 10n ** 18n, kind: "send" }] })));
    expect(wide.debits.find((d) => d.key === `1:${TOKEN}`)?.amount).toBe(ether("25"));
  });

  test("refuses a token with more than 18 decimals, which cannot be capped exactly", () => {
    const wide: Asset = { keys: ["WIDE"], label: "WIDE", decimals: 24 };
    const verdict = refused(check(capped({ caps: { ETH: cap("0.05", "0.2"), WIDE: cap("1", "1") } }), proposal({ movements: [{ asset: wide, amount: 1n, kind: "send" }] })));
    expect(verdict.reason).toContain("WIDE");
    expect(verdict.reason).toContain("decimals");
  });

  test("the per-transaction cap is inclusive, and the fee counts against the native cap", () => {
    const exact = proposal({ movements: [{ asset: ETH, amount: ether("0.049"), kind: "send" }], fee: { max: ether("0.001"), estimate: ether("0.001") } });
    expect(allowed(check(capped(), exact)).debits[0]?.amount).toBe(ether("0.05"));
    const over = proposal({ movements: [{ asset: ETH, amount: ether("0.049"), kind: "send" }], fee: { max: ether("0.002"), estimate: ether("0.002") } });
    const verdict = refused(check(capped(), over));
    expect(verdict.reason).toContain("ETH");
    expect(verdict.reason).toContain("0.051");
    expect(verdict.reason).toContain("0.05 per transaction");
  });

  test("a token transfer still spends native fee, so the native cap applies to it", () => {
    const hugeFee = proposal({ movements: [{ asset: USDC, amount: 1_000_000n, kind: "send" }], fee: { max: ether("0.06"), estimate: ether("0.06") } });
    expect(refused(check(capped(), hugeFee)).reason).toContain("ETH");
  });

  test("an approval counts against the token's cap and a zero approval, a revoke, moves nothing", () => {
    const approve = (amount: bigint) => proposal({ recipients: [], spenders: [ROUTER], movements: [{ asset: USDC, amount, kind: "approval" }] });
    expect(refused(check(capped(), approve(150_000_000n))).reason).toContain("USDC");
    const ok = allowed(check(capped(), approve(60_000_000n)));
    expect(ok.debits.find((d) => d.key === USDC.keys[0])?.amount).toBe(ether("60"));
    const revoke = allowed(check(capped({ caps: { ETH: cap("0.05", "0.2") } }), approve(0n)));
    expect(revoke.debits.map((d) => d.key)).toEqual(["1:native"]);
  });

  test("refuses a maximum fee over twice the estimate, allows exactly twice, and refuses a zero estimate", () => {
    const fee = (max: bigint, estimate: bigint) => proposal({ fee: { max, estimate } });
    expect(allowed(check(capped(), fee(ether("0.002"), ether("0.001"))))).toBeTruthy();
    const high = refused(check(capped(), fee(ether("0.002") + 1n, ether("0.001"))));
    expect(high.reason).toContain("fee");
    expect(refused(check(capped(), fee(0n, 0n))).reason).toContain("fee");
  });

  test("stops on every high-risk flag, whatever else is fine, with the flag's own words", () => {
    for (const flag of FLAGS.filter((name) => name !== "hook-warning")) {
      const verdict = refused(check(capped(), proposal({ risks: [{ flag, note: `The call trips ${flag}.` }] })));
      expect(verdict.reason).toBe(`The call trips ${flag}.`);
      expect(verdict.next.length).toBeGreaterThan(0);
    }
  });

  test("the first stop wins when several flags apply, in the order given", () => {
    const verdict = refused(check(capped(), proposal({ risks: [
      { flag: "upgrade", note: "It upgrades a contract." },
      { flag: "unlimited-approval", note: "It approves everything." },
    ] })));
    expect(verdict.reason).toBe("It upgrades a contract.");
  });

  test("a hook warning only adds a note under standard, and a file can turn it into a stop", () => {
    const risks = [{ flag: "hook-warning" as const, note: "The check command warns: new contract." }];
    expect(allowed(check(capped(), proposal({ risks }))).notes).toEqual(["The check command warns: new contract."]);
    const stop = capped({ flags: { ...capped().flags, "hook-warning": "stop" } });
    expect(refused(check(stop, proposal({ risks }))).reason).toBe("The check command warns: new contract.");
  });

  test("a file can turn a high-risk stop into a warning, which becomes a note", () => {
    const lenient = capped({ flags: { ...capped().flags, upgrade: "warn" } });
    const verdict = allowed(check(lenient, proposal({ risks: [{ flag: "upgrade", note: "It upgrades a contract." }] })));
    expect(verdict.notes).toEqual(["It upgrades a contract."]);
  });

  test("confirmation follows the policy: always by default, never when it says so", () => {
    expect(allowed(check(capped(), proposal())).confirm).toBe(true);
    expect(allowed(check(capped({ confirm: "never" }), proposal())).confirm).toBe(false);
  });

  test("with no allowlist any recipient is fine, and a list that is given is enforced even without the strict preset", () => {
    expect(allowed(check(capped(), proposal({ recipients: [BOB] })))).toBeTruthy();
    const listed = refused(check(capped({ allow: [ALICE] }), proposal({ recipients: [BOB] })));
    expect(listed.reason).toContain("allowlist");
    expect(allowed(check(capped({ allow: [ALICE] }), proposal({ recipients: [ALICE] })))).toBeTruthy();
  });

  test("a spenders list that is given is enforced, and it is separate from the recipients list", () => {
    const approve = proposal({ recipients: [], spenders: [ROUTER], movements: [{ asset: USDC, amount: 1_000_000n, kind: "approval" }] });
    expect(allowed(check(capped(), approve))).toBeTruthy();
    expect(refused(check(capped({ spenders: [ALICE] }), approve)).reason).toContain("spender");
    expect(allowed(check(capped({ spenders: [ROUTER] }), approve))).toBeTruthy();
    // an allowlist of recipients says nothing about spenders, so it does not narrow approvals
    expect(allowed(check(capped({ allow: [BOB] }), approve))).toBeTruthy();
  });

  test("warnings are returned even when confirmation is off, so the caller can log them", () => {
    const verdict = allowed(check(capped({ confirm: "never", flags: { ...presetPolicy("standard").flags, upgrade: "warn" } }), proposal({ risks: [{ flag: "upgrade", note: "It upgrades a contract." }] })));
    expect(verdict.confirm).toBe(false);
    expect(verdict.notes).toEqual(["It upgrades a contract."]);
  });

  test("refuses a transaction whose simulation failed or whose effects it cannot classify", () => {
    const failed = refused(check(capped(), proposal({ simulated: false })));
    expect(failed.reason).toContain("simulation");
    const unknown = refused(check(capped(), proposal({ classified: false, recipients: [], movements: [] })));
    expect(unknown.reason).toContain("cannot tell");
    expect(unknown.next).toContain("prepare");
  });

  test("refuses a proposal whose numbers cannot be real, rather than letting it lower what is spent", () => {
    const negative = refused(check(capped(), proposal({ movements: [{ asset: ETH, amount: -1n, kind: "send" }] })));
    expect(negative.reason).toContain("below zero");
    expect(refused(check(capped(), proposal({ fee: { max: 0n, estimate: ether("0.001") } }))).reason).toContain("fee");
    expect(refused(check(capped(), proposal({ fee: { max: -1n, estimate: ether("0.001") } }))).reason).toContain("fee");
    const odd: Asset = { keys: ["ETH"], label: "ODD", decimals: -1 };
    expect(refused(check(capped(), proposal({ movements: [{ asset: odd, amount: 1n, kind: "send" }] }))).reason).toContain("ODD");
    expect(refused(check(capped(), proposal({ movements: [{ asset: { ...odd, decimals: 1.5 }, amount: 1n, kind: "send" }] }))).reason).toContain("ODD");
  });

  test("a risk flag the policy has no setting for stops the send instead of passing as a warning", () => {
    const unknown = { flag: "something-new", note: "It does something new." } as unknown as Proposal["risks"][number];
    expect(refused(check(capped(), proposal({ risks: [unknown] }))).reason).toBe("It does something new.");
  });

  test("refusals read as plain sentences and name no internals", () => {
    const verdict = refused(check(capped({ caps: {} }), proposal()));
    expect(verdict.reason).toMatch(/^[A-Z].*[^.]$/);
    expect(verdict.next).toMatch(/^[A-Z].*[^.]$/);
    expect(`${verdict.reason} ${verdict.next}`).not.toMatch(/undefined|\[object|NaN|bigint/i);
  });
});

describe("strict policy", () => {
  const strict = (over: Partial<Policy> = {}): Policy => policy("strict", { allow: [BOB], caps: { ETH: cap("0.05", "0.2"), USDC: cap("100", "500") }, ...over });

  test("allows a capped send to a listed address and always asks for confirmation", () => {
    const verdict = allowed(check(strict({ confirm: "never" }), proposal()));
    expect(verdict.confirm).toBe(true);
  });

  test("refuses a recipient that is not listed and points at the policy file", () => {
    const verdict = refused(check(strict(), proposal({ recipients: [ALICE] })));
    expect(verdict.reason).toContain("0x7099");
    expect(verdict.reason).toContain("allowlist");
    expect(verdict.next).toContain("policy file");
  });

  test("with an empty allowlist every send is refused", () => {
    expect(refused(check(strict({ allow: [] }), proposal())).reason).toContain("allowlist");
  });

  test("a send that names no recipient, or an approval that names no spender, cannot be checked and is refused", () => {
    const noRecipient = refused(check(strict({ allow: [BOB] }), proposal({ recipients: [] })));
    expect(noRecipient.reason).toContain("where");
    const noSpender = refused(check(strict({ spenders: [ROUTER] }), proposal({ recipients: [], spenders: [], movements: [{ asset: USDC, amount: 1_000_000n, kind: "approval" }] })));
    expect(noSpender.reason).toContain("who");
    // The same holds outside strict, where an empty recipient list would otherwise pass any allowlist.
    expect(refused(check(capped(), proposal({ recipients: [] }))).reason).toContain("where");
    // A zero amount moves nothing, so it needs no recipient.
    expect(check(capped(), proposal({ recipients: [], movements: [{ asset: ETH, amount: 0n, kind: "send" }] })).ok).toBe(true);
  });

  test("a spender must be in the spenders list: being an allowed recipient is not enough", () => {
    const approve = proposal({ recipients: [], spenders: [ROUTER], movements: [{ asset: USDC, amount: 1_000_000n, kind: "approval" }] });
    expect(refused(check(strict(), approve)).reason).toContain("spender");
    expect(refused(check(strict({ allow: [BOB, ROUTER] }), approve)).reason).toContain("spender");
    expect(allowed(check(strict({ spenders: [ROUTER] }), approve))).toBeTruthy();
  });

  test("a call with nothing it can name passes no allowlist: it is refused as unclassified", () => {
    const refusal = refused(check(strict(), proposal({ classified: false, recipients: [], movements: [] })));
    expect(refusal.reason).toContain("cannot tell");
  });

  test("lists match whatever the letter case of the address", () => {
    const checksummed = proposal({ recipients: ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"] });
    expect(allowed(check(strict(), checksummed))).toBeTruthy();
  });

  test("every flag is a stop, even one a file set to warn, and the hook's warning stops too", () => {
    const forced = strict({ flags: Object.fromEntries(FLAGS.map((flag) => [flag, "warn"])) as Policy["flags"] });
    for (const flag of FLAGS) {
      const verdict = refused(check(forced, proposal({ risks: [{ flag, note: `Trips ${flag}.` }] })));
      expect(verdict.reason).toBe(`Trips ${flag}.`);
    }
  });

  test("uncapped assets, over-cap amounts and wide fees refuse like they do under standard", () => {
    expect(refused(check(strict({ caps: {} }), proposal())).reason).toContain("no cap");
    expect(refused(check(strict(), proposal({ movements: [{ asset: ETH, amount: ether("0.06"), kind: "send" }] }))).reason).toContain("ETH");
    expect(refused(check(strict(), proposal({ fee: { max: ether("0.01"), estimate: ether("0.001") } }))).reason).toContain("fee");
  });
});

describe("off policy", () => {
  test("allows anything, without confirmation, caps or debits", () => {
    const wild = proposal({
      recipients: [ALICE],
      movements: [{ asset: ETH, amount: ether("1000"), kind: "send" }],
      fee: { max: ether("10"), estimate: 1n },
      risks: [{ flag: "unlimited-approval", note: "It approves everything." }],
    });
    const verdict = allowed(check(policy("off"), wild));
    expect(verdict).toEqual({ ok: true, confirm: false, notes: [], debits: [] });
  });

  test("does not even ask whether it was simulated or understood", () => {
    expect(allowed(check(policy("off"), proposal({ simulated: false, classified: false })))).toBeTruthy();
  });

  test("still confirms when a file asked for it", () => {
    expect(allowed(check(policy("off", { confirm: "always" }), proposal())).confirm).toBe(true);
  });
});

describe("presets and amounts", () => {
  test("every preset starts with no caps and no lists, and strict stops on all flags", () => {
    for (const mode of ["strict", "standard", "off"] as const) {
      const preset = presetPolicy(mode);
      expect(preset.mode).toBe(mode);
      expect(preset.caps).toEqual({});
      expect(preset.allow).toEqual([]);
      expect(preset.spenders).toEqual([]);
    }
    expect(Object.values(presetPolicy("strict").flags).every((mode) => mode === "stop")).toBe(true);
    expect(presetPolicy("standard").flags["hook-warning"]).toBe("warn");
    expect(presetPolicy("standard").flags.upgrade).toBe("stop");
    expect(presetPolicy("strict").confirm).toBe("always");
    expect(presetPolicy("standard").confirm).toBe("always");
    expect(presetPolicy("off").confirm).toBe("never");
  });

  test("a preset's lists and caps are fresh objects, so editing one never changes the next", () => {
    const a = presetPolicy("standard");
    a.caps.ETH = cap("1", "1");
    expect(presetPolicy("standard").caps).toEqual({});
  });

  test("formats a scaled amount in plain decimals without trailing zeros", () => {
    expect(formatScaled(ether("0.051"))).toBe("0.051");
    expect(formatScaled(ether("100"))).toBe("100");
    expect(formatScaled(1n)).toBe("0.000000000000000001");
  });
});
