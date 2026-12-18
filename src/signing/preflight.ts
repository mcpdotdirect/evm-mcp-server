import type { Address, Hex } from "viem";

/**
 * The preflight seam: where a command that inspects a transaction before it is signed will run.
 *
 * `submit` calls it once the policy has allowed a transaction and before it reserves any spend, in
 * both rounds of a confirmation (the second round re-runs it against the re-checked transaction),
 * so it runs twice for one confirmed send and nothing here bounds how long it takes: a command that
 * plugs in must bound its own time. Today it does nothing, so a transaction the policy allows goes on to the ledger unchanged. The
 * command itself, its configuration and what it may answer belong to a later change; this file is
 * the one place that change replaces.
 */

/** What a preflight is shown, and nothing more: no key, no signature, no request metadata. */
export interface PreflightTransaction {
  chain_id: number;
  to: Address;
  data: Hex;
  /** Native currency in wei, as a decimal string. */
  value: string;
}

export type Preflight = (transaction: PreflightTransaction) => Promise<void>;

const none: Preflight = async () => {};

let current: Preflight = none;

/** Runs the preflight for one transaction. */
export function preflight(transaction: PreflightTransaction): Promise<void> {
  return current(transaction);
}

/** Replaces the preflight, or restores the one that does nothing. For tests, and for the change that adds the command. */
export function setPreflight(implementation?: Preflight): void {
  current = implementation ?? none;
}
