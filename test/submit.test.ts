/**
 * submit against a fake RPC and an in-memory client: what it signs, what it refuses and says, the
 * confirmation form, the spend ledger, and what it reports when the network does not answer.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { decodeFunctionData, erc20Abi, HttpRequestError, keccak256, parseEther, parseTransaction, recoverTransactionAddress, RpcRequestError, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { setExplorerFetch } from "../src/core/explorers.js";
import { setTransportProvider } from "../src/core/services/clients.js";
import { setSigningInfo } from "../src/core/signing-info.js";
import { createConfirmations, type Confirmations } from "../src/mcp/request-state.js";
import { withRedaction } from "../src/mcp/redaction.js";
import { createServer } from "../src/mcp/server.js";
import { registerSubmit } from "../src/mcp/submit.js";
import { createLedger, type Ledger } from "../src/signing/ledger.js";
import { presetPolicy, type Policy } from "../src/signing/policy.js";
import { rejectedByNode } from "../src/signing/send.js";
import { setPreflight, type PreflightResult, type PreflightTransaction } from "../src/signing/preflight.js";
import type { Signer, SignerConfig } from "../src/signing/signer.js";
import { ANVIL_ADDRESS, ANVIL_KEY } from "./helpers.js";
import { fakeChain, type FakeSend } from "./support/fake-chain.js";
import { fakeExplorer } from "./support/fake-explorer.js";

const TO = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const SPENDER = "0x4444444444444444444444444444444444444444";
const OTHER = "0x5555555555555555555555555555555555555555";
// On Uniswap's token list (USDC on Base) and the curated spender list (Permit2).
const KNOWN = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
// Canonical spend-window keys for these sends on Base (chain 8453): native by a fixed marker,
// a token by its lowercased address, whichever way its cap was named.
const NATIVE_KEY = "8453:native";
const USDC_KEY = `8453:${KNOWN.toLowerCase()}`;

const ETH = 10n ** 18n;
const FEES = { baseFee: 1_000_000_000n, priority: 100_000_000n, gasPrice: 1_100_000_000n };

const usdc = {
  abi: erc20Abi,
  handle: (name: string) => (name === "transfer" ? true : ({ symbol: "USDC", decimals: 6, approve: true })[name]),
};

const account = privateKeyToAccount(ANVIL_KEY);
const keySigner = (sign: Signer["signTransaction"] = (transaction) => account.signTransaction(transaction)): Signer => ({
  backend: "env",
  address: () => account.address,
  signTransaction: sign,
  describe: () => "a test key",
});

/** A standard policy with room for a transfer of ETH or USDC and its fee. */
const policyWith = (changes: Partial<Policy> = {}): Policy => ({
  ...presetPolicy("standard"),
  caps: {
    ETH: { perTx: ETH, per24h: 2n * ETH },
    USDC: { perTx: 100n * ETH, per24h: 200n * ETH },
    [`8453:${TOKEN}`]: { perTx: 100n * ETH, per24h: 200n * ETH },
  },
  ...changes,
});

type Reply = { action: "accept" | "decline" | "cancel"; content?: { code: string } };
type Answer = "approve" | "decline" | "cancel" | "wrong" | ((form: string, code: string) => Reply | Promise<Reply>);

interface Options {
  policy?: Policy;
  signer?: Signer;
  /** What the client declares it can do. Default: it can show forms. */
  capabilities?: Record<string, unknown>;
  answer?: Answer;
  send?: Omit<FakeSend, "raw">;
  balance?: bigint;
  legacy?: boolean;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "evm-submit-"));
  fakeExplorer({});
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setTransportProvider();
  setExplorerFetch();
  setPreflight();
  setSigningInfo();
});

async function setup(options: Options = {}) {
  const fees = { ...FEES };
  const raw: Hex[] = [];
  const send: FakeSend = { raw, ...options.send };
  fakeChain({
    balances: { [ANVIL_ADDRESS]: options.balance ?? ETH },
    calls: { [KNOWN]: usdc, [TOKEN]: usdc },
    code: { [KNOWN]: "0x60", [TOKEN]: "0x60" },
    fees,
    nonce: 7,
    send,
    legacy: options.legacy,
  });
  const config: Extract<SignerConfig, { mode: "signing" }> = {
    mode: "signing",
    signer: options.signer ?? keySigner(),
    policy: options.policy ?? policyWith(),
    ledgerPath: join(dir, "ledger.json"),
    notices: [],
  };
  // A confirmations of our own that remembers each state it seals, so a test can replay or forge one.
  const real: Confirmations = createConfirmations();
  const issued: string[] = [];
  const confirmations: Confirmations = { ...real, mint: async (digest, ctx) => { const sealed = await real.mint(digest, ctx); issued.push(sealed); return sealed; } };
  const ledger: Ledger = createLedger({ path: config.ledgerPath });
  const server = new McpServer({ name: "test", version: "0.0.0" }, { requestState: { verify: real.codec.verify } });
  registerSubmit(withRedaction(server), { signing: config, confirmations, ledger, receiptTimeoutMs: 60, pollMs: 10 });

  const forms: string[] = [];
  const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: (options.capabilities ?? { elicitation: { form: {} } }) as never });
  if (options.capabilities === undefined || "elicitation" in options.capabilities) {
    client.setRequestHandler("elicitation/create", async (request) => {
      const message = (request.params as { message: string }).message;
      forms.push(message);
      const code = /type this code: (\d{6})/.exec(message)?.[1] ?? "";
      const answer = options.answer ?? "approve";
      if (typeof answer === "function") return (await answer(message, code)) as never;
      if (answer === "decline" || answer === "cancel") return { action: answer };
      return { action: "accept", content: { code: answer === "wrong" ? (code === "000000" ? "000001" : "000000") : code } };
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const call = async (args: Record<string, unknown>) => {
    const result = (await client.callTool({ name: "submit", arguments: args })) as { content: { text: string }[]; structuredContent?: Record<string, any>; isError?: boolean };
    return { text: result.content.map((part) => part.text).join("\n"), data: result.structuredContent, isError: result.isError === true };
  };
  /** A round of the conversation made by hand, for replaying or forging what the client sends back. */
  const callRaw = (params: Record<string, unknown>) =>
    (client as unknown as { request(r: unknown): Promise<{ content: { text: string }[]; structuredContent?: Record<string, any> }> }).request({
      method: "tools/call",
      params: { name: "submit", ...params },
    });
  return { client, config, ledger, fees, raw, forms, issued, call, callRaw };
}

const transfer = (amount = "0.1") => ({ chain: "base", kind: "transfer", to: TO, amount });

describe("submit sends what the person approved", () => {
  test("a native transfer: one form, one signed transaction from the signer, one report", async () => {
    const { call, forms, raw, ledger } = await setup();
    const { text, data } = await call(transfer());

    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain("Sign and send this from 0xf39Fd6...2266, using a test key?");
    expect(forms[0]).toContain("Send 0.1 ETH to 0x222222...2222, on Base.");
    expect(forms[0]).toContain(`Recipient, in full: ${TO}.`);
    expect(forms[0]).toContain("Gas fee: at most 0.00005 ETH, plus a separate data fee that this limit does not include.");
    expect(forms[0]).toMatch(/To approve, type this code: \d{6}\. Decline or cancel to stop; nothing is signed until you approve\./);

    expect(raw).toHaveLength(1);
    const sent = parseTransaction(raw[0]!);
    expect(sent).toMatchObject({ type: "eip1559", chainId: 8453, to: TO, value: ETH / 10n, nonce: 7, gas: 25_200n });
    expect(sent.data ?? "0x").toBe("0x");
    // What is signed never costs more than the ceiling the person was shown.
    expect(sent.maxFeePerGas! * sent.gas!).toBeLessThanOrEqual(parseEther("0.00005"));
    expect(await recoverTransactionAddress({ serializedTransaction: raw[0]! as never })).toBe(ANVIL_ADDRESS);

    const hash = keccak256(raw[0]!);
    expect(data).toEqual({ status: "sent", hash, chainId: 8453, from: ANVIL_ADDRESS, to: TO, blockNumber: "101", gasUsed: "21000" });
    expect(text).toStartWith("Send 0.1 ETH to 0x222222...2222, on Base. Sent and mined in block 101.");
    expect(text).toContain(`/tx/${hash}`);
    // The value and the most the fee can cost are counted against the ETH cap: 0.1 ETH plus 25,200 gas at 1.3 gwei.
    expect(await ledger.used(NATIVE_KEY)).toBe(ETH / 10n + 32_760_000_000_000n);
  });

  test("an ERC-20 transfer of a listed token is signed as the token's transfer call", async () => {
    const { call, forms, raw, ledger } = await setup();
    const { data } = await call({ chain: "base", kind: "transfer", token: KNOWN, to: TO, amount: "25" });
    expect(forms[0]).toContain("Send 25 USDC to 0x222222...2222, on Base.");
    expect(forms[0]).toContain(`Recipient, in full: ${TO}.`);
    expect(forms[0]).toContain(`Token contract, in full: ${KNOWN}.`);
    const sent = parseTransaction(raw[0]!);
    expect(sent.to?.toLowerCase()).toBe(KNOWN.toLowerCase());
    expect(sent.value).toBeUndefined();
    expect(decodeFunctionData({ abi: erc20Abi, data: sent.data! })).toMatchObject({ functionName: "transfer", args: [TO, 25_000_000n] });
    expect(data).toMatchObject({ status: "sent", to: KNOWN });
    expect(await ledger.used(USDC_KEY)).toBe(25n * ETH);
  });

  test("an approval of an exact amount to a spender", async () => {
    const { call, raw, forms } = await setup();
    const { data } = await call({ chain: "base", kind: "approve", token: KNOWN, spender: PERMIT2, amount: "10" });
    expect(forms[0]).toContain(`Spender, in full: ${PERMIT2}.`);
    expect(forms[0]).toContain(`Token contract, in full: ${KNOWN}.`);
    expect(data?.status).toBe("sent");
    expect(decodeFunctionData({ abi: erc20Abi, data: parseTransaction(raw[0]!).data! })).toMatchObject({ functionName: "approve", args: [PERMIT2, 10_000_000n] });
  });

  test("the form shows each address in full, so a lookalike that shortens the same way is told apart", async () => {
    const lookalike = "0x2222229999999999999999999999999999992222";
    // Both shorten to 0x222222...2222 in the summary; only the full line tells them apart.
    const { call, forms } = await setup();
    await call({ ...transfer(), to: lookalike });
    await call(transfer());
    expect(forms[0]).toContain("to 0x222222...2222, on Base");
    expect(forms[1]).toContain("to 0x222222...2222, on Base");
    expect(forms[0]).toContain(`Recipient, in full: ${lookalike}.`);
    expect(forms[0]).not.toContain(`Recipient, in full: ${TO}.`);
    expect(forms[1]).toContain(`Recipient, in full: ${TO}.`);
  });

  test("the sender is the signer's account: from is not an input, and one passed anyway changes nothing", async () => {
    const { client, raw, call } = await setup();
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "submit")!;
    const names = Object.keys((tool.inputSchema as { properties: object }).properties);
    expect(names).not.toContain("from");
    expect(names).not.toContain("reviewPage");
    const { data } = await call({ ...transfer(), from: "0x1111111111111111111111111111111111111111" });
    expect(data).toMatchObject({ status: "sent", from: ANVIL_ADDRESS });
    expect(await recoverTransactionAddress({ serializedTransaction: raw[0]! as never })).toBe(ANVIL_ADDRESS);
  });

  test("with the confirm setting off the send happens in one round, and the policy's notes go to stderr, not a form", async () => {
    const { call, forms, raw } = await setup({ policy: policyWith({ confirm: "never" }) });
    const { data } = await call(transfer());
    expect(forms).toHaveLength(0);
    expect(raw).toHaveLength(1);
    expect(data?.status).toBe("sent");
  });

  test("policy off sends with no cap and leaves nothing in the ledger", async () => {
    const { call, forms, raw, ledger } = await setup({ policy: presetPolicy("off") });
    const { data } = await call(transfer());
    expect(forms).toHaveLength(0);
    expect(raw).toHaveLength(1);
    expect(data?.status).toBe("sent");
    expect(await ledger.used(NATIVE_KEY)).toBe(0n);
  });
});

describe("submit never signs what it should not", () => {
  test("a contract call is refused in every policy mode, with prepare's handoff", async () => {
    for (const policy of [policyWith(), presetPolicy("off"), presetPolicy("strict")]) {
      const { call, raw, forms } = await setup({ policy });
      const { text, data } = await call({ chain: "base", kind: "call", to: TOKEN, function: "deposit()", args: [] });
      expect(data).toMatchObject({ status: "refused", reason: "submit signs only transfers and approvals, and this is a contract call" });
      expect(text).toStartWith("Nothing was signed or sent: submit signs only transfers and approvals, and this is a contract call. Prepare it and sign it in a wallet instead.");
      expect(text).toContain("The person can still make this transaction in their own wallet:");
      expect(raw).toHaveLength(0);
      expect(forms).toHaveLength(0);
    }
  });

  test("a transaction the node says would fail is refused, and nothing is asked", async () => {
    const { call, raw, forms } = await setup({ balance: ETH / 100n });
    const { data, text } = await call(transfer("0.5"));
    expect(data?.status).toBe("refused");
    expect(data?.reason).toStartWith("it would not go through");
    expect(text).toStartWith("Nothing was signed or sent: it would not go through");
    expect(raw).toHaveLength(0);
    expect(forms).toHaveLength(0);
  });

  test("a client that cannot show a form gets a refusal and the handoff, never a send", async () => {
    for (const capabilities of [{}, { elicitation: { url: {} } }]) {
      const { call, raw } = await setup({ capabilities });
      const { data, text } = await call(transfer());
      expect(data).toMatchObject({ status: "refused", reason: "this client cannot show the confirmation form the person has to approve", next: "Sign it in a wallet instead" });
      expect(text).toContain("The person can still make this transaction in their own wallet:");
      expect(raw).toHaveLength(0);
    }
  });

  test("a client that can show forms among other things is asked", async () => {
    const { call, forms } = await setup({ capabilities: { elicitation: {} } });
    expect((await call(transfer())).data?.status).toBe("sent");
    expect(forms).toHaveLength(1);
  });

  test("a person who declines or cancels signs nothing", async () => {
    for (const answer of ["decline", "cancel"] as const) {
      const { call, raw, ledger } = await setup({ answer });
      const { data } = await call(transfer());
      expect(data).toMatchObject({ status: "refused", reason: `the person ${answer === "decline" ? "declined" : "cancelled"} it` });
      expect(raw).toHaveLength(0);
      expect(await ledger.used(NATIVE_KEY)).toBe(0n);
    }
  });

  test("a wrong code is refused", async () => {
    const { call, raw } = await setup({ answer: "wrong" });
    const { data } = await call(transfer());
    expect(data).toMatchObject({ status: "refused", reason: "the code the person typed was not the one shown" });
    expect(raw).toHaveLength(0);
  });

  test("each form carries its own code, and the code of an earlier confirmation does not approve a later one", async () => {
    const codes: string[] = [];
    const { call, raw } = await setup({
      answer: (_form, code) => {
        codes.push(code);
        // The first confirmation is declined; the second is answered with the first one's code.
        return codes.length === 1 ? { action: "decline" } : { action: "accept", content: { code: codes[0]! } };
      },
    });
    await call(transfer());
    const { data } = await call(transfer());
    expect(codes).toHaveLength(2);
    expect(codes[1]).not.toBe(codes[0]);
    expect(data).toMatchObject({ status: "refused", reason: "the code the person typed was not the one shown" });
    expect(raw).toHaveLength(0);
  });

  test("an HTTP request is refused before anything is judged", async () => {
    fakeChain({ balances: { [ANVIL_ADDRESS]: ETH }, fees: { ...FEES }, nonce: 7 });
    let handler!: (args: unknown, ctx: ServerContext) => Promise<{ content: { text: string }[]; structuredContent?: Record<string, unknown> }>;
    const stub = { registerTool: (_name: string, _config: unknown, run: typeof handler) => { handler = run; } } as unknown as McpServer;
    registerSubmit(stub, { signing: { mode: "signing", signer: keySigner(), policy: policyWith(), ledgerPath: join(dir, "ledger.json"), notices: [] } });
    const ctx = { http: {}, mcpReq: { requestState: () => undefined } } as unknown as ServerContext;
    const result = await handler(transfer(), ctx);
    expect(result.structuredContent).toMatchObject({ status: "refused", reason: "submit signs only over stdio, and this is an HTTP request" });
  });

  test("a requestState the server did not issue never reaches submit", async () => {
    const { callRaw, raw } = await setup();
    await expect(callRaw({ arguments: transfer(), requestState: "forged", inputResponses: { confirm: { action: "accept", content: { code: "123456" } } } })).rejects.toMatchObject({
      message: "Invalid or expired requestState",
      code: -32602,
    });
    expect(raw).toHaveLength(0);
  });

  test("a state that was used once cannot send again, even with the right code", async () => {
    const { call, callRaw, forms, issued, raw } = await setup();
    expect((await call(transfer())).data?.status).toBe("sent");
    const code = /type this code: (\d{6})/.exec(forms[0]!)![1]!;
    const replay = await callRaw({ arguments: transfer(), requestState: issued[0]!, inputResponses: { confirm: { action: "accept", content: { code } } } });
    expect(replay.structuredContent).toMatchObject({ status: "refused", reason: "what the person approved no longer matches this transaction, or its fee has risen above what they were shown" });
    expect(raw).toHaveLength(1);
  });

  test("a confirmation for one transaction does not approve another", async () => {
    const { call, callRaw, forms, issued, raw } = await setup({ answer: "decline" });
    await call(transfer("0.1"));
    const code = /type this code: (\d{6})/.exec(forms[0]!)![1]!;
    const other = await callRaw({ arguments: transfer("0.2"), requestState: issued[0]!, inputResponses: { confirm: { action: "accept", content: { code } } } });
    expect(other.structuredContent?.status).toBe("refused");
    expect(other.structuredContent?.reason).toContain("no longer matches");
    // Nor does it approve the same transaction to someone else.
    const elsewhere = await callRaw({ arguments: { ...transfer("0.1"), to: OTHER }, requestState: issued[0]!, inputResponses: { confirm: { action: "accept", content: { code } } } });
    expect(elsewhere.structuredContent?.reason).toContain("no longer matches");
    expect(raw).toHaveLength(0);
    // The very transaction that was shown still goes through: a wrong attempt does not spend the state.
    const same = await callRaw({ arguments: transfer("0.1"), requestState: issued[0]!, inputResponses: { confirm: { action: "accept", content: { code } } } });
    expect(same.structuredContent?.status).toBe("sent");
    expect(raw).toHaveLength(1);
  });

  test("a missing or malformed answer in the second round signs nothing", async () => {
    const { call, callRaw, issued, raw, forms } = await setup({ answer: "decline" });
    await call(transfer());
    const code = /type this code: (\d{6})/.exec(forms[0]!)![1]!;
    for (const inputResponses of [undefined, {}, { confirm: "yes" }, { confirm: { action: "accept" } }, { confirm: { action: "accept", content: { code: 123456 } } }, { confirm: { action: "accept", content: { code: ` ${code}x` } } }]) {
      const result = await callRaw({ arguments: transfer(), requestState: issued[0]!, ...(inputResponses === undefined ? {} : { inputResponses }) });
      expect(result.structuredContent?.status).toBe("refused");
    }
    expect(raw).toHaveLength(0);
  });
});

describe("submit and the fee", () => {
  test("a fee that moves a little between the rounds still matches what was approved", async () => {
    const { call, fees, raw } = await setup({
      answer: (_form, code) => {
        fees.baseFee = 1_100_000_000n; fees.gasPrice = 1_200_000_000n;
        return { action: "accept", content: { code } };
      },
    });
    expect((await call(transfer())).data?.status).toBe("sent");
    expect(raw).toHaveLength(1);
  });

  test("a fee that falls still matches", async () => {
    const { call, fees, raw } = await setup({
      answer: (_form, code) => {
        fees.baseFee = 500_000_000n; fees.gasPrice = 600_000_000n;
        return { action: "accept", content: { code } };
      },
    });
    expect((await call(transfer())).data?.status).toBe("sent");
    expect(raw).toHaveLength(1);
  });

  test("a fee that rises past the ceiling the person was shown is asked about again, not sent", async () => {
    const { call, fees, raw, ledger } = await setup({
      answer: (_form, code) => {
        fees.baseFee = 1_600_000_000n; fees.gasPrice = 1_700_000_000n;
        return { action: "accept", content: { code } };
      },
    });
    const { data } = await call(transfer());
    expect(data).toMatchObject({ status: "refused", next: "Ask again to approve it as it is now" });
    expect(data?.reason).toContain("its fee has risen above what they were shown");
    expect(raw).toHaveLength(0);
    expect(await ledger.used(NATIVE_KEY)).toBe(0n);
  });

  test("a chain from before EIP-1559 gets a legacy transaction priced by gasPrice", async () => {
    const { call, raw } = await setup({ legacy: true });
    const { data } = await call(transfer());
    expect(data).toMatchObject({ status: "sent" });
    expect(raw).toHaveLength(1);
    const sent = parseTransaction(raw[0]!);
    expect(sent).toMatchObject({ type: "legacy", chainId: 8453, to: TO, value: ETH / 10n, nonce: 7 });
    expect(sent.gasPrice).toBeGreaterThan(0n);
    expect(await recoverTransactionAddress({ serializedTransaction: raw[0]! as never })).toBe(ANVIL_ADDRESS);
  });

  test("a fee estimate that is more than twice the node's is refused by the policy", async () => {
    // The base fee and the gas price tell two stories: the policy sees max fee against the estimate.
    const { call, fees, raw } = await setup();
    fees.baseFee = 5_000_000_000n;
    fees.gasPrice = 1_000_000_000n;
    const { data } = await call(transfer());
    expect(data).toMatchObject({ status: "refused", reason: "The maximum fee is more than twice the chain's current estimate" });
    expect(raw).toHaveLength(0);
  });
});

describe("submit and the signing policy", () => {
  test("each refusal says what the policy said, and nothing is asked or signed", async () => {
    const cases: Array<[string, Policy, Record<string, unknown>, string]> = [
      ["recipient off the allowlist", presetPolicy("strict"), transfer(), "is not on the allowlist"],
      ["no cap for the token", policyWith({ caps: { ETH: { perTx: ETH, per24h: 2n * ETH } } }), { chain: "base", kind: "transfer", token: KNOWN, to: TO, amount: "1" }, "There is no cap for USDC"],
      ["no cap for the fee's currency", policyWith({ caps: { USDC: { perTx: 100n * ETH, per24h: 200n * ETH } } }), { chain: "base", kind: "transfer", token: KNOWN, to: TO, amount: "1" }, "There is no cap for ETH"],
      ["over the per-transaction cap", policyWith(), transfer("1.5"), "limit is 1 per transaction"],
      ["spender not listed", policyWith({ spenders: [PERMIT2.toLowerCase() as never] }), { chain: "base", kind: "approve", token: KNOWN, spender: SPENDER, amount: "10" }, "is not a listed spender"],
      ["unlimited approval, which the policy stops", policyWith(), { chain: "base", kind: "approve", token: KNOWN, spender: PERMIT2, amount: "unlimited", confirmUnlimited: true }, "with no limit"],
    ];
    for (const [name, policy, args, reason] of cases) {
      const { call, forms, raw } = await setup({ policy, balance: 10n * ETH });
      const { data, text } = await call(args);
      expect([name, data?.status, String(data?.reason)]).toEqual([name, "refused", expect.stringContaining(reason)]);
      expect(text).toStartWith("Nothing was signed or sent: ");
      expect(forms).toHaveLength(0);
      expect(raw).toHaveLength(0);
    }
  });

  test("an unlimited approval is refused by prepare's own check without the explicit flag", async () => {
    const { call, raw } = await setup();
    const { isError, text } = await call({ chain: "base", kind: "approve", token: KNOWN, spender: PERMIT2, amount: "unlimited" });
    expect(isError).toBe(true);
    expect(text).toContain("confirmUnlimited true");
    expect(raw).toHaveLength(0);
  });

  test("the second round counts a spend the first round could not have seen", async () => {
    // While the person reads the form, another send uses up the 24-hour cap.
    const { call, ledger, raw } = await setup({
      policy: policyWith({ caps: { ETH: { perTx: ETH, per24h: ETH / 5n } } }),
      answer: async (_form, code) => {
        await ledger.reserve([{ key: NATIVE_KEY, amount: ETH / 10n, cap: { perTx: ETH, per24h: ETH / 5n } }]);
        return { action: "accept", content: { code } };
      },
    });
    const { data } = await call(transfer("0.1"));
    expect(data?.status).toBe("refused");
    expect(raw).toHaveLength(0);
  });

  test("two sends at once cannot pass the 24-hour cap", async () => {
    const { call, raw } = await setup({ policy: policyWith({ confirm: "never", caps: { ETH: { perTx: ETH, per24h: (ETH * 15n) / 100n } } }) });
    const results = await Promise.all([call(transfer("0.1")), call(transfer("0.1"))]);
    expect(results.map(({ data }) => data?.status).sort()).toEqual(["refused", "sent"]);
    expect(raw).toHaveLength(1);
  });
});

describe("submit when the network does not answer cleanly", () => {
  test("a refusal from the node releases the spend and says nothing was sent", async () => {
    const { call, ledger, raw } = await setup({ send: { reject: "explicit" } });
    const { data, text } = await call(transfer());
    expect(data).toMatchObject({ status: "refused", reason: expect.stringContaining("the network refused it"), next: "The spend was released" });
    expect(text).toStartWith("Nothing was sent: the network refused it");
    expect(raw).toHaveLength(1);
    expect(await ledger.used(NATIVE_KEY)).toBe(0n);
  });

  test("an endpoint that does not answer, or times out, leaves the spend counted and says it is not known if it landed", async () => {
    for (const reject of ["unavailable", "timeout"] as const) {
      const { call, ledger } = await setup({ send: { reject } });
      const { isError, text, data } = await call(transfer());
      expect(isError).toBe(true);
      expect(data?.error).toMatchObject({ code: "DELIVERY_UNKNOWN", retriable: false });
      expect(text).toContain("It is not known whether the network received the transaction from 0xf39Fd6...2266");
      expect(text).toContain("its spend stays counted against the cap");
      expect(await ledger.used(NATIVE_KEY)).toBeGreaterThan(ETH / 10n);
    }
  });

  test("when delivery is not known the error names the hash the transaction has if it was sent", async () => {
    const { call, raw } = await setup({ send: { reject: "unavailable" } });
    const { text } = await call(transfer());
    const hash = keccak256(raw[0]!);
    expect(text).toContain(`If it did, its hash is ${hash}`);
    expect(text).toContain(`/tx/${hash}`);
  });

  test("a generic error code in words that do not say the transaction was turned away is not a refusal, and the spend stays counted", async () => {
    for (const reject of ["upstream", "known"] as const) {
      const { call, ledger } = await setup({ send: { reject } });
      const { data } = await call(transfer());
      expect(data?.error).toMatchObject({ code: "DELIVERY_UNKNOWN" });
      expect(await ledger.used(NATIVE_KEY)).toBeGreaterThan(ETH / 10n);
    }
  });

  test("a transaction not mined in time is reported as pending with its hash, not as an error", async () => {
    const { call, raw } = await setup({ send: { receipt: "pending" } });
    const { data, text, isError } = await call(transfer());
    expect(isError).toBe(false);
    expect(data).toMatchObject({ status: "pending", hash: keccak256(raw[0]!), from: ANVIL_ADDRESS, to: TO });
    expect(text).toContain("has not been seen mined yet");
  });

  test("a mined revert is reported as reverted, and the spend stays counted", async () => {
    const { call, ledger } = await setup({ send: { receipt: "reverted" } });
    const { data, text } = await call(transfer());
    expect(data).toMatchObject({ status: "reverted", blockNumber: "101" });
    expect(text).toContain("reverted, so it did not take effect and the fee was spent");
    expect(await ledger.used(NATIVE_KEY)).toBeGreaterThan(ETH / 10n);
  });

  test("a signer that fails sends nothing and leaves no spend behind", async () => {
    const { call, ledger, raw } = await setup({ signer: keySigner(async () => { throw new Error("the device is locked"); }) });
    const { isError } = await call(transfer());
    expect(isError).toBe(true);
    expect(raw).toHaveLength(0);
    expect(await ledger.used(NATIVE_KEY)).toBe(0n);
  });

  test("a node refusal that only arrives after a failover is not a clean refusal: delivery is unknown and the spend stays counted", async () => {
    // One endpoint takes the raw transaction and times out; viem fails over to a second, which
    // refuses it on a stricter local fee cap. The refusal is no proof it was turned away, because
    // the first endpoint may already hold it, so its spend must stand rather than be released.
    const { call, ledger, raw } = await setup({ send: { endpoints: ["timeout", "feecap"] } });
    const { isError, data, text } = await call(transfer());
    expect(isError).toBe(true);
    expect(data?.error).toMatchObject({ code: "DELIVERY_UNKNOWN", retriable: false });
    expect(text).toContain("It is not known whether the network received the transaction from 0xf39Fd6...2266");
    expect(text).toContain("its spend stays counted against the cap");
    expect(raw.length).toBeGreaterThanOrEqual(2); // both endpoints saw the transaction: a failover really happened
    expect(await ledger.used(NATIVE_KEY)).toBeGreaterThan(ETH / 10n);
  });

  test("an 'already known' reply from an earlier endpoint also makes a later refusal unknown, not a clean refusal", async () => {
    // The first endpoint answers that it already knows the transaction, so it holds it, then viem
    // fails over to a second that refuses it on a local fee cap. A node that already knows it did
    // not turn it away, so the spend must stand even though the final answer is a refusal.
    const { call, ledger } = await setup({ send: { endpoints: ["known", "feecap"] } });
    const { isError, data, text } = await call(transfer());
    expect(isError).toBe(true);
    expect(data?.error).toMatchObject({ code: "DELIVERY_UNKNOWN", retriable: false });
    expect(text).toContain("its spend stays counted against the cap");
    expect(await ledger.used(NATIVE_KEY)).toBeGreaterThan(ETH / 10n);
  });

  test("a refusal after a failover where every endpoint refused cleanly still releases the spend", async () => {
    // The first endpoint refuses on a local fee cap, so viem fails over to the second, which refuses
    // on the same cap. Every endpoint that answered turned the transaction away cleanly, so none of
    // them took it and its spend is released even though a failover happened.
    const { call, ledger, raw } = await setup({ send: { endpoints: ["feecap", "feecap"] } });
    const { data, text } = await call(transfer());
    expect(data).toMatchObject({ status: "refused", reason: expect.stringContaining("the network refused it"), next: "The spend was released" });
    expect(text).toStartWith("Nothing was sent: the network refused it");
    expect(await ledger.used(NATIVE_KEY)).toBe(0n);
    expect(raw.length).toBeGreaterThanOrEqual(2); // both endpoints saw the transaction: a failover really happened
  });
});

describe("submit and the account's nonce", () => {
  test("two sends at once take different nonces", async () => {
    // A slow signer holds the first send between reading the nonce and sending, so a second one that did not wait would read the same nonce.
    const slow = keySigner(async (transaction) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return account.signTransaction(transaction);
    });
    const { call, raw } = await setup({ signer: slow, policy: policyWith({ confirm: "never" }) });
    const results = await Promise.all([call(transfer("0.1")), call(transfer("0.2"))]);
    expect(results.map(({ data }) => data?.status)).toEqual(["sent", "sent"]);
    expect(raw.map((serialized) => parseTransaction(serialized).nonce).sort()).toEqual([7, 8]);
  });

  test("a send that fails does not block the next one waiting for the same account", async () => {
    // The first send's signing fails after a delay, while the second send is already queued behind it.
    let failures = 0;
    const flaky = keySigner(async (transaction) => {
      if (transaction.value === parseEther("0.1") && failures === 0) {
        failures += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        throw new Error("the device is locked");
      }
      return account.signTransaction(transaction);
    });
    const { call, raw } = await setup({ signer: flaky, policy: policyWith({ confirm: "never" }) });
    const [failed, sent] = await Promise.all([call(transfer("0.1")), call(transfer("0.2"))]);
    expect(failed.isError).toBe(true);
    expect(sent.data?.status).toBe("sent");
    expect(raw).toHaveLength(1);
    expect(parseTransaction(raw[0]!).nonce).toBe(7);
    const { data } = await call(transfer("0.1"));
    expect(data?.status).toBe("sent");
  });
});

describe("telling a refusal from a send whose outcome is unknown", () => {
  const rpc = (code: number, message: string) => new RpcRequestError({ body: {}, error: { code, message }, url: "http://127.0.0.1" });

  test("a refusal code with wording that says the transaction was turned away is a refusal", () => {
    for (const message of ["insufficient funds for gas * price + value", "intrinsic gas too low", "max fee per gas less than block base fee", "exceeds block gas limit", "invalid sender"]) {
      expect(rejectedByNode(rpc(-32000, message))).toBe(true);
    }
  });

  test("a generic code alone, an unrecognised message, or other codes are not", () => {
    expect(rejectedByNode(rpc(-32000, "upstream request timeout"))).toBe(false);
    expect(rejectedByNode(rpc(-32000, "internal error"))).toBe(false);
    expect(rejectedByNode(rpc(-32603, "insufficient funds"))).toBe(false);
    expect(rejectedByNode(new Error("insufficient funds"))).toBe(false);
  });

  test("a node that already knows the transaction, or an earlier endpoint that took it, is not a refusal", () => {
    for (const message of ["already known", "already in mempool", "nonce too low: next nonce 8, tx nonce 7", "replacement transaction underpriced", "insufficient funds; known transaction"]) {
      expect(rejectedByNode(rpc(-32000, message))).toBe(false);
    }
  });

  test("an endpoint that did not answer is not a refusal, even with a refusal further down its cause chain", () => {
    const failed = new HttpRequestError({ url: "http://127.0.0.1", status: 503, details: "upstream unavailable" });
    expect(rejectedByNode(failed)).toBe(false);
    const wrapped = Object.assign(new Error("all endpoints failed", { cause: rpc(-32000, "insufficient funds") }), { name: "FallbackError" });
    expect(rejectedByNode(wrapped)).toBe(true);
    const lastDidNotAnswer = Object.assign(new Error("all endpoints failed", { cause: failed }), { name: "FallbackError" });
    expect(rejectedByNode(lastDidNotAnswer)).toBe(false);
  });
});

describe("the preflight seam", () => {
  const seen = (into: PreflightTransaction[]) => async (transaction: PreflightTransaction): Promise<PreflightResult> => { into.push(transaction); return { decision: "allow" }; };

  test("is called with the chain, the destination, the data and the value, in both rounds", async () => {
    const calls: PreflightTransaction[] = [];
    setPreflight(seen(calls));
    const { call } = await setup();
    expect((await call(transfer())).data?.status).toBe("sent");
    expect(calls).toEqual([
      { chain_id: 8453, to: TO, data: "0x", value: "100000000000000000" },
      { chain_id: 8453, to: TO, data: "0x", value: "100000000000000000" },
    ]);
  });

  test("an ERC-20 transfer shows the token contract and the encoded call, with no value", async () => {
    const calls: PreflightTransaction[] = [];
    setPreflight(seen(calls));
    const { call } = await setup({ policy: policyWith({ confirm: "never" }) });
    await call({ chain: "base", kind: "transfer", token: KNOWN, to: TO, amount: "25" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ chain_id: 8453, to: KNOWN, value: "0" });
    expect(decodeFunctionData({ abi: erc20Abi, data: calls[0]!.data })).toMatchObject({ functionName: "transfer", args: [TO, 25_000_000n] });
  });

  test("runs after the policy and before any spend is reserved", async () => {
    const calls: PreflightTransaction[] = [];
    let spentWhenCalled: bigint | undefined;
    const { call, ledger } = await setup({ policy: policyWith({ confirm: "never" }) });
    setPreflight(async (transaction) => { calls.push(transaction); spentWhenCalled = await ledger.used(NATIVE_KEY); return { decision: "allow" }; });
    expect((await call(transfer())).data?.status).toBe("sent");
    expect(spentWhenCalled).toBe(0n);
    expect(await ledger.used(NATIVE_KEY)).toBeGreaterThan(0n);

    // A transaction the policy refuses never reaches it.
    calls.length = 0;
    expect((await call(transfer("1.5"))).data?.status).toBe("refused");
    expect(calls).toHaveLength(0);
  });

  test("one that fails stops the send: nothing is signed and nothing is reserved", async () => {
    setPreflight(async () => { throw new Error("the hook crashed"); });
    const { call, raw, ledger, forms } = await setup({ policy: policyWith({ confirm: "never" }) });
    const { isError } = await call(transfer());
    expect(isError).toBe(true);
    expect(raw).toHaveLength(0);
    expect(forms).toHaveLength(0);
    expect(await ledger.used(NATIVE_KEY)).toBe(0n);
  });

  test("does nothing by default", async () => {
    const { call } = await setup();
    expect((await call(transfer())).data?.status).toBe("sent");
  });
});

describe("what the preflight answers", () => {
  const WARNING = "The preflight command warns: the destination changed recently";
  const answers = (...results: PreflightResult[]) => {
    let round = 0;
    setPreflight(async () => results[Math.min(round++, results.length - 1)]!);
  };
  const nothingSent = async ({ raw, ledger }: { raw: Hex[]; ledger: Ledger }) => {
    expect(raw).toHaveLength(0);
    expect(await ledger.used(NATIVE_KEY)).toBe(0n);
  };

  test("block refuses with the reason: no form, nothing signed, nothing reserved", async () => {
    answers({ decision: "block", reason: "The preflight command blocked this transaction: the destination is on a deny list" });
    const made = await setup();
    const { text, data } = await made.call(transfer());
    expect(data).toMatchObject({ status: "refused", reason: "The preflight command blocked this transaction: the destination is on a deny list" });
    expect(text).toStartWith("Nothing was signed or sent: The preflight command blocked this transaction");
    expect(made.forms).toHaveLength(0);
    await nothingSent(made);
  });

  test("block refuses under every policy, off included", async () => {
    for (const policy of [policyWith({ confirm: "never" }), { ...presetPolicy("off") }, { ...policyWith(), mode: "strict" as const, allow: [TO as Lowercase<typeof TO>] }]) {
      answers({ decision: "block", reason: "blocked" });
      const made = await setup({ policy });
      expect((await made.call(transfer())).data?.status).toBe("refused");
      await nothingSent(made);
    }
  });

  test("warn under standard is shown in the confirmation form, and the send goes on when the person approves", async () => {
    answers({ decision: "warn", reason: WARNING });
    const { call, forms, raw } = await setup();
    expect((await call(transfer())).data?.status).toBe("sent");
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain(WARNING);
    expect(raw).toHaveLength(1);
  });

  test("warn refuses when the policy sets hook-warning to stop, and always under strict", async () => {
    const standard = policyWith();
    const strict = { ...policyWith(), mode: "strict" as const, allow: [TO as Lowercase<typeof TO>] };
    for (const policy of [{ ...standard, flags: { ...standard.flags, "hook-warning": "stop" as const } }, strict, { ...strict, flags: { ...strict.flags, "hook-warning": "warn" as const } }]) {
      answers({ decision: "warn", reason: WARNING });
      const made = await setup({ policy });
      const { data } = await made.call(transfer());
      expect(data).toMatchObject({ status: "refused", reason: WARNING });
      expect(made.forms).toHaveLength(0);
      await nothingSent(made);
    }
  });

  test("a warning that first appears after the person approved does not ride on that approval", async () => {
    answers({ decision: "allow" }, { decision: "warn", reason: WARNING });
    const made = await setup();
    const { data } = await made.call(transfer());
    expect(data?.status).toBe("refused");
    expect(data?.reason).toContain("what the person approved no longer matches this transaction");
    expect(made.forms).toHaveLength(1);
    expect(made.forms[0]).not.toContain(WARNING);
    await nothingSent(made);
  });

  test("a warning that changes after the person approved does not ride on that approval either", async () => {
    answers({ decision: "warn", reason: WARNING }, { decision: "warn", reason: "The preflight command warns: something else" });
    const made = await setup();
    expect((await made.call(transfer())).data?.status).toBe("refused");
    await nothingSent(made);
  });

  test("a block after the person approved still refuses", async () => {
    answers({ decision: "allow" }, { decision: "block", reason: "blocked" });
    const made = await setup();
    expect((await made.call(transfer())).data).toMatchObject({ status: "refused", reason: "blocked" });
    expect(made.forms).toHaveLength(1);
    await nothingSent(made);
  });

  test("allow never overrides a refusal: a send the policy refuses is refused, and the preflight is not asked", async () => {
    let asked = 0;
    setPreflight(async () => { asked += 1; return { decision: "allow" }; });
    const overCap = await setup();
    expect((await overCap.call(transfer("1.5"))).data?.status).toBe("refused");
    const notListed = await setup({ policy: policyWith({ allow: [OTHER as Lowercase<typeof OTHER>] }) });
    expect((await notListed.call(transfer())).data?.status).toBe("refused");
    const call = await setup();
    expect((await call.call({ chain: "base", kind: "call", to: TOKEN, abi: ["function poke()"], functionName: "poke" })).data?.status).not.toBe("sent");
    expect(asked).toBe(0);
    for (const made of [overCap, notListed, call]) await nothingSent(made);
  });

  test("allow leaves the form, the transaction and the ledger exactly as with no preflight", async () => {
    const plain = await setup();
    const before = await plain.call(transfer());
    answers({ decision: "allow" });
    const checked = await setup();
    const after = await checked.call(transfer());
    const code = /code: \d{6}/;
    expect(checked.forms.map((form) => form.replace(code, ""))).toEqual(plain.forms.map((form) => form.replace(code, "")));
    expect(after.data).toEqual(before.data);
    expect(checked.raw).toEqual(plain.raw);
    expect(await checked.ledger.used(NATIVE_KEY)).toBe(await plain.ledger.used(NATIVE_KEY));
  });
});

describe("a preflight command in the policy", () => {
  const SCRIPT = resolve(import.meta.dir, "support", "preflight-command.mjs");
  const withCommand = (mode: string, onError: "warn" | "block" = "block", changes: Partial<Policy> = {}) => {
    const record = join(dir, "record.json");
    return { record, policy: policyWith({ confirm: "never", preflight: { command: [process.execPath, SCRIPT, mode, record], onError }, ...changes }) };
  };

  test("allow: the command sees the transaction and the send goes through", async () => {
    const { record, policy } = withCommand("allow");
    const { call, raw } = await setup({ policy });
    expect((await call(transfer())).data?.status).toBe("sent");
    expect(raw).toHaveLength(1);
    expect(JSON.parse(JSON.parse(readFileSync(record, "utf8")).input)).toEqual({ chain_id: 8453, to: TO, value: "100000000000000000", data: "0x" });
  });

  test("block: the send is refused with the command's reason", async () => {
    const { policy } = withCommand("block");
    const { call, raw, ledger } = await setup({ policy });
    expect((await call(transfer())).data).toMatchObject({ status: "refused", reason: "The preflight command blocked this transaction: the destination is on a deny list" });
    expect(raw).toHaveLength(0);
    expect(await ledger.used(NATIVE_KEY)).toBe(0n);
  });

  test("a command that fails follows onError: block refuses, warn follows the hook-warning flag", async () => {
    const blocked = await setup({ policy: withCommand("exit", "block").policy });
    expect((await blocked.call(transfer())).data).toMatchObject({ status: "refused", reason: "The preflight command exited with an error, so the transaction could not be checked" });
    expect(blocked.raw).toHaveLength(0);

    const warned = await setup({ policy: withCommand("exit", "warn").policy });
    expect((await warned.call(transfer())).data?.status).toBe("sent");

    const standard = policyWith();
    const stopped = await setup({ policy: withCommand("exit", "warn", { flags: { ...standard.flags, "hook-warning": "stop" } }).policy });
    expect((await stopped.call(transfer())).data?.status).toBe("refused");
    expect(stopped.raw).toHaveLength(0);
  });

  test("the command is not started for a send the policy refuses", async () => {
    const { record, policy } = withCommand("allow");
    const { call } = await setup({ policy });
    expect((await call(transfer("1.5"))).data?.status).toBe("refused");
    expect(existsSync(record)).toBe(false);
  });
});

describe("where submit exists", () => {
  const signing = (): SignerConfig => ({ mode: "signing", signer: keySigner(), policy: policyWith(), ledgerPath: join(dir, "ledger.json"), notices: [] });

  const connect = async (server: McpServer) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    return client;
  };

  test("only a server with a signer lists it; everything else keeps the eight read and prepare tools", async () => {
    const without = (await (await connect(createServer())).listTools()).tools.map((tool) => tool.name);
    expect(without).toHaveLength(8);
    expect(without).not.toContain("submit");
    const prepareOnly = (await (await connect(createServer({ signing: { mode: "prepare-only", notices: [] } }))).listTools()).tools.map((tool) => tool.name);
    expect(prepareOnly).not.toContain("submit");
    const withSigner = (await (await connect(createServer({ signing: signing() }))).listTools()).tools.map((tool) => tool.name);
    expect(withSigner).toHaveLength(9);
    expect(withSigner).toContain("submit");
  });

  test("the instructions tell a model about submit only when it exists", async () => {
    expect((await connect(createServer())).getInstructions()).not.toContain("submit");
    expect((await connect(createServer({ signing: signing() }))).getInstructions()).toContain("submit");
  });

  test("submit says it is a destructive, not read-only, tool, and that keys are never arguments", async () => {
    const tool = (await (await connect(createServer({ signing: signing() }))).listTools()).tools.find((candidate) => candidate.name === "submit")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    expect(tool.description).toContain("keys are never arguments");
    const names = Object.keys((tool.inputSchema as { properties: object }).properties);
    for (const name of ["key", "privateKey", "mnemonic", "password", "from"]) expect(names).not.toContain(name);
  });

  test("chains names the signing account and policy once a stdio server has set them, and not otherwise", async () => {
    fakeChain({ fees: { ...FEES } });
    const client = await connect(createServer());
    const before = (await client.callTool({ name: "chains", arguments: { chain: "base" } })) as { structuredContent?: { data?: Record<string, unknown> }; content: { text: string }[] };
    expect(before.content[0]!.text).not.toContain("submit");
    expect(JSON.stringify(before.structuredContent)).not.toContain("signing");

    setSigningInfo({ signer: "env", address: ANVIL_ADDRESS, policy: "standard" });
    const after = (await client.callTool({ name: "chains", arguments: { chain: "base" } })) as { structuredContent?: Record<string, any>; content: { text: string }[] };
    expect(after.content[0]!.text).toContain(`This server can sign as ${ANVIL_ADDRESS} (env, policy standard) with the submit tool.`);
    expect(JSON.stringify(after.structuredContent)).toContain(`"signing":{"signer":"env","address":"${ANVIL_ADDRESS}","policy":"standard"}`);
  });
});
