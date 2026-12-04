/**
 * explain_tx against a fake RPC and a fake explorer: pending and missing transactions, functions
 * named from a proxy's verified ABI, token events of each standard, revert reasons from a replay,
 * and node failures that must not read as a reason.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  encodeAbiParameters, encodeErrorResult, encodeEventTopics, encodeFunctionData, erc20Abi, getAddress, maxUint256, parseAbi,
  toHex, type Abi, type Hex, type TransactionReceipt,
} from "viem";
import { setExplorerFetch } from "../src/core/explorers.js";
import { setTransportProvider } from "../src/core/services/clients.js";
import { explainTxTool, feeOf, MAX_EVENTS } from "../src/core/tools/explain-tx.js";
import { fakeChain, Revert, type FakeChain } from "./support/fake-chain.js";

const HASH = `0x${"12".repeat(32)}`;
const FROM = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";
const IMPL = "0x3333333333333333333333333333333333333333";
const TOKEN = "0x4444444444444444444444444444444444444444";
const NFT = "0x5555555555555555555555555555555555555555";
const OTHER = "0x6666666666666666666666666666666666666666";

const vaultAbi = parseAbi([
  "function deposit(uint256 assets, address receiver) returns (uint256)",
  "error Paused()",
  "error TooLittle(uint256 wanted, uint256 got)",
  "function batch(uint256[] amounts)",
]);

afterEach(() => {
  setTransportProvider();
  setExplorerFetch();
});

/** Sourcify answers for the verified contracts; anything else is not verified. */
function fakeExplorer(verified: Record<string, { abi: Abi; implementations?: string[] }>, options: { down?: boolean } = {}) {
  setExplorerFetch(async (url) => {
    if (options.down) return new Response("busy", { status: 503 });
    const address = url.split("/contract/8453/")[1]?.split("?")[0]?.toLowerCase();
    const entry = address ? verified[address] : undefined;
    if (!entry) return new Response("{}", { status: 404 });
    return Response.json({
      match: "exact_match", abi: entry.abi, compilation: { name: "Vault" }, sources: {},
      proxyResolution: entry.implementations ? { isProxy: true, proxyType: "EIP1967Proxy", implementations: entry.implementations } : { isProxy: false },
    });
  });
}

interface TxShape {
  from?: string;
  to?: string | null;
  input?: Hex;
  value?: bigint;
  gas?: bigint;
  blockNumber?: bigint | null;
  status?: "success" | "reverted";
  gasUsed?: bigint;
  logs?: Array<{ address: string; topics: Hex[]; data: Hex }>;
  contractAddress?: string;
}

/** One transaction and its receipt as a node returns them. */
function transaction(shape: TxShape): NonNullable<FakeChain["transactions"]> {
  const blockNumber = shape.blockNumber === undefined ? 100n : shape.blockNumber;
  const to = shape.to === undefined ? TO : shape.to;
  const gas = shape.gas ?? 100_000n;
  const tx = {
    hash: HASH, from: shape.from ?? FROM, to, input: shape.input ?? "0x", value: toHex(shape.value ?? 0n), gas: toHex(gas), nonce: "0x7",
    blockNumber: blockNumber === null ? null : toHex(blockNumber), blockHash: blockNumber === null ? null : `0x${"ab".repeat(32)}`,
    transactionIndex: blockNumber === null ? null : "0x0", type: "0x2", maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x1",
    chainId: "0x2105", v: "0x0", r: `0x${"01".repeat(32)}`, s: `0x${"02".repeat(32)}`, accessList: [],
  };
  const receipt = blockNumber === null ? undefined : {
    transactionHash: HASH, blockNumber: toHex(blockNumber), blockHash: `0x${"ab".repeat(32)}`, transactionIndex: "0x0", from: shape.from ?? FROM, to,
    gasUsed: toHex(shape.gasUsed ?? 50_000n), cumulativeGasUsed: "0x1", effectiveGasPrice: toHex(10n ** 9n), status: shape.status === "reverted" ? "0x0" : "0x1",
    contractAddress: shape.contractAddress ?? null, logsBloom: `0x${"00".repeat(256)}`, type: "0x2",
    logs: (shape.logs ?? []).map((log, index) => ({
      ...log, logIndex: toHex(index), blockNumber: toHex(blockNumber), blockHash: `0x${"ab".repeat(32)}`, transactionHash: HASH, transactionIndex: "0x0", removed: false,
    })),
  };
  return { [HASH]: { tx, ...(receipt ? { receipt } : {}) } };
}

const events = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
  "event ApprovalForAll(address indexed owner, address indexed operator, bool approved)",
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
  "event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
]);
const nftTransfer = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"]);
const nftApproval = parseAbi(["event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId)"]);

const erc20Log = (eventName: "Transfer" | "Approval", a: string, b: string, value: bigint, address = TOKEN) => ({
  address,
  topics: encodeEventTopics({ abi: events, eventName, args: eventName === "Transfer" ? { from: a, to: b } : { owner: a, spender: b } } as never) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }], [value]),
});

const token = () => ({ abi: erc20Abi, handle: (name: string) => ({ symbol: "USDC", decimals: 6 })[name] });

describe("explain_tx", () => {
  test("a hash is checked before any call", async () => {
    const seen = fakeChain({});
    await expect(explainTxTool.run({ chain: "base", hash: "0x1234" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(seen).toEqual([]);
  });

  test("a transaction the node does not know is NOT_FOUND and retriable", async () => {
    fakeChain({});
    await expect(explainTxTool.run({ chain: "base", hash: HASH })).rejects.toMatchObject({ code: "NOT_FOUND", retriable: true });
  });

  test("a pending transaction says so, so the agent can ask again", async () => {
    fakeChain({ transactions: transaction({ blockNumber: null, value: 10n ** 18n }) });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.data).toMatchObject({ status: "pending", from: FROM, to: TO, nonce: 7, value: { formatted: "1" } });
    expect(result.summary).toContain("is pending");
    expect(result.summary).toContain("Call explain_tx again shortly.");
  });

  test("a native transfer, with its fee", async () => {
    fakeChain({ transactions: transaction({ value: 5n * 10n ** 17n, gasUsed: 21_000n }) });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.data).toMatchObject({ status: "success", value: { formatted: "0.5" }, fee: { raw: "21000000000000" }, gasUsed: "21000", events: [] });
    expect(result.summary).toStartWith(`Transaction ${HASH} succeeded at block 100 on Base: ${FROM} sent 0.5 ETH to ${TO}. Fee 0.000021 ETH (21,000 gas).`);
  });

  test("a function named from the implementation's verified ABI, with token events of each standard", async () => {
    fakeExplorer({ [TO]: { abi: [], implementations: [IMPL] }, [IMPL]: { abi: vaultAbi } });
    const input = encodeFunctionData({ abi: vaultAbi, functionName: "deposit", args: [25_000_000n, FROM] });
    const logs = [
      erc20Log("Transfer", FROM, TO, 25_000_000n),
      erc20Log("Approval", FROM, OTHER, maxUint256),
      { address: NFT, topics: encodeEventTopics({ abi: nftTransfer, eventName: "Transfer", args: { from: TO, to: FROM, tokenId: 9n } }) as Hex[], data: "0x" as Hex },
      { address: NFT, topics: encodeEventTopics({ abi: events, eventName: "ApprovalForAll", args: { owner: FROM, operator: OTHER } }) as Hex[], data: encodeAbiParameters([{ type: "bool" }], [true]) },
      {
        address: NFT, topics: encodeEventTopics({ abi: events, eventName: "TransferBatch", args: { operator: FROM, from: FROM, to: TO } }) as Hex[],
        data: encodeAbiParameters([{ type: "uint256[]" }, { type: "uint256[]" }], [[1n, 2n], [3n, 4n]]),
      },
      { address: OTHER, topics: [`0x${"ee".repeat(32)}`] as Hex[], data: "0x" as Hex },
    ];
    fakeChain({ transactions: transaction({ input, logs }), calls: { [TOKEN]: token() } });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.data).toMatchObject({
      call: { function: "deposit(uint256,address)", selector: input.slice(0, 10), args: { assets: "25000000", receiver: FROM } },
      events: [
        { kind: "transfer", standard: "ERC-20", token: TOKEN, from: FROM, to: TO, amount: { raw: "25000000", decimals: 6, formatted: "25" } },
        { kind: "approval", standard: "ERC-20", owner: FROM, spender: OTHER, unlimited: true },
        { kind: "transfer", standard: "ERC-721", token: NFT, tokenId: "9" },
        { kind: "approval for all", operator: OTHER, approved: true },
        { kind: "transfer", standard: "ERC-1155", tokenId: "1", value: "3" },
        { kind: "transfer", standard: "ERC-1155", tokenId: "2", value: "4" },
      ],
    });
    expect(result.meta.sources).toEqual(["sourcify"]);
    expect(result.summary).toContain(`${FROM} called deposit(uint256,address) on ${TO}.`);
    expect(result.summary).toContain(`- 25 "USDC" (${TOKEN}) from ${FROM} to ${TO}`);
    expect(result.summary).toContain(`- ${FROM} approved ${OTHER} to spend an unlimited amount of "USDC" (${TOKEN})`);
    expect(result.summary).toContain(`- unnamed token (${NFT}) #9 from ${TO} to ${FROM}`);
  });

  test("verified arguments named __proto__ or constructor are never hidden", async () => {
    const abi = [
      { type: "function", name: "exec", stateMutability: "nonpayable", inputs: [{ type: "tuple", name: "call", components: [{ type: "address", name: "__proto__" }, { type: "uint256", name: "amount" }] }], outputs: [] },
      { type: "function", name: "send", stateMutability: "nonpayable", inputs: [{ type: "address", name: "__proto__" }, { type: "uint256", name: "constructor" }], outputs: [] },
    ] as const satisfies Abi;
    fakeExplorer({ [TO]: { abi } });
    const tuple = encodeFunctionData({ abi, functionName: "exec", args: [[OTHER, 7n]] as never });
    fakeChain({ transactions: transaction({ input: tuple }) });
    const exec = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(exec.data).toMatchObject({ call: { function: "exec((address,uint256))", args: { call: [OTHER, "7"] } } });
    const flat = encodeFunctionData({ abi, functionName: "send", args: [OTHER, 7n] });
    fakeChain({ transactions: transaction({ input: flat }) });
    const send = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(send.data).toMatchObject({ call: { function: "send(address,uint256)", args: [OTHER, "7"] } });
  });

  test("an unverified function shows its selector, and says when an explorer was down", async () => {
    fakeExplorer({}, { down: true });
    fakeChain({ transactions: transaction({ input: "0xdeadbeef" }) });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.data).toMatchObject({ call: { function: "0xdeadbeef", selector: "0xdeadbeef", explorerUnavailable: true } });
    expect(result.summary).toContain("called 0xdeadbeef on");
    expect(result.summary).toContain("an explorer did not answer");
  });

  test("more token events than shown are counted and marked truncated", async () => {
    const logs = Array.from({ length: MAX_EVENTS + 3 }, () => erc20Log("Transfer", FROM, TO, 1n));
    fakeChain({ transactions: transaction({ input: "0xdeadbeef", logs }), calls: { [TOKEN]: token() } });
    fakeExplorer({});
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect((result.data as { events: unknown[] }).events).toHaveLength(MAX_EVENTS);
    expect(result.truncated).toBe(true);
    expect(result.summary).toContain("- and 3 more");
  });

  test("an ERC-721 approval is told apart by its topics, and a malformed log is skipped", async () => {
    fakeExplorer({});
    const logs = [
      { address: NFT, topics: encodeEventTopics({ abi: nftApproval, eventName: "Approval", args: { owner: FROM, approved: OTHER, tokenId: 3n } }) as Hex[], data: "0x" as Hex },
      { ...erc20Log("Approval", FROM, OTHER, 1n), data: "0x01" as Hex },
    ];
    fakeChain({ transactions: transaction({ input: "0xdeadbeef", logs }) });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect((result.data as { events: unknown[] }).events).toEqual([{ kind: "approval", standard: "ERC-721", token: NFT, owner: FROM, approved: OTHER, tokenId: "3" }]);
  });

  test("an amount without decimals shows base units, and past 20 tokens the summary says decimals were not read", async () => {
    fakeExplorer({});
    const tokens = Array.from({ length: 21 }, (_, index) => `0x${(index + 1).toString(16).padStart(40, "7")}`);
    const calls = Object.fromEntries(tokens.slice(1).map((address) => [address, token()]));
    fakeChain({ transactions: transaction({ input: "0xdeadbeef", logs: tokens.map((address) => erc20Log("Transfer", FROM, TO, 5n, address)) }), calls });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.summary).toContain(`- 5 base units of unnamed token (${getAddress(tokens[0])}) from`);
    expect(result.summary).toContain(`- 0.000005 "USDC" (${getAddress(tokens[1])}) from`);
    expect(result.summary).toContain("Decimals were read for the first 20 ERC-20 tokens only");
  });

  test("long calldata arguments are cut and the result is marked truncated", async () => {
    fakeExplorer({ [TO]: { abi: vaultAbi } });
    const input = encodeFunctionData({ abi: vaultAbi, functionName: "batch", args: [Array.from({ length: 150 }, (_, index) => BigInt(index))] });
    fakeChain({ transactions: transaction({ input }) });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect((result.data as { call: { args: { amounts: unknown[] } } }).call.args.amounts).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  test("addresses come back checksummed", async () => {
    const sender = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
    fakeChain({ transactions: transaction({ from: sender, to: sender }) });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.data).toMatchObject({ from: getAddress(sender), to: getAddress(sender) });
  });

  test("the fee adds the OP-stack L1 fee and the blob fee", () => {
    const receipt = { gasUsed: 100n, effectiveGasPrice: 3n, l1Fee: 7n, blobGasUsed: 2n, blobGasPrice: 5n } as unknown as TransactionReceipt;
    expect(feeOf(receipt)).toBe(317n);
    expect(feeOf({ gasUsed: 100n, effectiveGasPrice: 3n, l1Fee: null } as unknown as TransactionReceipt)).toBe(300n);
  });

  test("a contract creation names the new contract", async () => {
    fakeChain({ transactions: transaction({ to: null, input: "0x6080", contractAddress: OTHER }) });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.data).toMatchObject({ to: null, contractCreated: OTHER });
    expect(result.summary).toContain(`${FROM} deployed ${OTHER}.`);
  });
});

describe("explain_tx on a revert", () => {
  const input = encodeFunctionData({ abi: vaultAbi, functionName: "deposit", args: [1n, FROM] });
  const vault = (handle: () => unknown) => ({ [TO]: { abi: vaultAbi, handle } });

  test("a reason string from the replay", async () => {
    fakeExplorer({});
    const reason = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: [`not allowed${String.fromCodePoint(0x202e)}`] });
    fakeChain({ transactions: transaction({ input, status: "reverted" }), calls: vault(() => { throw new Revert(reason); }) });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.data).toMatchObject({ status: "reverted", revertReason: 'It reverted with "not allowed"' });
    expect(result.summary).toContain(`Transaction ${HASH} reverted at block 100 on Base`);
  });

  test("a custom error's tuple component named __proto__ is not hidden", async () => {
    const bad = { type: "error", name: "Bad", inputs: [{ type: "tuple", name: "info", components: [{ type: "uint256", name: "__proto__" }, { type: "uint256", name: "b" }] }] } as const;
    fakeExplorer({ [TO]: { abi: [...vaultAbi, bad] } });
    const data = encodeErrorResult({ abi: [bad], errorName: "Bad", args: [[5n, 6n]] as never });
    fakeChain({ transactions: transaction({ input, status: "reverted" }), calls: vault(() => { throw new Revert(data); }) });
    expect((await explainTxTool.run({ chain: "base", hash: HASH })).data).toMatchObject({ revertReason: 'It reverted with Bad([\\"5\\",\\"6\\"])' });
  });

  test("a custom error decoded with the verified ABI, a panic, and a revert without data", async () => {
    fakeExplorer({ [TO]: { abi: vaultAbi } });
    const data = encodeErrorResult({ abi: vaultAbi, errorName: "TooLittle", args: [5n, 1n] });
    fakeChain({ transactions: transaction({ input, status: "reverted" }), calls: vault(() => { throw new Revert(data); }) });
    expect((await explainTxTool.run({ chain: "base", hash: HASH })).data).toMatchObject({ revertReason: "It reverted with TooLittle(5, 1)" });

    const panic = encodeErrorResult({ abi: parseAbi(["error Panic(uint256)"]), errorName: "Panic", args: [17n] });
    fakeChain({ transactions: transaction({ input, status: "reverted" }), calls: vault(() => { throw new Revert(panic); }) });
    expect((await explainTxTool.run({ chain: "base", hash: HASH })).data).toMatchObject({ revertReason: "It reverted with Panic(17)" });

    fakeChain({ transactions: transaction({ input, status: "reverted" }), calls: vault(() => { throw new Error("no data"); }) });
    expect((await explainTxTool.run({ chain: "base", hash: HASH })).data).toMatchObject({ revertReason: "It reverted without a reason" });
  });

  test("a revert that used all its gas is put down to gas, without a replay", async () => {
    fakeExplorer({});
    const seen = fakeChain({ transactions: transaction({ input, status: "reverted", gas: 60_000n, gasUsed: 60_000n }), calls: vault(() => 1n) });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.data).toMatchObject({ revertReason: "It used all of its gas limit, so it most likely ran out of gas" });
    expect(result.summary).toContain("(60,000 gas, all of its gas limit)");
    expect(seen).not.toContain(TO);
  });

  test("a replay the node refuses keeps the rest of the answer, with no reason guessed", async () => {
    fakeExplorer({});
    // Every eth_call fails with -32603 and no revert data; the replay is the only call this transaction needs.
    fakeChain({ transactions: transaction({ input, status: "reverted" }), down: "internal" });
    const result = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(result.data).toMatchObject({ status: "reverted", fee: { raw: "50000000000000" }, revertReason: expect.stringContaining("The replay at the previous block that would give the reason failed") });
  });

  test("an unknown custom error shows its selector, and a replay that succeeds says so", async () => {
    fakeExplorer({});
    const data = encodeErrorResult({ abi: vaultAbi, errorName: "Paused" });
    fakeChain({ transactions: transaction({ input, status: "reverted" }), calls: vault(() => { throw new Revert(data); }) });
    expect((await explainTxTool.run({ chain: "base", hash: HASH })).data).toMatchObject({ revertReason: `It reverted with an unknown error ${data}` });

    fakeChain({ transactions: transaction({ input, status: "reverted" }), calls: vault(() => 1n) });
    const replayed = await explainTxTool.run({ chain: "base", hash: HASH });
    expect(replayed.data).toMatchObject({ revertReason: expect.stringContaining("the call succeeds") });
  });

  test("a node failure during the replay is an error, not a reason", async () => {
    fakeExplorer({});
    fakeChain({ transactions: transaction({ input, status: "reverted" }), calls: vault(() => 1n), down: true });
    await expect(explainTxTool.run({ chain: "base", hash: HASH })).rejects.toMatchObject({ code: "RPC_UNAVAILABLE", retriable: true });
  });
});
