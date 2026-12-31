import { formatUnits, type Address } from "viem";
import type { PreflightConfig } from "./preflight.js";

/**
 * The rules a send must pass before the server signs it. `check` is pure: it reads a policy and a
 * description of one transaction and answers allow or refuse, in the plain sentences a person
 * sees. The rolling 24-hour window is the ledger's job, because it must be atomic across servers.
 */

/** Risks `prepare` flags, plus the preflight command's warning. A policy decides if each one stops a send. */
export const FLAGS = [
  "unlimited-approval",
  "approval-for-all",
  "ownership-change",
  "upgrade",
  "safe-module-change",
  "eip7702-authorization",
  "permit2-above-cap",
  "hook-warning",
] as const;
export type Flag = (typeof FLAGS)[number];
export type FlagMode = "stop" | "warn";
export type PolicyMode = "strict" | "standard" | "off";

/** Every amount in a cap or a ledger entry is held with this many decimals, so assets with different decimals add up. */
export const SCALE = 18;

/** A limit for one asset, per transaction and over any rolling 24 hours, in units scaled by 10^18. */
export interface Cap {
  perTx: bigint;
  per24h: bigint;
}

export interface Policy {
  mode: PolicyMode;
  /** Lowercase addresses assets may go to. Enforced when it has entries, and always under `strict`, where an empty list refuses every send. */
  allow: Address[];
  /** Lowercase addresses an approval may let spend. Enforced like `allow`, and kept apart from it: an allowed recipient is not a listed spender. */
  spenders: Address[];
  /** Caps by key: a symbol (the native currency or a listed token) or `<chainId>:<lowercase address>`. */
  caps: Record<string, Cap>;
  confirm: "always" | "never";
  flags: Record<Flag, FlagMode>;
  /** The command that looks at each transaction the policy allows. Absent unless a policy file sets it. */
  preflight?: PreflightConfig;
  /** Printed to stderr at startup when the policy deserves a warning. */
  notice?: string;
}

/** An asset as the policy names it. */
export interface Asset {
  /** Cap keys to try, the most specific first. A symbol is a key only for the native currency and listed tokens. */
  keys: readonly string[];
  /** The symbol, for the sentence a refusal shows. It is printed as given: a symbol that came from onchain text must already be cleaned. */
  label: string;
  decimals: number;
}

export interface Movement {
  asset: Asset;
  /** In the asset's own smallest units. */
  amount: bigint;
  kind: "send" | "approval";
}

export interface Risk {
  flag: Flag;
  /** One plain sentence, already cleaned if it came from outside text. */
  note: string;
}

export interface Proposal {
  chainId: number;
  native: Asset;
  /** Who the assets go to. */
  recipients: readonly Address[];
  /** Who an approval lets spend. */
  spenders: readonly Address[];
  movements: readonly Movement[];
  /** The most the fee can cost in native units, and the chain's current estimate of it. */
  fee: { max: bigint; estimate: bigint };
  risks: readonly Risk[];
  /** The simulation ran and the transaction succeeded in it. */
  simulated: boolean;
  /** Every effect of the transaction is one the server could name and measure. A call it cannot read is not. */
  classified: boolean;
}

/** What a send takes from one asset's window, ready for `ledger.reserve`. */
export interface Debit {
  /** The asset's window in the ledger: one identity per asset per chain, whichever cap key matched. */
  key: string;
  amount: bigint;
  cap: Cap;
  /** The symbol, for the 24-hour refusal sentence, since the window key is an address or a native marker. */
  label?: string;
  /**
   * The symbol key this asset's spend used to count under, when that differs from the window key: before
   * this, a symbol cap wrote the symbol itself, so older entries still sit there. The ledger counts those
   * too, so an upgrade neither drops today's spend nor double-counts it. Absent for a token only ever keyed
   * by its address, whose window key has not changed. Taken from the cap keys, not the display label.
   */
  legacyKey?: string;
}

export type Verdict =
  | { ok: true; confirm: boolean; notes: string[]; debits: Debit[] }
  | { ok: false; reason: string; next: string };

export function presetPolicy(mode: PolicyMode): Policy {
  const flags = Object.fromEntries(FLAGS.map((flag) => [flag, "stop"])) as Record<Flag, FlagMode>;
  if (mode === "standard") flags["hook-warning"] = "warn";
  if (mode === "off") for (const flag of FLAGS) flags[flag] = "warn";
  return { mode, allow: [], spenders: [], caps: {}, confirm: mode === "off" ? "never" : "always", flags };
}

/** An amount in the asset's own units, scaled to the common precision. Callers refuse assets with more than 18 decimals first. */
function toScaled(amount: bigint, decimals: number): bigint {
  return amount * 10n ** BigInt(SCALE - decimals);
}

/** A scaled amount as a plain decimal, such as 0.051. */
export function formatScaled(amount: bigint): string {
  return formatUnits(amount, SCALE);
}

const short = (address: string): string => `${address.slice(0, 6)}…${address.slice(-4)}`;
const isAddressKey = (key: string): boolean => /^\d+:0x/.test(key);

/**
 * The one window an asset's spend counts against, whichever cap key matched: a token by its
 * lowercased `<chainId>:<address>` key, the native currency by a per-chain marker. So a token capped
 * by symbol on one server and by address on another, sharing one ledger, still share one window, and
 * the same symbol on another chain is a separate window. Only the native currency is given no address
 * key; every token carries one, so the marker stands in for native alone and never folds one asset's
 * cap into another. The address is lowercased so a checksummed key still lands on the same window.
 */
const windowKey = (chainId: number, asset: Asset): string => asset.keys.find(isAddressKey)?.toLowerCase() ?? `${chainId}:native`;

function refuse(reason: string, next: string): Verdict {
  return { ok: false, reason, next };
}

/** How to add a cap for an asset: the environment variable for a symbol, the policy file for an address. */
function capAdvice(asset: Asset): string {
  const symbol = asset.keys.find((key) => !isAddressKey(key));
  if (asset.keys.length === 0) return "Send it from your own wallet with prepare";
  if (symbol) return `Set a cap for it with EVM_SIGNING_CAPS, in the form ${symbol}:<per transaction>/<per 24 hours>, or send it from your own wallet with prepare`;
  return `Add a cap named ${asset.keys[0]} to the policy file, or send it from your own wallet with prepare`;
}

/** Whether a risk refuses the send. A flag the policy has no setting for is a stop: only an explicit warn lets a risk through. */
export function stops(policy: Policy, flag: Flag): boolean {
  return policy.mode === "strict" || policy.flags[flag] !== "warn";
}

/** Judges one transaction. Presets decide how much is checked; `off` checks nothing. */
export function check(policy: Policy, proposal: Proposal): Verdict {
  if (policy.mode === "off") return { ok: true, confirm: policy.confirm === "always", notes: [], debits: [] };
  const strict = policy.mode === "strict";
  const notes: string[] = [];

  if (!proposal.simulated) return refuse("The simulation of this transaction failed, so it would probably fail onchain", "Check it with prepare, or send it from your own wallet");
  if (!proposal.classified) return refuse("The server cannot tell everything this transaction does", "Use prepare to review it and send it from your own wallet");

  for (const risk of proposal.risks) {
    if (stops(policy, risk.flag)) {
      return refuse(risk.note, "Use prepare to review it and send it from your own wallet");
    }
    notes.push(risk.note);
  }

  // The lists below are only as good as what the proposal names. A send or an approval that names nobody
  // would pass them without being compared to anything, so it is refused here instead.
  if (proposal.recipients.length === 0 && proposal.movements.some((movement) => movement.kind === "send" && movement.amount > 0n)) {
    return refuse("The server cannot tell where this transaction sends its assets", "Use prepare to review it and send it from your own wallet");
  }
  if (proposal.spenders.length === 0 && proposal.movements.some((movement) => movement.kind === "approval")) {
    return refuse("The server cannot tell who this approval is for", "Use prepare to review it and approve it from your own wallet");
  }

  if (strict || policy.allow.length > 0) {
    const allow = new Set(policy.allow);
    for (const recipient of proposal.recipients) {
      if (!allow.has(recipient.toLowerCase() as Address)) {
        return refuse(`${short(recipient)} is not on the allowlist`, "Add it to the allow list in the policy file, or send it from your own wallet with prepare");
      }
    }
  }
  if (strict || policy.spenders.length > 0) {
    const spenders = new Set(policy.spenders);
    for (const spender of proposal.spenders) {
      if (!spenders.has(spender.toLowerCase() as Address)) {
        return refuse(`${short(spender)} is not a listed spender`, "Add it to the spenders list in the policy file, or approve it from your own wallet with prepare");
      }
    }
  }

  const { max, estimate } = proposal.fee;
  if (estimate <= 0n || max <= 0n) return refuse("The fee estimate is missing, so the fee cannot be bounded", "Try again in a moment, or use prepare");
  if (max > 2n * estimate) return refuse("The maximum fee is more than twice the chain's current estimate", "Try again, or use prepare to send it from your own wallet");

  // Group what the send moves by the cap that covers it. The fee is native spend whatever else moves.
  const spend = new Map<string, { asset: Asset; cap: Cap; amount: bigint }>();
  const add = (asset: Asset, amount: bigint): Verdict | undefined => {
    if (amount < 0n) return refuse(`This transaction has an amount of ${asset.label} below zero, so it cannot be checked`, "Use prepare to review it and send it from your own wallet");
    if (amount === 0n) return undefined;
    if (!Number.isInteger(asset.decimals) || asset.decimals < 0) return refuse(`${asset.label} has an unusual number of decimals, so it cannot be capped`, "Send it from your own wallet with prepare");
    if (asset.decimals > SCALE) return refuse(`${asset.label} has more than ${SCALE} decimals, so it cannot be capped`, "Send it from your own wallet with prepare");
    const capKey = asset.keys.find((candidate) => Object.hasOwn(policy.caps, candidate));
    if (capKey === undefined) return refuse(`There is no cap for ${asset.label}`, capAdvice(asset));
    // The cap comes from the key that matched; the window is keyed by the asset's one canonical identity.
    const key = windowKey(proposal.chainId, asset);
    const entry = spend.get(key) ?? { asset, cap: policy.caps[capKey]!, amount: 0n };
    entry.amount += toScaled(amount, asset.decimals);
    spend.set(key, entry);
    return undefined;
  };
  for (const movement of proposal.movements) {
    const refusal = add(movement.asset, movement.amount);
    if (refusal) return refusal;
  }
  const feeRefusal = add(proposal.native, max);
  if (feeRefusal) return feeRefusal;

  const debits: Debit[] = [];
  for (const [key, { asset, cap, amount }] of spend) {
    if (amount > cap.perTx) {
      return refuse(
        `The limit is ${formatScaled(cap.perTx)} per transaction for ${asset.label}, and this would spend ${formatScaled(amount)}`,
        "Send a smaller amount, raise the limit in your policy, or send it from your own wallet with prepare",
      );
    }
    // The window key is now an address or a native marker; the symbol key, when the asset has one, is the
    // key older entries still sit under, so the ledger can count them without dropping or doubling spend.
    const legacyKey = asset.keys.find((candidate) => !isAddressKey(candidate));
    debits.push({ key, amount, cap, label: asset.label, legacyKey });
  }

  const confirm = strict || policy.confirm === "always";
  return { ok: true, confirm, notes, debits };
}
