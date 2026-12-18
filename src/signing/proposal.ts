import type { Plan } from "../core/tools/prepare.js";
import { MAX_SYMBOL, onchainText } from "../core/output.js";
import { tokenShortLabel } from "../core/registry.js";
import type { Asset, Proposal, Risk } from "./policy.js";

/**
 * Turns what `prepare` worked out into the description the signing policy judges. A transfer and
 * an approval are described exactly; a call is not, because the server cannot name and measure
 * everything an arbitrary call does, so it is marked unclassified and the policy refuses it.
 */

export interface ProposalSource {
  chain: { id: number; nativeCurrency: { symbol: string; decimals: number } };
  plan: Plan;
  /** The node's gas estimate succeeded for this transaction. */
  simulated: boolean;
  /** The most the fee can cost in wei, and the chain's current estimate of it. */
  fee: { max: bigint; estimate: bigint };
}

/** The native currency as the policy names it: its symbol, which the chain list gives. */
export function nativeAsset(chain: ProposalSource["chain"]): Asset {
  const label = onchainText(chain.nativeCurrency.symbol, MAX_SYMBOL) || "the native currency";
  return { keys: [chain.nativeCurrency.symbol], label, decimals: chain.nativeCurrency.decimals };
}

/**
 * An ERC-20 as the policy names it: always by chain and address, and by the list's symbol when the
 * token is on Uniswap's list. The address comes first, so a cap set for this one token beats a cap
 * set by symbol. A token's own symbol is a claim, so it is never a key.
 */
function tokenAsset(chainId: number, token: NonNullable<NonNullable<Plan["effects"]>["token"]>): Asset {
  const address = `${chainId}:${token.address.toLowerCase()}`;
  return {
    keys: token.listed ? [address, token.listed] : [address],
    label: tokenShortLabel(chainId, token.address),
    decimals: token.decimals,
  };
}

export function buildProposal({ chain, plan, simulated, fee }: ProposalSource): Proposal {
  const native = nativeAsset(chain);
  const effects = plan.effects;
  const base = { chainId: chain.id, native, fee, simulated };
  if (!effects) {
    return { ...base, recipients: [], spenders: [], movements: [], risks: [], classified: false };
  }
  const asset = effects.token ? tokenAsset(chain.id, effects.token) : native;
  if (effects.kind === "transfer") {
    return {
      ...base,
      recipients: effects.recipient ? [effects.recipient] : [],
      spenders: [],
      movements: [{ asset, amount: effects.amount, kind: "send" }],
      risks: [],
      classified: true,
    };
  }
  const risks: Risk[] = effects.unlimited
    ? [{ flag: "unlimited-approval", note: `This approval lets the spender move all of the holder's ${asset.label} with no limit` }]
    : [];
  return {
    ...base,
    recipients: [],
    spenders: effects.spender ? [effects.spender] : [],
    movements: [{ asset, amount: effects.amount, kind: "approval" }],
    risks,
    classified: true,
  };
}

/**
 * The smallest 1, 2 or 5 times a power of ten that is at least `cost`. The person confirms a fee
 * ceiling in this series rather than a figure that moves with every block, so a small change in
 * the fee between the two rounds still matches the confirmation while a large one does not.
 */
export function feeCeiling(cost: bigint): bigint {
  if (cost <= 1n) return 1n;
  let magnitude = 1n;
  while (magnitude * 10n < cost) magnitude *= 10n;
  for (const step of [1n, 2n, 5n]) if (magnitude * step >= cost) return magnitude * step;
  return magnitude * 10n;
}

/** The next ceiling in the 1, 2, 5 series. */
function nextCeiling(ceiling: bigint): bigint {
  return ceiling.toString().startsWith("2") ? (ceiling * 5n) / 2n : ceiling * 2n;
}

/** The ceilings from the one that covers `cost` upward: every value a confirmation given at a higher fee may have shown. */
export function feeCeilingsFrom(cost: bigint, count: number): bigint[] {
  const ceilings = [feeCeiling(cost)];
  while (ceilings.length < count) ceilings.push(nextCeiling(ceilings[ceilings.length - 1]!));
  return ceilings;
}
