import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { HttpRequestError, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetChainRegistry } from "../src/core/chains.js";
import { EvmError } from "../src/core/errors.js";
import { getEndpointLabels, getEndpoints, redactSecrets, validateRpcOverrides } from "../src/core/rpc.js";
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

  test("an override with an empty entry is RPC_CONFIG_INVALID, at startup too", () => {
    for (const value of [" , , ", "https://a.example,,https://b.example", "https://a.example,"]) {
      expect(() => getEndpoints(8453, { EVM_RPC_8453: value }), value).toThrow(EvmError);
      expect(() => validateRpcOverrides({ EVM_RPC_8453: value }), value).toThrow(/is empty/);
    }
    expect(() => validateRpcOverrides({ EVM_RPC_999999999: "not a url" })).toThrow(/EVM_RPC_999999999#1 is not a valid URL/);
    expect(() => validateRpcOverrides({ EVM_RPC_8453: "https://a.example", EVM_RPC_X: "junk", EVM_RPC_1: "" })).not.toThrow();
  });

  describe("chains-file endpoints", () => {
    const dir = mkdtempSync(join(tmpdir(), "evm-rpc-"));
    afterEach(() => resetChainRegistry({}));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    test("must be http or https", () => {
      const path = join(dir, "ftp.json");
      writeFileSync(path, JSON.stringify({
        chains: [{ id: 777003, name: "Ftp", nativeCurrency: { name: "F", symbol: "F", decimals: 18 }, rpcUrls: ["ftp://files.example/rpc"] }],
      }));
      expect(() => resetChainRegistry({ EVM_CHAINS_FILE: path })).toThrow(/http or https/);
    });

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
    expect(redactSecrets(`fetch ${normalized.href} failed`, keyed)).toBe("fetch EVM_RPC_10#1 failed");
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

  test("matches a URL with userinfo after normalization, however short the password", () => {
    // Node's fetch refuses a URL with credentials and quotes it, normalized, in the error.
    const cases = [
      "http://:ShortPass12@127.0.0.1:80/rpc",
      "https://alice:S3cr3tPw!@rpc.example:443/v2/rpc",
      "https://alice:S3cr3tPw!@rpc.example/a/../v2/rpc#frag",
      "https://alice:my%20pass@rpc.example/rpc",
    ];
    for (const url of cases) {
      const env = { EVM_RPC_1: url };
      const normalized = new URL(url);
      normalized.hash = "";
      const out = redactSecrets(`Request cannot be constructed from a URL that includes credentials: ${normalized.href}`, env);
      expect(out, url).toBe("Request cannot be constructed from a URL that includes credentials: EVM_RPC_1#1");
    }
    expect(redactSecrets("https://alice:S3cr3tPw!@rpc.example", { EVM_RPC_1: "https://alice:S3cr3tPw!@rpc.example/" })).toBe("EVM_RPC_1#1");
    expect(redactSecrets("password ShortP leaked", { EVM_RPC_1: "https://u:ShortP@rpc.example/" })).toBe("password EVM_RPC_1#1 leaked");
  });

  test("matches the Basic token viem sends for a URL's userinfo", () => {
    const env = { EVM_RPC_1: "http://rpcuser0123456789:SUPERS3CRETPASSWORD99@127.0.0.1:8545/rpc" };
    const token = btoa("rpcuser0123456789:SUPERS3CRETPASSWORD99");
    expect(redactSecrets(`Invalid credentials header: Basic ${token}`, env)).toBe("Invalid credentials header: Basic EVM_RPC_1#1");
    const encoded = { EVM_RPC_1: "https://us%40er:p%40ss@rpc.example/" };
    expect(redactSecrets(`Basic ${btoa("us@er:p@ss")}`, encoded)).toBe("Basic EVM_RPC_1#1");
  });

  test("matches a key-like path segment or query part in any case and at any length", () => {
    const env = { EVM_RPC_8453: "http://127.0.0.1:8545/v2/A1B2C3D4E5F60718293A4B5C6D7E8F90" };
    expect(redactSecrets("Invalid API key: a1b2c3d4e5f60718293a4b5c6d7e8f90", env)).toBe("Invalid API key: EVM_RPC_8453#1");
    expect(redactSecrets("Cannot POST /v2/SHORTKEY123", { EVM_RPC_8453: "http://127.0.0.1:8545/v2/SHORTKEY123" })).toBe("Cannot POST /v2/EVM_RPC_8453#1");
    const query = { EVM_RPC_1: "https://r.example/rpc?apikey=abc123def&SECRETQUERYNAME012345=1" };
    expect(redactSecrets("404 /rpc?apikey=abc123def", query)).toBe("404 /rpc?apikey=EVM_RPC_1#1");
    expect(redactSecrets("bad SECRETQUERYNAME012345", query)).toBe("bad EVM_RPC_1#1");
    expect(redactSecrets("leaked abc%2fdefghijklmnopqrstuv", { EVM_RPC_1: "https://r.example/v2/abc%2Fdefghijklmnopqrstuv" })).toBe("leaked EVM_RPC_1#1");
  });

  test("matches a credential query value of any shape, and a key-like host label", () => {
    const env = { EVM_RPC_1: "https://abcd1234efgh.rpc.example/rpc?apikey=secretvalue&chain=mainnet" };
    expect(redactSecrets("bad secretvalue", env)).toBe("bad EVM_RPC_1#1");
    expect(redactSecrets("host abcd1234efgh.rpc.example", env)).toBe("host EVM_RPC_1#1.rpc.example");
    expect(redactSecrets("chain mainnet", env)).toBe("chain mainnet");
  });

  test("leaves route names in a keyed URL readable", () => {
    const env = { EVM_RPC_11155420: "https://rpc.example/optimism-sepolia/v2/MYREALKEY1234567890" };
    expect(redactSecrets('{"network": "optimism-sepolia", "block": 1}', env)).toBe('{"network": "optimism-sepolia", "block": 1}');
    const versioned = { EVM_RPC_1: "https://rpc.example/ethereum-mainnet-v2/1234567890123456/MYREALKEY1234567890" };
    expect(redactSecrets("on ethereum-mainnet-v2, count 1234567890123456", versioned)).toBe("on ethereum-mainnet-v2, count 1234567890123456");
    expect(redactSecrets("key MYREALKEY1234567890", env)).toBe("key EVM_RPC_11155420#1");
  });

  test("matches secrets escaped for JSON or HTML, and either encoding of + and space", () => {
    const env = { EVM_RPC_1: "https://r.example/rpc?a=1&apikey=SHORTKEY12" };
    expect(redactSecrets('{"url":"https://r.example/rpc?a=1\\u0026apikey=SHORTKEY12"}', env)).not.toContain("SHORTKEY12");
    expect(redactSecrets('{"url":"https:\\/\\/r.example\\/v2\\/SHORTKEY12"}', { EVM_RPC_1: "https://r.example/v2/SHORTKEY12" })).not.toContain("SHORTKEY12");
    expect(redactSecrets("<p>502 for https://r.example/rpc?a=1&amp;apikey=SHORTKEY12</p>", env)).toBe("<p>502 for EVM_RPC_1#1</p>");
    expect(redactSecrets("q aaaaaaaaaaaa%2Bbbbbbbbbbbbbbbbbbbbb", { EVM_RPC_1: "https://r.example/v2/rpc?k=aaaaaaaaaaaa+bbbbbbbbbbbbbbbbbbbb" })).toBe("q EVM_RPC_1#1");
    expect(redactSecrets("q aaaaaaaaaaaa+bbbbbbbbbbbbbbbbbbbb", { EVM_RPC_1: "https://r.example/v2/rpc?k=aaaaaaaaaaaa%20bbbbbbbbbbbbbbbbbbbb" })).toBe("q EVM_RPC_1#1");
    const etherscan = { ETHERSCAN_API_KEY: 'MYKEY+1234/5678=9"\\' };
    expect(redactSecrets("https://api.etherscan.io/v2/api?apikey=MYKEY%2B1234%2F5678%3D9%22%5C", etherscan)).not.toContain("MYKEY");
    expect(redactSecrets(JSON.stringify({ err: 'bad key MYKEY+1234/5678=9"\\' }), etherscan)).not.toContain("MYKEY");
  });

  test("matches the private key derived from EVM_MNEMONIC", () => {
    const mnemonicOnly = { EVM_MNEMONIC: env.EVM_MNEMONIC };
    expect(redactSecrets(`derived: ${key}`, mnemonicOnly)).toBe("derived: [redacted]");
    expect(redactSecrets(`derived: ${key}`, { ...mnemonicOnly, EVM_ACCOUNT_INDEX: "  " })).toBe("derived: [redacted]");
    const second = toHex(mnemonicToAccount(env.EVM_MNEMONIC, { accountIndex: 1 }).getHdKey().privateKey!);
    expect(redactSecrets(second, { ...mnemonicOnly, EVM_ACCOUNT_INDEX: "1" })).toBe("[redacted]");
  });

  test("matches the key the signer derives from a mnemonic written in capitals, across lines or with extra spaces", () => {
    const ugly = [env.EVM_MNEMONIC.toUpperCase(), env.EVM_MNEMONIC.replaceAll(" ", "\n"), `  ${env.EVM_MNEMONIC.replaceAll(" ", "   ")}  `];
    for (const written of ugly) {
      expect(redactSecrets(`derived: ${key}`, { EVM_MNEMONIC: written })).toBe("derived: [redacted]");
      expect(redactSecrets(written, { EVM_MNEMONIC: written })).not.toMatch(/junk/i);
    }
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
    const unreachable = new HttpRequestError({ url: "https://rpc.revert.finance/v2/KEY", body: { method: "eth_call" }, cause: new Error("getaddrinfo ENOTFOUND rpc.revert.finance") });
    expect(isAnswerNotFailure(unreachable)).toBe(false);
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
