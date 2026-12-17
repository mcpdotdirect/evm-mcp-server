import { describe, expect, test } from "bun:test";
import { BlockNotFoundError, ContractFunctionRevertedError, createPublicClient, custom, encodeErrorResult, erc20Abi, HttpRequestError, maxUint256, parseAbi, RpcRequestError } from "viem";
import { base } from "viem/chains";
import { decodedRevert, EvmError, toEvmError, toolErrorData } from "../src/core/errors.js";
import { amount, MAX_ONCHAIN_TEXT, onchainText, paginate, parseAmount } from "../src/core/output.js";

const ch = (...codes: number[]) => String.fromCodePoint(...codes);
const RLO = ch(0x202e);
const BACKSLASH = ch(0x5c);
const QUOTE = ch(0x22);

describe("amounts", () => {
  test("go out as raw, decimals and formatted strings", () => {
    expect(amount(1_500_000n, 6)).toEqual({ raw: "1500000", decimals: 6, formatted: "1.5" });
    expect(amount(0n, 18)).toEqual({ raw: "0", decimals: 18, formatted: "0" });
  });

  test("come in as decimal strings, never rounded", () => {
    expect(parseAmount("1.5", 6)).toBe(1_500_000n);
    expect(parseAmount(" 42 ", 18)).toBe(42n * 10n ** 18n);
    expect(parseAmount("0.000001", 6)).toBe(1n);
    expect(parseAmount("1.50", 1)).toBe(15n);
    expect(parseAmount("7.000", 0)).toBe(7n);
    expect(() => parseAmount("1.05", 1)).toThrow(EvmError);
    for (const bad of ["1e18", "-1", ".5", "1.", "0x10", "1,5", "", "01", "1.0000001"]) {
      expect(() => parseAmount(bad, 6), bad).toThrow(EvmError);
    }
  });

  test("a very long input is refused quickly instead of being scanned or converted in full", () => {
    const started = performance.now();
    expect(() => parseAmount(`0.${"0".repeat(200_000)}1`, 6)).toThrow(EvmError);
    expect(() => parseAmount(`1${"0".repeat(200_000)}`, 6)).toThrow(EvmError);
    expect(() => parseAmount(`1.5${"0".repeat(200_000)}`, 6)).not.toThrow();
    // Scanning these in full took over ten seconds each, so a generous bound still tells them apart.
    expect(performance.now() - started).toBeLessThan(3000);
    // The largest amount a transaction can carry still passes, and one more unit does not.
    expect(parseAmount(maxUint256.toString(), 0)).toBe(maxUint256);
    expect(() => parseAmount((maxUint256 + 1n).toString(), 0)).toThrow(EvmError);
  });
});

describe("onchain text", () => {
  test("loses invisible and control characters, and escapes quotes and backslashes", () => {
    expect(onchainText(`USD${RLO}C${ch(0)}${ch(0x200b)}`)).toBe("USD C");
    expect(onchainText(`say ${QUOTE}hi${QUOTE}\n${BACKSLASH}`)).toBe(`say ${BACKSLASH}${QUOTE}hi${BACKSLASH}${QUOTE} ${BACKSLASH}${BACKSLASH}`);
    const hidden = [ch(0x2028), ch(0x2029), ch(0xad), ch(0x180e), ch(0xe0041, 0xe0042), String.fromCharCode(0xd800), ch(0x2066), ch(0xfeff), ch(0x61c)];
    for (const char of hidden) expect(onchainText(`a${char}b`), char.codePointAt(0)?.toString(16)).toBe("a b");
    expect(onchainText(null)).toBe("");
  });

  test("is capped at 256 characters with a marker, never inside an escape or a surrogate pair", () => {
    const out = onchainText("a".repeat(1000));
    expect([...out].length).toBe(MAX_ONCHAIN_TEXT);
    expect(out.endsWith(" [truncated]")).toBe(true);
    expect(onchainText("a".repeat(MAX_ONCHAIN_TEXT))).toBe("a".repeat(MAX_ONCHAIN_TEXT));
    const quotes = onchainText(QUOTE.repeat(300));
    expect([...quotes].length).toBeLessThanOrEqual(MAX_ONCHAIN_TEXT);
    expect(quotes.replace(" [truncated]", "").split(`${BACKSLASH}${QUOTE}`).join("")).toBe("");
    const smile = ch(0x1f600);
    const emoji = onchainText(smile.repeat(300));
    expect([...emoji].length).toBe(MAX_ONCHAIN_TEXT);
    expect(emoji.replace(" [truncated]", "").split(smile).join("")).toBe("");
  });

});

describe("pagination", () => {
  test("returns a page and says whether more remain", () => {
    const items = Array.from({ length: 5 }, (_, i) => i);
    expect(paginate(items, 2, 0)).toEqual({ items: [0, 1], total: 5, truncated: true });
    expect(paginate(items, 2, 4)).toEqual({ items: [4], total: 5, truncated: false });
    expect(paginate(items, 2, 9)).toEqual({ items: [], total: 5, truncated: false });
    expect(paginate(items, 0, -3)).toEqual({ items: [0], total: 5, truncated: true });
  });
});

describe("errors", () => {
  test("viem errors map to a code, a next step and whether to retry", () => {
    const unavailable = toolErrorData(new HttpRequestError({ url: "http://127.0.0.1:1", status: 503, details: `upstream down${RLO}` }));
    expect(unavailable).toMatchObject({ code: "RPC_UNAVAILABLE", retriable: true, message: "HTTP request failed: upstream down" });
    expect(toolErrorData(new HttpRequestError({ url: "http://x", status: 401, details: "bad key" }))).toMatchObject({ code: "RPC_ERROR", retriable: false });
    expect(toolErrorData(new HttpRequestError({ url: "http://x", status: 429 }))).toMatchObject({ code: "RPC_UNAVAILABLE", retriable: true });
    const abi = parseAbi(["function f()"]);
    expect(toEvmError(new ContractFunctionRevertedError({ abi, functionName: "f", message: "nope" })).code).toBe("CONTRACT_REVERTED");
    const reverted = toEvmError(new ContractFunctionRevertedError({ abi, functionName: "f", message: `stop "now"${RLO}\nnext line` }));
    expect(reverted.detail).toBe('The call reverted: "stop \\"now\\" next line"');
    const custom = parseAbi(["function f()", "error Denied(address who, uint256 amount)"]);
    const data = encodeErrorResult({ abi: custom, errorName: "Denied", args: ["0x0000000000000000000000000000000000000001", 5n] });
    expect(toEvmError(new ContractFunctionRevertedError({ abi: custom, functionName: "f", data })).detail)
      .toBe("The call reverted with Denied(0x0000000000000000000000000000000000000001, 5)");
    expect(toEvmError(new BlockNotFoundError({ blockNumber: 1n }))).toMatchObject({ code: "NOT_FOUND", retriable: true });
    const rpc = (code: number) => toEvmError(new RpcRequestError({ body: {}, error: { code, message: "m" }, url: "http://x" }));
    expect(rpc(-32602)).toMatchObject({ code: "RPC_ERROR", retriable: false });
    expect(rpc(-32005)).toMatchObject({ code: "RPC_ERROR", retriable: true });
    expect(toEvmError(new Error("boom"))).toMatchObject({ code: "INTERNAL", retriable: false });
    expect(toEvmError("text")).toMatchObject({ code: "INTERNAL" });
  });

  test("node details are redacted before the cap, so a key cut at 256 characters cannot leak", () => {
    const key = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
    const saved = process.env.EVM_RPC_1;
    process.env.EVM_RPC_1 = `https://rpc.example/v2/${key}`;
    try {
      for (const pad of [230, 240, 250]) {
        const details = `${"x".repeat(pad)} https://rpc.example/v2/${key}`;
        const { message } = toolErrorData(new HttpRequestError({ url: "http://x", status: 503, details }));
        expect(message, String(pad)).not.toContain(key.slice(0, 8));
      }
    } finally {
      if (saved === undefined) delete process.env.EVM_RPC_1;
      else process.env.EVM_RPC_1 = saved;
    }
  });

  test("an EvmError passes through; its message ends with the next step, its structured form does not", () => {
    const error = new EvmError("INVALID_INPUT", "Bad thing", "Do the other thing");
    expect(toEvmError(error)).toBe(error);
    expect(error.message).toBe("Bad thing. Do the other thing");
    expect(toolErrorData(error)).toEqual({ code: "INVALID_INPUT", message: "Bad thing", next: "Do the other thing", retriable: false });
  });
});

describe("JSON-RPC -32603 on eth_call", () => {
  const failing = (message: string, data?: string) => createPublicClient({
    chain: base,
    transport: custom({ async request() { throw new RpcRequestError({ body: {}, error: { code: -32603, message, data }, url: "http://127.0.0.1" }); } }, { retryCount: 0 }),
  });
  const call = (client: ReturnType<typeof failing>) => client.readContract({ address: "0x1111111111111111111111111111111111111111", abi: erc20Abi, functionName: "decimals" }).catch(toEvmError);

  test("without revert data or a revert message, it is the node failing, and retriable", async () => {
    expect(await call(failing("upstream unavailable"))).toMatchObject({ code: "RPC_ERROR", retriable: true });
  });

  test("with a revert message or revert data, it stays a revert", async () => {
    expect(await call(failing("execution reverted: paused"))).toMatchObject({ code: "CONTRACT_REVERTED" });
    const data = encodeErrorResult({ abi: parseAbi(["error Paused()"]), errorName: "Paused" });
    expect(await call(failing("VM Exception", data))).toMatchObject({ code: "CONTRACT_REVERTED" });
  });
});

describe("revert data", () => {
  test("empty or malformed data nested in an error is no reason at all", () => {
    for (const data of ["0x", "not hex", 42]) {
      expect(decodedRevert(Object.assign(new Error("reverted"), { data: { data } }))).toBeUndefined();
    }
    const reason = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: ["paused"] });
    expect(decodedRevert(Object.assign(new Error("reverted"), { data: { data: reason } }))).toBe('"paused"');
  });
});
