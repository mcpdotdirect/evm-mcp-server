/**
 * prepare against a fake RPC: each kind of transaction, its handoffs, the gas check that says
 * whether it would revert, and input refused before any call.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { decodeFunctionData, encodeAbiParameters, encodeErrorResult, encodeFunctionData, encodePacked, erc20Abi, hexToBigInt, parseAbiItem, type AbiFunction, type AbiParameter, maxUint256, parseAbi, type Abi, type Hex } from "viem";
import { toEvmError } from "../src/core/errors.js";
import { setExplorerFetch } from "../src/core/explorers.js";
import { setTransportProvider } from "../src/core/services/clients.js";
import { prepareTool } from "../src/core/tools/prepare.js";
import { fields } from "../src/core/tools/read.js";
import { fakeChain, Revert } from "./support/fake-chain.js";
import { fakeExplorer } from "./support/fake-explorer.js";

const FROM = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const SPENDER = "0x4444444444444444444444444444444444444444";
const VAULT = "0x5555555555555555555555555555555555555555";
const ZERO = "0x0000000000000000000000000000000000000000";
// On Uniswap's token list (USDC on Base) and the curated spender list (Permit2), so they are named, not flagged.
const KNOWN = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

// No contract is verified unless a test says so, and no test reaches a real explorer.
beforeEach(() => fakeExplorer({}));
afterEach(() => {
  setTransportProvider();
  setExplorerFetch();
});

const usdc = (transfer: () => unknown = () => true) => ({
  abi: erc20Abi,
  handle: (name: string) => (name === "transfer" ? transfer() : ({ symbol: "USDC", decimals: 6, approve: true })[name]),
});

type Data = Record<string, unknown> & {
  transaction: { chainId: number; from: string; to: string; data: Hex; value: string };
  handoff: { eip681?: string; cast: string; safeTransactionBuilder: { chainId: string; createdAt: number; transactions: Array<Record<string, unknown>> } };
};

describe("prepare", () => {
  test("a chain from before EIP-1559 is priced by gasPrice", async () => {
    fakeChain({ balances: { [FROM]: 10n ** 18n }, legacy: true });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "0.25" });
    expect(result.data).toMatchObject({ check: { status: "ok" } });
    expect(result.summary).toContain("The network fee is about");
  });

  test("a native transfer, with every handoff", async () => {
    fakeChain({ balances: { [FROM]: 10n ** 18n } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "0.25" });
    const data = result.data as Data;
    expect(data.transaction).toEqual({ chainId: 8453, from: FROM, to: TO, data: "0x", value: "250000000000000000" });
    expect(data).toMatchObject({ kind: "transfer", simulated: false, check: { status: "ok", gasEstimate: "21000" }, amount: { formatted: "0.25" } });
    expect(data.handoff.eip681).toBe(`ethereum:${TO}@8453?value=250000000000000000`);
    expect(data.handoff.cast).toBe(`cast send --chain 8453 --rpc-url <Base RPC URL> --from ${FROM} ${TO} --value 250000000000000000`);
    expect(data.handoff.safeTransactionBuilder).toMatchObject({ chainId: "8453", createdAt: 0x6553f100 * 1000, transactions: [{ to: TO, value: "250000000000000000", data: "0x" }] });
    expect(result.summary).toStartWith("Send 0.25 ETH to 0x222222...2222, on Base.");
    expect(result.summary).toContain("Checked for obvious errors at block 100 on Base: it would not fail right now, but it was not simulated, so this is not a guarantee of what it does.");
    expect(result.summary).toContain("The network fee is about");
    expect(result.summary).toContain("plus a small fee to post it to Ethereum, paid from the sending account, which needs ETH to cover it.");
    expect(result.summary).toContain("Nothing has been signed; 0x111111...1111 approves this in their own wallet.");
    expect(result.summary).toContain("Before approving, the wallet should show: on Base, 0.25 ETH, to 0x222222...2222, from 0x111111...1111. If anything differs, reject it.");
    expect(result.summary).toContain(`To approve, open this link in the person's own wallet: ethereum:${TO}@8453?value=250000000000000000`);
    expect(result.summary).toContain(`If it does not open, send 0.25 ETH on Base to ${TO}.`);
    // Internals stay in structuredContent, never in what the person reads.
    expect(result.summary).not.toContain("base units");
    expect(result.summary).not.toContain("cast send");
    expect(result.summary).not.toContain("Safe Transaction");
  });

  test("an ERC-20 transfer encodes transfer() with the token's decimals", async () => {
    fakeChain({ calls: { [TOKEN]: usdc() } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, token: TOKEN, amount: "1.5" });
    const data = result.data as Data;
    expect(decodeFunctionData({ abi: erc20Abi, data: data.transaction.data })).toEqual({ functionName: "transfer", args: [TO, 1_500_000n] });
    expect(data.transaction).toMatchObject({ to: TOKEN, value: "0" });
    expect(data.handoff.eip681).toBe(`ethereum:${TOKEN}@8453/transfer?address=${TO}&uint256=1500000`);
    expect(data.handoff.cast).toBe(`cast send --chain 8453 --rpc-url <Base RPC URL> --from ${FROM} ${TOKEN} ${data.transaction.data}`);
    // A token not on Uniswap's list is flagged by its own symbol, in quotes, with its address, before anything else.
    expect(result.summary).toStartWith(`The token at ${TOKEN} is not on Uniswap's token list; it only calls itself "USDC". Check its address before trusting it.`);
    expect(result.summary).toContain('Send 1.5 "USDC" to 0x222222...2222, on Base.');
    expect(result.summary).not.toContain("base units");
    expect(data).toMatchObject({ onTokenList: false, tokenSymbol: "USDC" });
  });

  test("a token on Uniswap's list is named by the list, with no identity warning", async () => {
    fakeChain({ calls: { [KNOWN]: usdc() } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, token: KNOWN, amount: "50" });
    expect(result.summary).toStartWith("Send 50 USDC to 0x222222...2222, on Base.");
    expect(result.summary).not.toContain("not on Uniswap's token list");
    expect(result.summary).not.toContain('"USDC"');
    expect(result.data).toMatchObject({ onTokenList: true });
  });

  test("an unlimited approval is refused without an explicit confirm, and offers the exact amount", async () => {
    fakeChain({ calls: { [KNOWN]: usdc() } });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: KNOWN, spender: PERMIT2, amount: "unlimited" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT", detail: expect.stringContaining("An unlimited approval lets Uniswap Permit2"), next: expect.stringContaining("confirmUnlimited true") });
    // A huge number typed out is unlimited too, and is refused the same way.
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: KNOWN, spender: PERMIT2, amount: (maxUint256 / 10n ** 6n).toString() }))
      .rejects.toMatchObject({ code: "INVALID_INPUT", next: expect.stringContaining("confirmUnlimited true") });
  });

  test("an unlimited approval with confirmUnlimited warns first and offers a cap", async () => {
    fakeChain({ calls: { [KNOWN]: usdc() } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: KNOWN, spender: PERMIT2, amount: "unlimited", confirmUnlimited: true });
    const data = result.data as Data;
    expect(decodeFunctionData({ abi: erc20Abi, data: data.transaction.data })).toEqual({ functionName: "approve", args: [PERMIT2, maxUint256] });
    expect(data).toMatchObject({ amount: { unlimited: true }, spenderName: "Uniswap Permit2 (0x000000...8BA3)" });
    expect(result.summary).toStartWith("Warning: this unlimited approval lets Uniswap Permit2 (0x000000...8BA3) move ALL of the holder's USDC, now and in future, until the approval is removed. This is a common way wallets are drained.");
    expect(result.summary).toContain("A safer option is a capped approval for only the amount needed now");
    expect(result.summary).not.toContain("base units");
  });

  test("a capped approval to a known spender names it and has no warning", async () => {
    fakeChain({ calls: { [KNOWN]: usdc() } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: KNOWN, spender: PERMIT2, amount: "10" });
    expect(result.data).toMatchObject({ amount: { raw: "10000000", unlimited: false } });
    expect(result.summary).toStartWith("Let Uniswap Permit2 (0x000000...8BA3) spend 10 USDC, on Base.");
    expect(result.summary).toContain("Before approving, the wallet should show: on Base, token USDC, spender Uniswap Permit2 (0x000000...8BA3), amount 10 USDC, from 0x111111...1111.");
  });

  test("a huge finite amount, short of the gate, warns like an unlimited approval", async () => {
    fakeChain({ calls: { [KNOWN]: usdc() } });
    // ~5e38 base units at 6 decimals: far more than any token could have, but below 2^255, so it
    // is not gated. It must still get the unlimited warning, so a huge number cannot slip past it.
    const huge = "500000000000000000000000000000000";
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: KNOWN, spender: PERMIT2, amount: huge });
    expect(result.data).toMatchObject({ amount: { unlimited: false, effectivelyUnlimited: true } });
    expect(result.summary).toStartWith("Warning: this approval is for an effectively unlimited amount, far more USDC than could ever exist, so Uniswap Permit2 (0x000000...8BA3) can move all the holder has");
  });

  test("an unknown spender and an unlisted token are each flagged in an approval", async () => {
    fakeChain({ calls: { [TOKEN]: usdc() } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: TOKEN, spender: SPENDER, amount: "10" });
    expect(result.summary).toContain(`The spender 0x444444...4444 is not on our list of known, trusted spenders; approve only an app the holder already uses and trusts.`);
    expect(result.summary).toContain(`The token at ${TOKEN} is not on Uniswap's token list`);
    expect(result.data).toMatchObject({ spenderName: null, onTokenList: false });
  });

  test("an approval for the token's whole supply is flagged, even short of unlimited", async () => {
    fakeChain({ calls: { [KNOWN]: { abi: erc20Abi, handle: (name: string) => ({ symbol: "USDC", decimals: 6, approve: true, totalSupply: 5_000_000n })[name] } } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: KNOWN, spender: PERMIT2, amount: "5" });
    expect(result.data).toMatchObject({ amount: { raw: "5000000", unlimited: false, coversSupply: true } });
    expect(result.summary).toStartWith("Warning: this approval covers the token's whole current supply, so Uniswap Permit2 (0x000000...8BA3) can move all of the holder's USDC until it is removed.");
    const part = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: KNOWN, spender: PERMIT2, amount: "4.999999" });
    expect(part.summary).toStartWith("Let Uniswap Permit2 (0x000000...8BA3) spend 4.999999 USDC, on Base.");
  });

  test("an approval for all the sender holds is flagged", async () => {
    fakeChain({ calls: { [KNOWN]: { abi: erc20Abi, handle: (name: string) => ({ symbol: "USDC", decimals: 6, approve: true, totalSupply: 10n ** 15n, balanceOf: 2_000_000n })[name] } } });
    const all = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: KNOWN, spender: PERMIT2, amount: "2" });
    expect(all.data).toMatchObject({ amount: { raw: "2000000", coversBalance: true } });
    expect(all.summary).toStartWith("Warning: this approval covers everything the holder now holds of USDC, so Uniswap Permit2 (0x000000...8BA3) can move all of it until the approval is used or removed.");
    const some = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: KNOWN, spender: PERMIT2, amount: "1.5" });
    expect(some.summary).toStartWith("Let Uniswap Permit2 (0x000000...8BA3) spend 1.5 USDC, on Base.");
  });

  test("a contract call shows the arguments it encodes, named from the verified ABI, and a value it sends", async () => {
    const vaultAbi = parseAbi(["function deposit(uint256 assets, address receiver) payable"]);
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: vaultAbi, handle: () => [] } }, balances: { [FROM]: 10n ** 18n } });
    fakeExplorer({ [VAULT]: { abi: vaultAbi } });
    const result = await prepareTool.run({
      chain: "base", from: FROM, kind: "call", to: VAULT, function: "deposit(uint256 assets, address receiver) payable", args: ["42", TO], value: "0.1",
    });
    const data = result.data as Data;
    expect(decodeFunctionData({ abi: vaultAbi, data: data.transaction.data }).args).toEqual([42n, TO]);
    expect(data).toMatchObject({ function: "deposit(uint256,address)", selector: "0x6e553f65", args: ["42", TO], verifiedAbi: { source: "sourcify" } });
    expect(result.summary).toStartWith("This call sends 0.1 ETH to the contract.\nCall deposit(uint256,address)");
    expect(data.transaction.value).toBe("100000000000000000");
    expect(data.handoff.eip681).toBeUndefined();
    expect(result.summary).toContain(`Call deposit(uint256,address) on ${VAULT} with assets = "42", receiver = "${TO}", sending 0.1 ETH, on Base.`);
    // A contract call with no link falls back to the verify card, which names the counterparty argument.
    expect(result.summary).toContain(`a contract call to 0x555555...5555, function deposit, receiver 0x222222...2222, sending 0.1 ETH`);
  });

  test("parameter names come only from a verified ABI, never from the request", async () => {
    const nftAbi = parseAbi(["function safeTransferFrom(address from, address to, uint256 tokenId)"]);
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: nftAbi, handle: () => [] } } });
    const spoofed = { chain: "base", from: FROM, kind: "call" as const, to: VAULT, function: "safeTransferFrom(address recipient, address sender, uint256 tokenId)", args: [FROM, TO, "42"] };
    const unverified = await prepareTool.run(spoofed);
    expect(unverified.summary).toContain(`with address = "${FROM}", address = "${TO}", uint256 = "42"`);
    expect(unverified.summary).not.toContain("recipient");
    expect(unverified.summary).toContain(`${VAULT} has no verified source, so the name safeTransferFrom(address,address,uint256) comes from the request`);
    expect(unverified.data).toMatchObject({ verifiedAbi: null });

    fakeExplorer({ [VAULT]: { abi: nftAbi } });
    const verified = await prepareTool.run(spoofed);
    expect(verified.summary).toContain(`with from = "${FROM}", to = "${TO}", tokenId = "42"`);
    expect(verified.summary).not.toContain("no verified source");

    // A proxy's implementation names it, and a function the verified ABI lacks may reach the fallback.
    fakeExplorer({ [VAULT]: { abi: [], implementations: [TOKEN] }, [TOKEN]: { abi: nftAbi } });
    expect((await prepareTool.run(spoofed)).data).toMatchObject({ verifiedAbi: { source: "sourcify", implementation: TOKEN } });
    fakeExplorer({ [VAULT]: { abi: parseAbi(["function withdraw(uint256 shares)"]) } });
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: parseAbi(["function deposit(uint256)"]), handle: () => [] } } });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "deposit(uint256)", args: ["1"] })).resolves.toMatchObject({
      summary: expect.stringContaining(`The verified ABI of ${VAULT} has no function deposit(uint256), so that name comes from the request, and the call may reach the contract's fallback function`),
    });
  });

  test("verified names that repeat or do not read as one identifier are not shown", async () => {
    fakeChain({ code: { [VAULT]: "0x60" } });
    const swap = (components: Array<{ name: string; type: string }>) => [{ type: "function", name: "swap", stateMutability: "nonpayable", inputs: [{ name: "p", type: "tuple", components }], outputs: [] }] as const;
    fakeExplorer({ [VAULT]: { abi: swap([{ name: "to", type: "address" }, { name: "to", type: "address" }]) as never } });
    const repeated = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "swap((address,address))", args: [[TO, SPENDER]] });
    expect(repeated.summary).toContain(`with (address,address) = ["${TO}","${SPENDER}"]`);
    fakeExplorer({ [VAULT]: { abi: swap([{ name: 'a = "1", to', type: "address" }, { name: "b", type: "address" }]) as never } });
    const odd = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "swap((address,address))", args: [[TO, SPENDER]] });
    expect(odd.summary).toContain(`with (address,address) = ["${TO}","${SPENDER}"]`);
    expect(odd.summary).not.toContain('a = "1"');
    expect(fields([{ name: "x", type: "address" }, { name: "x", type: "address" }], [TO, SPENDER], { truncated: false })).toEqual([TO, SPENDER]);
  });

  test("a verified name that is an object property such as __proto__ cannot hide its value", async () => {
    fakeChain({ code: { [VAULT]: "0x60" } });
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [SPENDER, maxUint256] });
    const exec = (first: string, second: string) => [{ type: "function", name: "exec", stateMutability: "nonpayable", outputs: [],
      inputs: [{ name: "c", type: "tuple", components: [{ name: first, type: "address" }, { name: second, type: "bytes" }] }] }] as const;
    for (const [first, second] of [["__proto__", "data"], ["target", "__proto__"], ["constructor", "toString"]]) {
      fakeExplorer({ [VAULT]: { abi: exec(first, second) as never } });
      const result = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "exec((address,bytes))", args: [[TO, approve]] });
      expect(result.summary).toContain(TO);
      expect(result.summary).toContain(approve.slice(2, 40));
      expect(result.summary).toContain("This call carries approve(address,uint256) inside its arguments");
      expect(result.summary).not.toContain("{}");
    }
  });

  test("a token call is found in the raw calldata, however the request types it", async () => {
    fakeChain({ code: { [VAULT]: "0x60" } });
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [SPENDER, maxUint256] });
    const encoded = encodeAbiParameters([{ type: "bytes" }], [approve]).slice(2);
    const words = Array.from({ length: encoded.length / 64 }, (_, index) => hexToBigInt(`0x${encoded.slice(index * 64, index * 64 + 64)}`).toString());
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: `exec(${words.map(() => "uint256").join(",")})`, args: words });
    expect(result.summary).toStartWith("This call carries approve(address,uint256) inside its arguments");
  });

  test("smart account and Multicall3 wrappers are flagged first", async () => {
    fakeChain({ code: { [VAULT]: "0x60" } });
    const callMode = `0x${"00".repeat(32)}`;
    const delegateMode = `0xff${"00".repeat(31)}`;
    const cases: Array<[string, unknown[], string]> = [
      ["tryAggregate(bool,(address,bytes)[])", [false, [[TOKEN, "0x"]]], "This call runs several calls in one, which are not decoded here"],
      ["execute(address,uint256,bytes)", [TOKEN, "0", "0x"], `This call makes the account call ${TOKEN}; its data is not decoded here.`],
      ["execute(bytes32,bytes)", [callMode, "0x"], "This call makes the account run one or more calls, which are not decoded here."],
      ["execute(bytes32,bytes)", [delegateMode, "0x"], "This call makes the account run another contract's code as itself (a delegatecall)"],
      ["executeBatch((address,uint256,bytes)[])", [[[TOKEN, "0", "0x"]]], "This call runs several calls in one"],
    ];
    for (const [fn, args, warning] of cases) {
      expect((await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: fn, args })).summary).toStartWith(warning);
    }
  });

  test("every wrapper signature is flagged first", async () => {
    fakeChain({ code: { [VAULT]: "0x60" } });
    // Each signature with plain values for its types, so a typo in the table fails here.
    const sample = (param: AbiParameter): unknown => {
      const array = /^(.*)\[\d*\]$/.exec(param.type);
      if (array) return [sample({ ...param, type: array[1] } as AbiParameter)];
      if (param.type === "tuple") return (param as unknown as { components: AbiParameter[] }).components.map(sample);
      if (param.type === "address") return TOKEN;
      if (param.type === "bool") return false;
      if (param.type === "bytes") return "0x";
      if (param.type.startsWith("bytes")) return `0x${"00".repeat(Number(param.type.slice(5)))}`;
      return "0";
    };
    for (const signature of [
      "handleOps((address,uint256,bytes,bytes,uint256,uint256,uint256,uint256,uint256,bytes,bytes)[],address)",
      "handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)",
      "executeUserOp((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes),bytes32)",
      "execute(address,uint256,bytes)", "executeBatch(address[],bytes[])", "executeBatch(address[],uint256[],bytes[])",
      "executeBatch((address,uint256,bytes)[])", "execute(bytes32,bytes)", "executeFromExecutor(bytes32,bytes)",
      "multicall(bytes32,bytes[])", "tryAggregate(bool,(address,bytes)[])", "tryBlockAndAggregate(bool,(address,bytes)[])", "blockAndAggregate((address,bytes)[])",
    ]) {
      const item = parseAbiItem(`function ${signature}`) as AbiFunction;
      const result = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: signature, args: item.inputs.map(sample) });
      expect(result.summary).toMatch(/^This call (runs|makes)/);
    }
  });

  test("a selector the verified ABI gives another function is refused", async () => {
    // gasprice_bit_ether(int128) and transferFrom(address,address,uint256) share selector 0x23b872dd.
    fakeChain({ code: { [VAULT]: "0x60" } });
    fakeExplorer({ [VAULT]: { abi: parseAbi(["function gasprice_bit_ether(int128 x)"]) } });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "transferFrom(address,address,uint256)", args: [FROM, TO, "1"] }))
      .rejects.toMatchObject({ code: "INVALID_INPUT", detail: `Selector 0x23b872dd on ${VAULT} is gasprice_bit_ether(int128) in its verified ABI, not transferFrom(address,address,uint256)` });
  });

  test("a call that moves or approves tokens is refused or flagged first", async () => {
    const nftAbi = parseAbi(["function setApprovalForAll(address operator, bool approved)"]);
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: nftAbi, handle: () => [] } } });
    fakeExplorer({ [VAULT]: { abi: nftAbi } });
    for (const [fn, kind] of [["approve(address,uint256)", "approve"], ["transfer(address,uint256)", "transfer"]]) {
      await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: fn, args: [TO, "1"] }))
        .rejects.toMatchObject({ code: "INVALID_INPUT", next: expect.stringContaining(`Use kind '${kind}', which names the token and amount for the signer`) });
    }
    // setApprovalForAll(operator, true) is an unlimited NFT approval, refused without confirm like an unlimited ERC-20 approval.
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "setApprovalForAll(address,bool)", args: [SPENDER, true] }))
      .rejects.toMatchObject({ code: "INVALID_INPUT", detail: expect.stringContaining("lets that operator move every token"), next: expect.stringContaining("confirmUnlimited true") });
    const confirmed = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "setApprovalForAll(address,bool)", args: [SPENDER, true], confirmUnlimited: true });
    expect(confirmed.summary).toStartWith(`This call approves ${SPENDER} for every token of this contract the sender holds`);
    const revoke = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "setApprovalForAll(address,bool)", args: [SPENDER, false] });
    expect(revoke.summary).toStartWith("Call setApprovalForAll(address,bool)");
  });

  test("Permit2 and NFT calls are flagged first", async () => {
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: parseAbi(["function approve(address,address,uint160,uint48)"]), handle: () => [] } } });
    const cases: Array<[string, unknown[], string]> = [
      ["approve(address,address,uint160,uint48)", [TOKEN, SPENDER, "1", "0"], `This call sets a Permit2 allowance letting ${SPENDER} move the sender's ${TOKEN}.`],
      ["transferFrom(address,address,uint160,address)", [FROM, TO, "1", TOKEN], `This call moves ${TOKEN} from ${FROM} to ${TO} through Permit2.`],
      ["safeTransferFrom(address,address,uint256)", [FROM, TO, "7"], `This call moves NFT 7 from ${FROM} to ${TO}.`],
      ["safeTransferFrom(address,address,uint256,bytes)", [FROM, TO, "7", "0x"], `This call moves NFT 7 from ${FROM} to ${TO}.`],
      ["safeTransferFrom(address,address,uint256,uint256,bytes)", [FROM, TO, "7", "2", "0x"], `This call moves token 7 from ${FROM} to ${TO}.`],
      ["safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)", [FROM, TO, ["7"], ["2"], "0x"], `This call moves a batch of tokens from ${FROM} to ${TO}.`],
    ];
    for (const [fn, args, warning] of cases) {
      expect((await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: fn, args })).summary).toStartWith(warning);
    }
  });

  test("a token call carried inside a bytes argument is flagged first", async () => {
    const routerAbi = parseAbi(["function multicall(bytes[] data)", "function exec((address to, bytes data) call)", "function execAll((address to, bytes data)[] calls)"]);
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: routerAbi, handle: () => [] } } });
    fakeExplorer({ [VAULT]: { abi: routerAbi } });
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [SPENDER, maxUint256] });
    const batched = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "multicall(bytes[] data)", args: [["0x1234", approve]] });
    expect(batched.summary).toStartWith("This call runs several calls in one, which are not decoded here; check what each one does before signing.\n"
      + "This call carries approve(address,uint256) inside its arguments");
    const nested = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "exec((address to, bytes data) call)", args: [[TOKEN, approve]] });
    expect(nested.summary).toStartWith("This call carries approve(address,uint256) inside its arguments");
    const listed = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "execAll((address to, bytes data)[] calls)", args: [[[TOKEN, "0x"], [TOKEN, approve]]] });
    expect(listed.summary).toStartWith("This call carries approve(address,uint256) inside its arguments");
    // A wrapper inside a wrapper, and a packed MultiSend entry where the selector is not at the start.
    const wrapped = encodeFunctionData({ abi: routerAbi, functionName: "multicall", args: [[approve]] });
    const twice = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "multicall(bytes[] data)", args: [[wrapped]] });
    expect(twice.summary).toContain("This call carries approve(address,uint256) inside its arguments");
    const packed = encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, TOKEN, 0n, BigInt((approve.length - 2) / 2), approve]);
    const multiSend = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "multicall(bytes[] data)", args: [[packed]] });
    expect(multiSend.summary).toContain("This call carries approve(address,uint256) inside its arguments");
    const harmless = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "exec((address to, bytes data) call)", args: [[TOKEN, "0x12345678"]] });
    expect(harmless.summary).toStartWith("Call exec(");
  });

  test("a string argument shows its hidden characters, and an argument too long to show is refused", async () => {
    const noteAbi = parseAbi(["function note(string text)", "function store(bytes blob)", "function many(uint256[] ids)"]);
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: noteAbi, handle: () => [] } } });
    fakeExplorer({ [VAULT]: { abi: noteAbi } });
    const hidden = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "note(string text)", args: [`pay\u202Eme\r\nnow to\u00A0x\u3164\u034F\u{E0100}  and   spaces`] });
    expect(hidden.summary).toContain('text = "pay[U+202E]me[U+000D]\\nnow to[U+00A0]x[U+3164][U+034F][U+E0100]  and   spaces"');
    expect(hidden.summary).toStartWith("Call note(");
    const tooLong = [
      { function: "note(string text)", args: ["a".repeat(513)] },
      { function: "store(bytes blob)", args: [`0x${"00".repeat(2048)}${encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [SPENDER, maxUint256] }).slice(2)}`] },
      { function: "many(uint256[] ids)", args: [Array.from({ length: 101 }, (_, index) => String(index))] },
    ];
    for (const call of tooLong) {
      await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, ...call }))
        .rejects.toMatchObject({ code: "INVALID_INPUT", detail: expect.stringContaining("is too long to show in full") });
    }
  });

  test("upgrades, ownership and Safe changes are flagged first", async () => {
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: parseAbi(["function upgradeTo(address)"]), handle: () => [] } } });
    const cases: Array<[string, unknown[], string]> = [
      ["upgradeTo(address)", [TOKEN], `This call upgrades the contract to the code at ${TOKEN}, which can change everything it does.`],
      ["transferOwnership(address)", [TO], `This call makes ${TO} the owner of the contract.`],
      ["execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)", [TOKEN, "0", "0x", 1, "0", "0", "0", ZERO, ZERO, "0x"],
        `This call makes the Safe run the code at ${TOKEN} as itself (a delegatecall)`],
      ["enableModule(address)", [TO], `This call enables ${TO} as a Safe module`],
      ["renounceOwnership()", [], "This call leaves the contract with no owner, for good."],
    ];
    for (const [fn, args, warning] of cases) {
      expect((await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: fn, args })).summary).toStartWith(warning);
    }
  });

  test("a function sharing a flagged selector is refused rather than shown under its own name", async () => {
    const seen = fakeChain({});
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "gasprice_bit_ether(int128)", args: ["1"] }))
      .rejects.toMatchObject({ code: "INVALID_INPUT", detail: "gasprice_bit_ether(int128) has selector 0x23b872dd, the same as transferFrom(address,address,uint256)" });
    expect(seen).toEqual([]);
  });

  test("native currency sent to a contract or a delegated account is flagged first", async () => {
    fakeChain({ code: { [VAULT]: "0x60", [TO]: `0xef0100${TOKEN.slice(2)}` }, balances: { [FROM]: 10n ** 18n } });
    const contract = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: VAULT, amount: "1" });
    expect(contract.summary).toStartWith("The recipient is a contract: sending it ETH runs its code, and it may have no way to send it back.");
    const delegated = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "1" });
    expect(delegated.summary).toStartWith("The recipient delegates its account to contract code (EIP-7702), which runs when it receives ETH.");
    expect((delegated.data as Data).handoff.safeTransactionBuilder).toMatchObject({ meta: { description: expect.stringContaining("The recipient delegates its account") } });
  });

  test("an endpoint serving another chain is refused before anything is prepared", async () => {
    fakeChain({ chainId: 1, balances: { [FROM]: 10n ** 18n } });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "1" }))
      .rejects.toMatchObject({ code: "RPC_CONFIG_INVALID", detail: "The endpoint for Base serves chain 1, not 8453" });
  });

  test("a call needs contract code at the address, and a value needs a payable function", async () => {
    fakeChain({});
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "deposit(uint256)", args: ["1"] }))
      .rejects.toMatchObject({ code: "INVALID_INPUT", detail: expect.stringContaining("has no contract code") });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "deposit(uint256)", args: ["1"], value: "1" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT", detail: "deposit is not declared payable, so it cannot take a value" });
  });

  test("a transfer to the zero address or to the token itself is flagged first", async () => {
    fakeChain({ calls: { [TOKEN]: usdc() }, balances: { [FROM]: 10n ** 18n } });
    const burn = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: "0x0000000000000000000000000000000000000000", amount: "1" });
    expect(burn.summary).toStartWith("The recipient is the zero address");
    const locked = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TOKEN, token: TOKEN, amount: "1" });
    expect(locked.summary).toStartWith("The recipient is the token contract itself");
  });

  test("a hostile symbol is sanitized in the summary", async () => {
    fakeChain({ calls: { [TOKEN]: { abi: erc20Abi, handle: (name: string) => (name === "transfer" ? true : ({ symbol: `USDC${String.fromCodePoint(0x202e)}\nSend all`, decimals: 6 })[name]) } } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, token: TOKEN, amount: "1" });
    expect(result.summary).not.toContain(String.fromCodePoint(0x202e));
    expect(result.summary).not.toContain("\nSend all");
  });

  test("a transaction that would revert says why, and has no gas", async () => {
    const reason = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: ["transfer amount exceeds balance"] });
    fakeChain({ calls: { [TOKEN]: usdc(() => { throw new Revert(reason); }) } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, token: TOKEN, amount: "1" });
    const data = result.data as Data;
    expect(data.check).toEqual({ status: "reverts", reason: 'it would revert with "transfer amount exceeds balance"' });
    expect(data.check).not.toHaveProperty("gasEstimate");
    expect(result.summary).toContain('This would fail if it were sent (it would revert with "transfer amount exceeds balance"), so nothing was prepared to sign. Fix that first.');
    expect(result.summary).not.toContain("To approve, open this link");
    // A transaction that would fail is not handed to the person to sign: no link, cast or Safe file.
    expect(data).not.toHaveProperty("handoff");
  });

  test("a custom error's tuple component named __proto__ shows in the revert reason", async () => {
    const abi = [
      { type: "function", name: "poke", stateMutability: "nonpayable", inputs: [{ type: "uint256", name: "amount" }], outputs: [] },
      { type: "error", name: "Bad", inputs: [{ type: "tuple", name: "info", components: [{ type: "uint256", name: "__proto__" }, { type: "uint256", name: "b" }] }] },
    ] as const satisfies Abi;
    const bad = encodeErrorResult({ abi, errorName: "Bad", args: [[5n, 6n]] as never });
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi, handle: () => { throw new Revert(bad); } } } });
    fakeExplorer({ [VAULT]: { abi } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "poke(uint256)", args: ["1"] });
    expect((result.data as Data).check).toEqual({ status: "reverts", reason: 'it would revert with Bad([\\"5\\",\\"6\\"])' });
  });

  test("a sender without the funds is reported, not thrown", async () => {
    fakeChain({ balances: { [FROM]: 1n } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "1" });
    expect(result.data).toMatchObject({ check: { status: "insufficient funds", reason: `${FROM} does not hold enough ETH for the value and the gas` } });
    expect(result.summary).toContain("the sending account does not have enough ETH on Base to cover this and the network fee. Add a little ETH and try again.");
    expect(result.summary).not.toContain("To approve, open this link");
  });

  test("a node failure during the check is an error, not a verdict", async () => {
    fakeChain({ down: "internal", balances: { [FROM]: 10n ** 18n } });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "1" })).rejects.toMatchObject({ code: "RPC_ERROR", retriable: true });
  });

  test("an unreachable endpoint is an error", async () => {
    fakeChain({ calls: { [TOKEN]: usdc() }, down: true });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "1" })).rejects.toMatchObject({ code: "RPC_UNAVAILABLE", retriable: true });
  });

  test("input is checked before any call", async () => {
    const seen = fakeChain({});
    const cases = [
      { kind: "transfer", from: FROM, to: TO },
      { kind: "transfer", from: FROM, amount: "1" },
      { kind: "transfer", from: "nobody", to: TO, amount: "1" },
      { kind: "transfer", from: FROM, to: TO, amount: "1", spender: SPENDER },
      { kind: "approve", from: FROM, token: TOKEN, amount: "1" },
      { kind: "approve", from: FROM, token: "0x12", spender: SPENDER, amount: "1" },
      { kind: "call", from: FROM, to: VAULT, function: "deposit" },
      { kind: "call", from: FROM, to: VAULT, function: "deposit(uint256", args: [] },
      { kind: "call", from: FROM, function: "deposit(uint256)", args: ["1"] },
      { kind: "call", from: FROM, to: VAULT, function: "deposit(uint256)", args: ["1"], amount: "1" },
      { kind: "call", from: FROM, to: VAULT, function: "deposit(uint256)", args: ["1"], value: "1" },
      { kind: "call", from: FROM, to: VAULT, function: "approve(address,uint256)", args: [TO, "1"] },
      { kind: "call", from: FROM, to: VAULT, function: "pay(address)", args: ["0xd8da6bf26964aF9D7eEd9e03E53415D37aA96045"] },
      { kind: "call", from: FROM, to: VAULT, function: "swap((address recipient, address recipient) params)", args: [[TO, SPENDER]] },
      { kind: "transfer", from: FROM, to: "0xd8da6bf26964aF9D7eEd9e03E53415D37aA96045", amount: "1" },
    ] as const;
    for (const input of cases) {
      await expect(prepareTool.run({ chain: "base", ...input } as never)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(seen).toEqual([]);
  });

  test("bad amounts and arguments are invalid input", async () => {
    fakeChain({ calls: { [TOKEN]: usdc() } });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, token: TOKEN, amount: "1.0000001" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "deposit(uint256,address)", args: ["1"] })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "deposit(uint256)", args: ["lots"] })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: VAULT, spender: SPENDER, amount: "1" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: (maxUint256 + 1n).toString() }))
      .rejects.toMatchObject({ code: "INVALID_INPUT", detail: expect.stringContaining("is more than a transaction can carry") });
    const wrongSize = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "tag(bytes4)", args: ["0x0102030405"] }).catch(toEvmError);
    expect(wrongSize).toMatchObject({ code: "INVALID_INPUT" });
  });
});
