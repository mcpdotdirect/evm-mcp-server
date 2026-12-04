import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { HttpRequestError } from "viem";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetChainRegistry } from "../src/core/chains.js";
import { EvmError } from "../src/core/errors.js";
import { getEndpointLabels, getEndpoints, redactSecrets } from "../src/core/rpc.js";
import { getPublicClient, isAnswerNotFailure, setTransportProvider } from "../src/core/services/clients.js";

describe("endpoints", () => {
  test("EVM_RPC_<chainId> wins, comma-separated, in order", () => {
    const env = { EVM_RPC_8453: " https://a.example/v2/KEY1 , https://b.example/KEY2 " };
    expect(getEndpoints("base", env)).toEqual([
      { url: "https://a.example/v2/KEY1", label: "EVM_RPC_8453#1", source: "env" },
      { url: "https://b.example/KEY2", label: "EVM_RPC_8453#2", source: "env" },
    ]);
  });

  test("without an override a chain uses viem's default, labelled public", () => {
    expect(getEndpointLabels("base", {})).toEqual(["public"]);
    expect(getEndpoints(8453, {})[0].source).toBe("public");
  });

  test("an invalid override is RPC_CONFIG_INVALID and never echoes the value", () => {
    for (const value of ["not a url SECRET", "ftp://files.example/SECRET"]) {
      let error: unknown;
      try {
        getEndpoints(8453, { EVM_RPC_8453: value });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(EvmError);
      expect((error as EvmError).code).toBe("RPC_CONFIG_INVALID");
      expect((error as EvmError).message).toContain("EVM_RPC_8453#1");
      expect((error as EvmError).message).not.toContain("SECRET");
    }
  });

  describe("chains-file endpoints", () => {
    const dir = mkdtempSync(join(tmpdir(), "evm-rpc-"));
    afterEach(() => resetChainRegistry({}));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    test("are labelled by the file and redacted", () => {
      const path = join(dir, "chains.json");
      writeFileSync(path, JSON.stringify({
        chains: [{ id: 777002, name: "Keyed", nativeCurrency: { name: "K", symbol: "K", decimals: 18 }, rpcUrls: ["https://rpc.keyed.example/FILEKEY"] }],
      }));
      resetChainRegistry({ EVM_CHAINS_FILE: path });
      expect(getEndpointLabels(777002, {})).toEqual(["EVM_CHAINS_FILE#1"]);
      expect(redactSecrets("failed: https://rpc.keyed.example/FILEKEY", {})).toBe("failed: EVM_CHAINS_FILE#1");
    });

    test("are redacted without the scheme too", () => {
      const path = join(dir, "bare.json");
      writeFileSync(path, JSON.stringify({
        chains: [{ id: 777003, name: "Bare", nativeCurrency: { name: "B", symbol: "B", decimals: 18 }, rpcUrls: ["https://rpc.bare.example/v1/BAREFILESECRET01234"] }],
      }));
      resetChainRegistry({ EVM_CHAINS_FILE: path });
      expect(redactSecrets("host rpc.bare.example/v1/BAREFILESECRET01234 refused", {})).toBe("host EVM_CHAINS_FILE#1 refused");
      expect(redactSecrets("key BAREFILESECRET01234", {})).toBe("key EVM_CHAINS_FILE#1");
    });
  });
});

describe("redactSecrets", () => {
  const key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  const env = {
    EVM_RPC_1: "https://eth-mainnet.example/v2/RPCKEY123,https://backup.example/BACKUPKEY",
    EVM_PRIVATE_KEY: key,
    EVM_MNEMONIC: "test test test test test test test test test test test junk",
    ETHERSCAN_API_KEY: "ETHERSCANKEY99",
  };

  test("replaces override URLs with their labels, with or without the scheme", () => {
    expect(redactSecrets("URL: https://eth-mainnet.example/v2/RPCKEY123", env)).toBe("URL: EVM_RPC_1#1");
    expect(redactSecrets("host eth-mainnet.example/v2/RPCKEY123 down", env)).toBe("host EVM_RPC_1#1 down");
    expect(redactSecrets("then https://backup.example/BACKUPKEY", env)).toBe("then EVM_RPC_1#2");
  });

  test("removes keys and mnemonics in any case, with or without 0x", () => {
    const out = redactSecrets(`${key} ${key.slice(2).toUpperCase()} ${env.EVM_MNEMONIC} ${env.ETHERSCAN_API_KEY}`, env);
    expect(out).toBe("[redacted] [redacted] [redacted] [redacted]");
  });

  test("matches the forms a URL takes after normalization", () => {
    const keyed = {
      EVM_RPC_10: "https://user:PASSWORDSECRET0123456@OP-Node.example/a/../v2/PATHSECRET0123456789?apikey=QUERYSECRET01234567",
    };
    const normalized = new URL(keyed.EVM_RPC_10);
    normalized.username = "";
    normalized.password = "";
    expect(redactSecrets(`fetch ${normalized.href} failed`, keyed)).toBe("fetch EVM_RPC_10#1 failed");
    expect(redactSecrets(normalized.href.replace(/^https:\/\//, ""), keyed)).toBe("EVM_RPC_10#1");
    expect(redactSecrets("segment PATHSECRET0123456789 leaked", keyed)).toBe("segment EVM_RPC_10#1 leaked");
    expect(redactSecrets("query QUERYSECRET01234567 leaked", keyed)).toBe("query EVM_RPC_10#1 leaked");
    expect(redactSecrets("password PASSWORDSECRET0123456 leaked", keyed)).toBe("password EVM_RPC_10#1 leaked");
  });

  test("matches URL parts raw, decoded and with malformed escapes", () => {
    const encoded = { EVM_RPC_5: "https://r.example/v2/abc%2Fdefghijklmnopqrstuv?k=aaaaaaaaaaaa+bbbbbbbbbbbbbbbbbbbb" };
    expect(redactSecrets("raw abc%2Fdefghijklmnopqrstuv", encoded)).toBe("raw EVM_RPC_5#1");
    expect(redactSecrets("decoded abc/defghijklmnopqrstuv", encoded)).toBe("decoded EVM_RPC_5#1");
    expect(redactSecrets("query aaaaaaaaaaaa+bbbbbbbbbbbbbbbbbbbb", encoded)).toBe("query EVM_RPC_5#1");
    const malformed = { EVM_RPC_6: "https://r.example/v2/K100%zz?k=QQQQQQQQQQQQQQQQQQQQ" };
    expect(redactSecrets("q QQQQQQQQQQQQQQQQQQQQ", malformed)).toBe("q EVM_RPC_6#1");
    expect(redactSecrets("user USERNAMESECRET01234", { EVM_RPC_7: "https://USERNAMESECRET01234:@r.example/" })).toBe("user EVM_RPC_7#1");
  });

  test("matches a mnemonic inside JSON-encoded text", () => {
    expect(redactSecrets(JSON.stringify(env.EVM_MNEMONIC.replace(" ", "\n")), env)).toBe('"[redacted]"');
    expect(redactSecrets(JSON.stringify(JSON.stringify(env.EVM_MNEMONIC.replaceAll(" ", "\n"))), env)).not.toContain("junk");
    expect(redactSecrets(env.EVM_MNEMONIC.replaceAll(" ", "\\u000a"), env)).toBe("[redacted]");
  });

  test("matches a mnemonic split across lines", () => {
    expect(redactSecrets(env.EVM_MNEMONIC.replaceAll(" ", "\n  "), env)).toBe("[redacted]");
  });

  test("leaves text without secrets alone", () => {
    expect(redactSecrets("block 21000000 on base", env)).toBe("block 21000000 on base");
  });
});

describe("failover", () => {
  const saved = process.env.EVM_RPC_8453;
  afterEach(() => {
    if (saved === undefined) delete process.env.EVM_RPC_8453;
    else process.env.EVM_RPC_8453 = saved;
    setTransportProvider();
  });

  test("a reverted call is an answer, not a failure, so it never moves to the next endpoint", async () => {
    let secondHits = 0;
    const reverting = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = (await request.json()) as { id: number };
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: 3, message: "execution reverted", data: "0x" } });
      },
    });
    const second = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { secondHits++; return new Response("unexpected", { status: 500 }); } });
    try {
      process.env.EVM_RPC_8453 = `http://127.0.0.1:${reverting.port}/KEY1,http://127.0.0.1:${second.port}/KEY2`;
      setTransportProvider();
      await expect(getPublicClient("base").call({ to: "0x0000000000000000000000000000000000000001", data: "0x" })).rejects.toThrow();
      expect(secondHits).toBe(0);
    } finally {
      reverting.stop(true);
      second.stop(true);
    }
  });

  test("revert shapes viem's default misses still count as answers", () => {
    expect(isAnswerNotFailure(Object.assign(new Error("VM Exception while processing transaction: revert"), { code: -32000 }))).toBe(true);
    expect(isAnswerNotFailure(Object.assign(new Error("call failed"), { code: 3 }))).toBe(true);
    expect(isAnswerNotFailure(new Error("outer", { cause: Object.assign(new Error("inner"), { code: 3 }) }))).toBe(true);
    expect(isAnswerNotFailure(Object.assign(new Error("HTTP request failed. Status: 503"), { code: -32603 }))).toBe(false);
    expect(isAnswerNotFailure(new HttpRequestError({ url: "https://revert.finance/rpc", body: { method: "eth_call" }, status: 503 }))).toBe(false);
    const looped = new Error("a");
    looped.cause = new Error("b", { cause: looped });
    expect(isAnswerNotFailure(looped)).toBe(false);
  });

  test("a failing first endpoint falls over to the second", async () => {
    let downHits = 0;
    const down = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { downHits++; return new Response("unavailable", { status: 503 }); } });
    const up = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = (await request.json()) as { id: number };
        return Response.json({ jsonrpc: "2.0", id: body.id, result: "0x2105" });
      },
    });
    try {
      process.env.EVM_RPC_8453 = `http://127.0.0.1:${down.port}/KEY1,http://127.0.0.1:${up.port}/KEY2`;
      setTransportProvider();
      expect(await getPublicClient("base").getChainId()).toBe(8453);
      expect(downHits).toBeGreaterThan(0);
    } finally {
      down.stop(true);
      up.stop(true);
    }
  });
});
