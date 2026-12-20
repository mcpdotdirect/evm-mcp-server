import { createHmac, randomBytes } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { keccak256, type Address, type Hex, type TransactionSerializable } from "viem";
import { z } from "zod";
import { EvmError, toEvmError, toolErrorData } from "../core/errors.js";
import { amount, grouped } from "../core/output.js";
import { shortAddress } from "../core/registry.js";
import type { Pinned } from "../core/tools/pinned.js";
import { checkPlan, feePerGas, input as prepareInput, planFor, prepareTool, type Plan } from "../core/tools/prepare.js";
import { preflight } from "../signing/preflight.js";
import { check, stops, type Verdict } from "../signing/policy.js";
import { buildProposal, feeCeiling, feeCeilingsFrom } from "../signing/proposal.js";
import { createLedger, type Ledger } from "../signing/ledger.js";
import { awaitReceipt, broadcast } from "../signing/send.js";
import type { SignerConfig } from "../signing/signer.js";
import { confirmations as processConfirmations, createOperationDigest, isConfirmationState, type ConfirmationState, type Confirmations } from "./request-state.js";

/**
 * `submit`: signs and sends one transfer or approval with the server's own signer, after the
 * signing policy allows it and the person approves it in a form. It exists only over stdio, and
 * only when a signer is configured. Every way it can refuse ends the same way: nothing was sent (and,
 * except when the network refuses the signed transaction, nothing was signed), and `prepare`'s
 * handoff lets the person sign in their own wallet instead.
 */

const NAME = "submit";
const FORM = "confirm";

type Signing = Extract<SignerConfig, { mode: "signing" }>;

export interface SubmitDeps {
  signing: Signing;
  /** The confirmations to use; the process-wide ones by default. Tests pass their own. */
  confirmations?: Confirmations;
  ledger?: Ledger;
  /** How long to wait for a receipt before reporting the transaction as pending, and how often to look. */
  receiptTimeoutMs?: number;
  pollMs?: number;
}

/** The sender is the signer's account, so a caller cannot name one; and the review page belongs to `prepare`. */
const submitInput = prepareInput.omit({ from: true, reviewPage: true });
type SubmitInput = z.infer<typeof submitInput>;
type Request = SubmitInput & { from: Address };

interface Refusal {
  reason: string;
  next: string;
}

type Ok = Extract<Verdict, { ok: true }>;

interface Judged {
  pinned: Pinned;
  plan: Plan;
  verdict: Ok;
  /** The gas limit that is signed, with headroom over the estimate. */
  gasLimit: bigint;
  fees: Awaited<ReturnType<typeof feePerGas>>;
  /** The most the fee can cost in wei, at this gas limit and fee. */
  cost: bigint;
  /** What the preflight command warned, when it did. Part of what the person confirms. */
  warning?: string;
}

/** The code a person types to approve one confirmation. It comes from a key only this process holds, so the sealed state does not reveal it. */
const CODE_KEY = randomBytes(32);
const codeFor = (nonce: string): string =>
  (BigInt(`0x${createHmac("sha256", CODE_KEY).update(nonce).digest("hex").slice(0, 12)}`) % 1_000_000n).toString().padStart(6, "0");

/** How many fee ceilings above the fresh fee a confirmation made earlier may have shown (about two decades). */
const CEILING_STEPS = 7;

/**
 * Runs the steps that must not overlap: reading the account's next nonce, signing with it and
 * sending. Two transactions that read the nonce together would both take it, and the second would
 * replace the first or be refused as already known. One queue per chain and account.
 */
const queues = new Map<string, Promise<unknown>>();
function inOrder<T>(key: string, job: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(job);
  queues.set(key, run.catch(() => undefined));
  return run;
}

const sentence = (text: string) => text.trim().replace(/[.\s]+$/, "");
const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** Whether the client can show a form: it declared elicitation and did not limit it to URLs. */
function canShowForm(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities()) as ClientCapabilities | undefined;
  const elicitation = declared?.elicitation;
  if (!elicitation) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/**
 * Plans the request, asks the node whether it would work, and runs it through the signing policy
 * and then the preflight. Both rounds of a confirmation run this, so the second round judges what
 * is true then, not what was true when the person was asked.
 */
async function judge(request: Request, signing: Signing): Promise<{ refusal: Refusal } | { judged: Judged }> {
  const { pinned, plan } = await planFor(request);
  const { chain } = pinned;
  // A call is not described by what it moves, so it is not signed here whatever the policy says.
  if (!plan.effects) {
    return { refusal: { reason: "submit signs only transfers and approvals, and this is a contract call", next: "Prepare it and sign it in a wallet instead" } };
  }
  const checked = await checkPlan(pinned, request.from, plan);
  if (checked.status !== "ok") {
    return { refusal: { reason: `it would not go through: ${checked.reason}`, next: "Fix that and try again" } };
  }
  const [fees, gasPrice] = await Promise.all([feePerGas(pinned), pinned.client.getGasPrice().catch((error) => { throw toEvmError(error); })]);
  const estimate = BigInt(checked.gasEstimate);
  const gasLimit = (estimate * 12n) / 10n;
  const cost = gasLimit * fees.max;
  const verdict = check(signing.policy, buildProposal({ chain, plan, simulated: true, fee: { max: cost, estimate: estimate * gasPrice } }));
  if (!verdict.ok) return { refusal: { reason: verdict.reason, next: verdict.next } };
  // The preflight sees only what the policy already allowed, and its answer can only stop the send or add a warning.
  const answer = await preflight(signing.policy.preflight, { chain_id: chain.id, to: plan.to, value: plan.value.toString(), data: plan.data });
  const next = "Use prepare to review it and send it from your own wallet";
  if (answer.decision === "block") return { refusal: { reason: answer.reason, next } };
  if (answer.decision !== "warn") return { judged: { pinned, plan, verdict, gasLimit, fees, cost } };
  if (stops(signing.policy, "hook-warning")) return { refusal: { reason: answer.reason, next } };
  return { judged: { pinned, plan, verdict: { ...verdict, notes: [...verdict.notes, answer.reason] }, gasLimit, fees, cost, warning: answer.reason } };
}

/** What the person confirms, as strings, with the preflight's warning when it gave one. The fee is a ceiling, so a small move in the fee between the rounds still matches it. */
const digestOf = (judged: Judged, from: Address, ceiling: bigint) =>
  createOperationDigest(NAME, {
    chainId: String(judged.pinned.chain.id),
    from,
    to: judged.plan.to,
    data: judged.plan.data,
    value: judged.plan.value.toString(),
    feeCeiling: ceiling.toString(),
    // A warning the person was shown is part of what they approved; one they were not shown does not match.
    ...(judged.warning === undefined ? {} : { preflightWarning: judged.warning }),
  });

/** OP Stack chains (Base, Optimism and the like) charge a data fee for posting the transaction to Ethereum, on top of the gas fee and outside it. */
const chargesDataFee = (chain: Pinned["chain"]): boolean => chain.contracts?.gasPriceOracle !== undefined;

/**
 * The addresses the transaction names, in full. The summary shortens them, and an address that
 * differs from the intended one only in its middle looks the same shortened, so the person who
 * approves sees every address the transaction can move funds to or give an allowance to.
 */
function addressLines(effects: NonNullable<Plan["effects"]>): string[] {
  return [
    effects.recipient && `Recipient, in full: ${effects.recipient}.`,
    effects.spender && `Spender, in full: ${effects.spender}.`,
    effects.token && `Token contract, in full: ${effects.token.address}.`,
  ].filter((line): line is string => Boolean(line));
}

function formMessage(judged: Judged, from: Address, signing: Signing, ceiling: bigint, code: string): string {
  const { chain } = judged.pinned;
  const fee = amount(ceiling, chain.nativeCurrency.decimals);
  return [
    `Sign and send this from ${shortAddress(from)}, using ${signing.signer.describe()}?`,
    ...judged.plan.warnings,
    ...judged.verdict.notes,
    `${capitalized(judged.plan.effect)}, on ${chain.name}.`,
    ...addressLines(judged.plan.effects!),
    `Gas fee: at most ${grouped(fee.formatted)} ${chain.nativeCurrency.symbol}${chargesDataFee(chain) ? ", plus a separate data fee that this limit does not include" : ""}.`,
    `To approve, type this code: ${code}. Decline or cancel to stop; nothing is signed until you approve.`,
  ].join("\n");
}

const text = (message: string, structured: Record<string, unknown>): CallToolResult => ({
  content: [{ type: "text", text: message }],
  structuredContent: structured,
});

/** Nothing was signed. Says why, and gives `prepare`'s handoff so the person can still sign in their own wallet. */
async function refused(request: Request, why: Refusal, outcome = "Nothing was signed or sent"): Promise<CallToolResult> {
  const lead = `${outcome}: ${sentence(why.reason)}. ${sentence(why.next)}.`;
  let handoff: string | undefined;
  try {
    handoff = (await prepareTool.run({ ...request, reviewPage: undefined })).summary;
  } catch {
    // The handoff is a courtesy; the refusal stands without it.
  }
  return text(handoff ? `${lead}\n\nThe person can still make this transaction in their own wallet:\n${handoff}` : lead, {
    status: "refused",
    reason: sentence(why.reason),
    next: sentence(why.next),
  });
}

/** Registers `submit` on the redacting view of the server. */
export function registerSubmit(server: McpServer, deps: SubmitDeps): void {
  const { signing } = deps;
  const { signer } = signing;
  const confirmations = deps.confirmations ?? processConfirmations;
  const receiptTimeoutMs = deps.receiptTimeoutMs ?? 30_000;
  const pollMs = deps.pollMs ?? 1_000;
  let ledger = deps.ledger;

  async function send(request: Request, judged: Judged): Promise<CallToolResult> {
    const { pinned, plan } = judged;
    const { chain, client } = pinned;
    ledger ??= createLedger({ path: signing.ledgerPath });
    const reservation = await ledger.reserve(judged.verdict.debits);
    if (!reservation.ok) return refused(request, reservation);
    const sending = await inOrder(`${chain.id}:${request.from}`, async (): Promise<{ hash: Hex } | { rejection: string; released: boolean }> => {
      let serialized: Hex;
      try {
        const nonce = await client.getTransactionCount({ address: request.from, blockTag: "pending" });
        const common = { chainId: chain.id, to: plan.to, data: plan.data, value: plan.value, nonce, gas: judged.gasLimit };
        const { fields } = judged.fees;
        const transaction: TransactionSerializable = fields.maxFeePerGas !== undefined
          ? { ...common, type: "eip1559", maxFeePerGas: BigInt(fields.maxFeePerGas), maxPriorityFeePerGas: BigInt(fields.maxPriorityFeePerGas ?? "0") }
          : { ...common, type: "legacy", gasPrice: BigInt(fields.gasPrice!) };
        serialized = await signer.signTransaction(transaction);
      } catch (error) {
        await ledger!.refund(reservation.id);
        throw toEvmError(error);
      }
      const outcome = await broadcast(client, serialized);
      if ("sent" in outcome) return { hash: outcome.sent };
      if ("refused" in outcome) {
        // The node turned the transaction away and no earlier endpoint left its delivery in doubt
        // (every endpoint that answered refused it cleanly), so it was certainly not sent anywhere:
        // release its spend.
        const released = await ledger!.refund(reservation.id);
        return { rejection: toEvmError(outcome.refused).detail, released };
      }
      // Its delivery is unknown: an endpoint may hold it, so the spend has to stand.
      const expected = keccak256(serialized);
      const explorer = chain.blockExplorers?.default.url;
      throw new EvmError(
        "DELIVERY_UNKNOWN",
        `It is not known whether the network received the transaction from ${shortAddress(request.from)}. If it did, its hash is ${expected}`,
        `Look that hash up${explorer ? ` (${explorer.replace(/\/$/, "")}/tx/${expected})` : ""}, or the account's recent transactions on a block explorer, before trying again; its spend stays counted against the cap`,
      );
    });
    // The handoff makes its own network calls, so it runs after the queue is released.
    if ("rejection" in sending) {
      const next = sending.released ? "The spend was released" : "The spend could not be released, so it stays counted against the cap";
      return refused(request, { reason: `the network refused it: ${sending.rejection}`, next }, "Nothing was sent");
    }
    const { hash } = sending;
    const mined = await awaitReceipt(client, hash, receiptTimeoutMs, pollMs);
    const base = { hash, chainId: chain.id, from: request.from, to: plan.to };
    const explorer = chain.blockExplorers?.default.url;
    const where = explorer ? ` ${explorer.replace(/\/$/, "")}/tx/${hash}` : "";
    const done = `${capitalized(plan.effect)}, on ${chain.name}.`;
    if (!mined) {
      return text(`${done} The transaction was sent and has not been seen mined yet. Its hash is ${hash}${where}; check it there for the result.`, { status: "pending", ...base });
    }
    const block = { blockNumber: mined.blockNumber.toString(), gasUsed: mined.gasUsed.toString() };
    if (mined.status === "reverted") {
      return text(`${done} The transaction was mined in block ${mined.blockNumber.toLocaleString("en-US")} but reverted, so it did not take effect and the fee was spent. Its hash is ${hash}${where}.`, { status: "reverted", ...base, ...block });
    }
    return text(`${done} Sent and mined in block ${mined.blockNumber.toLocaleString("en-US")}. Its hash is ${hash}${where}.`, { status: "sent", ...base, ...block });
  }

  server.registerTool(
    NAME,
    {
      title: "Sign and send a transaction",
      description:
        "Signs and sends one transfer (native currency or an ERC-20) or one ERC-20 approval with this server's own account, then reports the transaction hash. " +
        "It takes the same arguments as prepare except from and reviewPage: the account is fixed by the person who runs the server, and keys are never arguments. " +
        "The server's signing policy decides first, and then the person approves it in a form with a code they type back. Contract calls are never signed here; use prepare. " +
        "When it cannot sign (the policy refuses, the client cannot show a form, or the person declines) it says nothing was signed or sent, and when the network refuses the transaction it says nothing was sent; either way it gives prepare's handoff, which you pass on to the person. " +
        "If the transaction is not mined within about 30 seconds it returns its hash with status pending, not an error.",
      inputSchema: submitInput,
      annotations: { title: "Sign and send a transaction", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args: SubmitInput, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult> => {
      const request: Request = { ...args, from: signer.address() };
      try {
        if (ctx.http) return await refused(request, { reason: "submit signs only over stdio, and this is an HTTP request", next: "Sign it in a wallet instead" });
        const judgement = await judge(request, signing);
        if ("refusal" in judgement) return await refused(request, judgement.refusal);
        const { judged } = judgement;
        if (!judged.verdict.confirm) {
          for (const note of judged.verdict.notes) console.error(`Signing policy: ${note}`);
          return await send(request, judged);
        }
        const state = ctx.mcpReq.requestState() as unknown;
        if (!isConfirmationState(state)) {
          if (!canShowForm(server, ctx)) {
            return await refused(request, { reason: "this client cannot show the confirmation form the person has to approve", next: "Sign it in a wallet instead" });
          }
          const ceiling = feeCeiling(judged.cost);
          const sealed = await confirmations.mint(await digestOf(judged, request.from, ceiling), ctx);
          const minted = (await confirmations.codec.verify(sealed, ctx)) as ConfirmationState;
          return inputRequired({
            requestState: sealed,
            inputRequests: {
              [FORM]: inputRequired.elicit({
                message: formMessage(judged, request.from, signing, ceiling, codeFor(minted.nonce)),
                requestedSchema: {
                  type: "object",
                  properties: { code: { type: "string", title: "Code", description: "The code from the message above, to approve." } },
                  required: ["code"],
                },
              }),
            },
          });
        }
        const answer = inputResponse(ctx.mcpReq.inputResponses, FORM);
        if (answer.kind !== "elicit" || answer.action !== "accept") {
          const stopped = answer.kind === "elicit" ? (answer.action === "decline" ? "declined" : "cancelled") : "did not answer";
          return await refused(request, { reason: `the person ${stopped} it`, next: "Nothing will be signed unless they approve it" });
        }
        const typed = answer.content?.code;
        if (typeof typed !== "string" || typed.trim() !== codeFor(state.nonce)) {
          return await refused(request, { reason: "the code the person typed was not the one shown", next: "Ask again if they still want it" });
        }
        let approved = false;
        for (const ceiling of feeCeilingsFrom(judged.cost, CEILING_STEPS)) {
          if (confirmations.consume(state, await digestOf(judged, request.from, ceiling))) {
            approved = true;
            break;
          }
        }
        if (!approved) {
          return await refused(request, { reason: "what the person approved no longer matches this transaction, or its fee has risen above what they were shown", next: "Ask again to approve it as it is now" });
        }
        return await send(request, judged);
      } catch (error) {
        const data = toolErrorData(error);
        return { isError: true, content: [{ type: "text", text: `${data.message}. ${data.next}` }], structuredContent: { error: data } };
      }
    },
  );
}
