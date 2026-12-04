/**
 * prepare against a fake RPC: each kind of transaction, its handoffs, the gas check that says
 * whether it would revert, and input refused before any call.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { decodeFunctionData, encodeErrorResult, encodeFunctionData, encodePacked, erc20Abi, maxUint256, parseAbi, type Hex } from "viem";
import { setTransportProvider } from "../src/core/services/clients.js";
import { prepareTool } from "../src/core/tools/prepare.js";
import { fakeChain, Revert } from "./support/fake-chain.js";

const FROM = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const SPENDER = "0x4444444444444444444444444444444444444444";
const VAULT = "0x5555555555555555555555555555555555555555";

afterEach(() => setTransportProvider());

const usdc = (transfer: () => unknown = () => true) => ({
  abi: erc20Abi,
  handle: (name: string) => (name === "transfer" ? transfer() : ({ symbol: "USDC", decimals: 6, approve: true })[name]),
});

type Data = Record<string, unknown> & {
  transaction: { chainId: number; from: string; to: string; data: Hex; value: string };
  handoff: { eip681?: string; cast: string; safeTransactionBuilder: { chainId: string; createdAt: number; transactions: Array<Record<string, unknown>> } };
};

describe("prepare", () => {
  test("a native transfer, with every handoff", async () => {
    fakeChain({ balances: { [FROM]: 10n ** 18n } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "0.25" });
    const data = result.data as Data;
    expect(data.transaction).toEqual({ chainId: 8453, from: FROM, to: TO, data: "0x", value: "250000000000000000" });
    expect(data).toMatchObject({ kind: "transfer", simulated: false, check: { status: "ok", gasEstimate: "21000" }, amount: { formatted: "0.25" } });
    expect(data.handoff.eip681).toBe(`ethereum:${TO}@8453?value=250000000000000000`);
    expect(data.handoff.cast).toBe(`cast send --chain 8453 --rpc-url <Base RPC URL> --from ${FROM} ${TO} --value 250000000000000000`);
    expect(data.handoff.safeTransactionBuilder).toMatchObject({ chainId: "8453", createdAt: 0x6553f100 * 1000, transactions: [{ to: TO, value: "250000000000000000", data: "0x" }] });
    expect(result.summary).toContain(`Prepared for ${FROM} to send 0.25 ETH to ${TO}, on Base.`);
    expect(result.summary).toContain("The node's gas estimate at block 100 on Base did not revert: about 21,000 gas, up to");
    expect(result.summary).toContain("Its effects were not simulated. Nothing was signed or sent.");
  });

  test("an ERC-20 transfer encodes transfer() with the token's decimals", async () => {
    fakeChain({ calls: { [TOKEN]: usdc() } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, token: TOKEN, amount: "1.5" });
    const data = result.data as Data;
    expect(decodeFunctionData({ abi: erc20Abi, data: data.transaction.data })).toEqual({ functionName: "transfer", args: [TO, 1_500_000n] });
    expect(data.transaction).toMatchObject({ to: TOKEN, value: "0" });
    expect(data.handoff.eip681).toBe(`ethereum:${TOKEN}@8453/transfer?address=${TO}&uint256=1500000`);
    expect(data.handoff.cast).toBe(`cast send --chain 8453 --rpc-url <Base RPC URL> --from ${FROM} ${TOKEN} ${data.transaction.data}`);
    expect(result.summary).toContain(`to send 1.5 "USDC" (${TOKEN}) to ${TO}`);
  });

  test("an unlimited approval is flagged before anything else", async () => {
    fakeChain({ calls: { [TOKEN]: usdc() } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: TOKEN, spender: SPENDER, amount: "unlimited" });
    const data = result.data as Data;
    expect(decodeFunctionData({ abi: erc20Abi, data: data.transaction.data })).toEqual({ functionName: "approve", args: [SPENDER, maxUint256] });
    expect(data).toMatchObject({ amount: { unlimited: true }, warnings: [expect.stringContaining("unlimited approval")] });
    expect(result.summary).toStartWith(`This is an unlimited approval: ${SPENDER} can move all of the sender's "USDC" (${TOKEN})`);

    const finite = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: TOKEN, spender: SPENDER, amount: "10" });
    expect(finite.data).toMatchObject({ amount: { raw: "10000000", unlimited: false } });
    expect(finite.summary).toStartWith("Prepared for");

    const typedOut = await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: TOKEN, spender: SPENDER, amount: (maxUint256 / 10n ** 6n).toString() });
    expect(typedOut.data).toMatchObject({ amount: { unlimited: true } });
    expect(typedOut.summary).toStartWith("This is an unlimited approval");
  });

  test("a contract call shows the arguments it encodes, with a value for a payable function", async () => {
    const vaultAbi = parseAbi(["function deposit(uint256 assets, address receiver) payable"]);
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: vaultAbi, handle: () => [] } }, balances: { [FROM]: 10n ** 18n } });
    const result = await prepareTool.run({
      chain: "base", from: FROM, kind: "call", to: VAULT, function: "deposit(uint256 assets, address receiver) payable", args: ["42", TO], value: "0.1",
    });
    const data = result.data as Data;
    expect(decodeFunctionData({ abi: vaultAbi, data: data.transaction.data }).args).toEqual([42n, TO]);
    expect(data).toMatchObject({ function: "deposit(uint256,address)", selector: "0x6e553f65", args: ["42", TO] });
    expect(data.transaction.value).toBe("100000000000000000");
    expect(data.handoff.eip681).toBeUndefined();
    expect(result.summary).toContain(`to call deposit(uint256,address) (selector 0x6e553f65) on ${VAULT} with assets = "42", receiver = "${TO}", sending 0.1 ETH`);
  });

  test("a call that moves or approves tokens is refused or flagged first", async () => {
    const nftAbi = parseAbi(["function setApprovalForAll(address operator, bool approved)"]);
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: nftAbi, handle: () => [] } } });
    for (const [fn, kind] of [["approve(address,uint256)", "approve"], ["transfer(address,uint256)", "transfer"]]) {
      await expect(prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: fn, args: [TO, "1"] }))
        .rejects.toMatchObject({ code: "INVALID_INPUT", next: `Use kind '${kind}', which names the token and amount for the signer` });
    }
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "setApprovalForAll(address,bool)", args: [SPENDER, true] });
    expect(result.summary).toStartWith(`This call approves ${SPENDER} for every token of this contract the sender holds`);
    const revoke = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "setApprovalForAll(address,bool)", args: [SPENDER, false] });
    expect(revoke.summary).toStartWith("Prepared for");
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
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [SPENDER, maxUint256] });
    const batched = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "multicall(bytes[] data)", args: [["0x1234", approve]] });
    expect(batched.summary).toStartWith("This call carries approve(address,uint256) inside its arguments");
    const nested = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "exec((address to, bytes data) call)", args: [[TOKEN, approve]] });
    expect(nested.summary).toStartWith("This call carries approve(address,uint256) inside its arguments");
    const listed = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "execAll((address to, bytes data)[] calls)", args: [[[TOKEN, "0x"], [TOKEN, approve]]] });
    expect(listed.summary).toStartWith("This call carries approve(address,uint256) inside its arguments");
    // A wrapper inside a wrapper, and a packed MultiSend entry where the selector is not at the start.
    const wrapped = encodeFunctionData({ abi: routerAbi, functionName: "multicall", args: [[approve]] });
    const twice = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "multicall(bytes[] data)", args: [[wrapped]] });
    expect(twice.summary).toStartWith("This call carries approve(address,uint256) inside its arguments");
    const packed = encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, TOKEN, 0n, BigInt((approve.length - 2) / 2), approve]);
    const multiSend = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "multicall(bytes[] data)", args: [[packed]] });
    expect(multiSend.summary).toStartWith("This call carries approve(address,uint256) inside its arguments");
    const harmless = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "multicall(bytes[] data)", args: [["0x12345678"]] });
    expect(harmless.summary).toStartWith("Prepared for");
  });

  test("a string argument shows its hidden characters, and a long one is cut with a warning", async () => {
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: parseAbi(["function note(string text)"]), handle: () => [] } } });
    const hidden = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "note(string text)", args: [`pay\u202Eme\r\nnow to\u00A0x\u3164`] });
    expect(hidden.summary).toContain('text = "pay[U+202E]me[U+000D]\\nnow to[U+00A0]x[U+3164]"');
    expect(hidden.summary).toStartWith("Prepared for");
    const long = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "note(string text)", args: ["a".repeat(600) + "hidden tail"] });
    expect(long.summary).toStartWith("Some arguments are too long to show in full here; compare the calldata in the result before signing.");
    expect(long.summary).not.toContain("hidden tail");
    expect(long.summary).toContain(`text = "${"a".repeat(512)} [truncated]"`);
    expect(long.truncated).toBe(true);
  });

  test("a long bytes argument is cut with a warning", async () => {
    fakeChain({ code: { [VAULT]: "0x60" }, calls: { [VAULT]: { abi: parseAbi(["function store(bytes blob)"]), handle: () => [] } } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "call", to: VAULT, function: "store(bytes blob)", args: [`0x${"ab".repeat(5000)}`] });
    expect(result.summary).toStartWith("Some arguments are too long to show in full here");
    expect(result.truncated).toBe(true);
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
    expect(result.summary).toContain('it would revert with "transfer amount exceeds balance". Fix that before sending.');
  });

  test("a sender without the funds is reported, not thrown", async () => {
    fakeChain({ balances: { [FROM]: 1n } });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "1" });
    expect(result.data).toMatchObject({ check: { status: "insufficient funds", reason: `${FROM} does not hold enough ETH for the value and the gas` } });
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
  });
});
