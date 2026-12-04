/**
 * The `source` tool and the explorer lookups behind it, against a fake fetch: provider order,
 * proxies, paging, the sanitizing of third-party text, and redaction of the Etherscan key.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { blockscoutUrl, findVerifiedContract, setExplorerFetch } from "../src/core/explorers.js";
import type { Abi } from "viem";
import { MAX_SOURCE_CHARS, sourceTool, viewFunctions, visibleSource } from "../src/core/tools/source.js";
import { EvmError } from "../src/core/errors.js";

const TOKEN = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const IMPL = "0x2Ce6311ddAE708829bc0784C967b7d77D19FD779";
const RLO = String.fromCodePoint(0x202e);
const ABI = [{ type: "function", name: "symbol", inputs: [], outputs: [{ type: "string" }], stateMutability: "view" }];

type Route = (url: URL) => Response | Promise<Response>;

function fakeFetch(route: Route): string[] {
  const seen: string[] = [];
  setExplorerFetch(async (url) => {
    seen.push(url);
    return route(new URL(url));
  });
  return seen;
}

const sourcify = (body: object) => Response.json({ match: "exact_match", abi: ABI, compilation: { name: "Token", compilerVersion: "v0.8.24" }, sources: { "src/Token.sol": { content: "contract Token {}" } }, ...body });

afterEach(() => {
  setExplorerFetch();
  delete process.env.ETHERSCAN_API_KEY;
});

describe("source", () => {
  test("shows verified source from Sourcify, names a proxy's implementation, and sanitizes third-party text", async () => {
    fakeFetch(() => sourcify({
      compilation: { name: `Tok"en${RLO}`, compilerVersion: "v0.8.24" },
      sources: { "lib/Other.sol": { content: "library L {}" }, "src/Token.sol": { content: `// \`\`\`\` fence\ncontract Token { string s = "${RLO}"; }` } },
      proxyResolution: { isProxy: true, proxyType: "EIP1967Proxy", implementations: [{ address: IMPL.toLowerCase(), name: "Impl" }] },
    }));
    const result = await sourceTool.run({ chain: "base", address: TOKEN.toLowerCase() });
    expect(result.data).toMatchObject({ verified: true, provider: "sourcify", match: "exact", name: 'Tok\\"en', proxy: { kind: "EIP1967Proxy", implementations: [IMPL] }, functions: ["function symbol() view returns (string)"] });
    expect(result.meta).toEqual({ chainId: 8453, sources: ["sourcify"] });
    const lines = result.summary.split("\n");
    expect(lines[0]).toBe(`"Tok\\"en" at ${TOKEN} on Base is verified on sourcify (exact match), compiled with v0.8.24.`);
    expect(lines[1]).toBe(`It is a EIP1967Proxy for ${IMPL}; call source on the implementation for the logic.`);
    // The file defining the contract is chosen, its bidi override is shown as a code point, and the fence outlasts the backticks inside.
    expect(result.summary).toContain("src/Token.sol (characters 0 to");
    expect(result.summary).toContain("`````solidity\n// ```` fence\ncontract Token { string s = \"[U+202E]\"; }\n`````");
    expect(result.summary).not.toContain(RLO);
  });

  test("pages a long file with offset", async () => {
    const long = "x".repeat(MAX_SOURCE_CHARS + 10);
    fakeFetch(() => sourcify({ sources: { "src/Token.sol": { content: `contract Token {}\n${long}` } } }));
    const first = await sourceTool.run({ chain: "base", address: TOKEN });
    expect(first.truncated).toBe(true);
    expect(first.summary).toContain(`Call again with offset ${MAX_SOURCE_CHARS} for more.`);
    const rest = await sourceTool.run({ chain: "base", address: TOKEN, offset: MAX_SOURCE_CHARS });
    expect(rest.truncated).toBeUndefined();
    expect((rest.data as { file: { content: string } }).file.content).toHaveLength(28);
    await expect(sourceTool.run({ chain: "base", address: TOKEN, file: "missing.sol" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(sourceTool.run({ chain: "base", address: TOKEN, offset: MAX_SOURCE_CHARS + 100 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  test("tries Etherscan first when a key is set, and reads standard JSON input", async () => {
    process.env.ETHERSCAN_API_KEY = "ETHERSCANKEY123456";
    const seen = fakeFetch((url) => Response.json({
      status: "1",
      result: [{ ContractName: "Token", CompilerVersion: "v0.8.24", ABI: JSON.stringify(ABI), Proxy: "0", Implementation: "", SourceCode: `{${JSON.stringify({ language: "Solidity", sources: { "Token.sol": { content: "contract Token {}" } } })}}` }],
    }));
    const result = await sourceTool.run({ chain: "base", address: TOKEN });
    expect(result.data).toMatchObject({ provider: "etherscan", files: [{ path: "Token.sol", length: 17 }] });
    expect(new URL(seen[0]).searchParams.get("chainid")).toBe("8453");
    expect(seen).toHaveLength(1);
  });

  test("falls through to the next explorer, and an Etherscan failure never shows the key", async () => {
    process.env.ETHERSCAN_API_KEY = "ETHERSCANKEY123456";
    fakeFetch((url) => {
      if (url.hostname === "api.etherscan.io") throw new Error(`connect failed for ${url.href}`);
      return new Response("not found", { status: 404 });
    });
    const result = await sourceTool.run({ chain: "base", address: TOKEN });
    expect(result.data).toMatchObject({ verified: false });
    expect(result.summary).toStartWith(`${TOKEN} on Base has no published (verified) source, so its code cannot be read: etherscan unavailable (connect failed for`);
    expect(result.summary).toContain("sourcify not verified, blockscout skipped (no Blockscout instance for this chain).");
    expect(JSON.stringify(result)).not.toContain("ETHERSCANKEY123456");
  });

  test("uses the chain's Blockscout instance", async () => {
    const base = blockscoutUrl(8333)!;
    expect(base).toBeString();
    const seen = fakeFetch((url) => url.hostname === "sourcify.dev"
      ? new Response("{}", { status: 404 })
      : Response.json({ name: "Token", compiler_version: "v0.8.24", abi: ABI, source_code: "contract Token {}", file_path: "Token.sol", additional_sources: [{ file_path: "Lib.sol", source_code: "library L {}" }], implementations: [{ address_hash: IMPL }] }));
    const result = await sourceTool.run({ chain: "8333", address: TOKEN });
    expect(seen[1]).toBe(`${base}/api/v2/smart-contracts/${TOKEN}`);
    expect(result.data).toMatchObject({ provider: "blockscout", proxy: { implementations: [IMPL] }, files: [{ path: "Token.sol" }, { path: "Lib.sol" }] });
  });

  test("when no explorer answers it is a retriable EXPLORER_UNAVAILABLE, and the miss is not cached", async () => {
    let up = false;
    fakeFetch(() => (up ? sourcify({}) : new Response("<html>busy</html>", { status: 503 })));
    const error = await sourceTool.run({ chain: "base", address: TOKEN }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EvmError);
    expect(error).toMatchObject({ code: "EXPLORER_UNAVAILABLE", retriable: true });
    up = true;
    expect((await findVerifiedContract(8453, TOKEN)).contract?.provider).toBe("sourcify");
  });

  test("not verified with an explorer down is flagged incomplete", async () => {
    process.env.ETHERSCAN_API_KEY = "ETHERSCANKEY123456";
    fakeFetch((url) => (url.hostname === "sourcify.dev" ? new Response("{}", { status: 404 }) : new Response("busy", { status: 503 })));
    const result = await sourceTool.run({ chain: "base", address: TOKEN });
    expect(result.data).toMatchObject({ verified: false, incomplete: true });
    expect(result.summary).toEndWith("An explorer did not answer, so the contract may be verified there; try again shortly.");
  });

  test("an answer over the size cap is refused while streaming", async () => {
    let sent = 0;
    fakeFetch(() => new Response(new ReadableStream({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    })));
    const { attempts } = await findVerifiedContract(8453, TOKEN);
    expect(attempts[1]).toEqual({ provider: "sourcify", outcome: "unavailable", reason: "the answer is too large" });
    expect(sent).toBeLessThan(20);
  });

  test("an ABI too large to return is left out, and its view functions are still listed", async () => {
    const big = Array.from({ length: 3000 }, (_, index) => ({ type: "function", name: `f${index}`, inputs: [], outputs: [{ type: "uint256", name: "value" }], stateMutability: "view" }));
    fakeFetch(() => sourcify({ abi: big }));
    const result = await sourceTool.run({ chain: "base", address: TOKEN });
    expect(result.data).not.toHaveProperty("abi");
    expect((result.data as { functions: string[] }).functions).toHaveLength(3000);
    expect(result.summary).toContain("The ABI is too large to return; its view functions are listed.");
  });

  test("a bad address is INVALID_INPUT", async () => {
    await expect(sourceTool.run({ chain: "base", address: "0x1234" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

test("the cache holds at most 256 contracts, dropping the oldest", async () => {
  const seen = fakeFetch(() => sourcify({}));
  const address = (index: number) => `0x${index.toString(16).padStart(40, "0")}` as const;
  for (let index = 1; index <= 257; index += 1) await findVerifiedContract(8453, address(index));
  const before = seen.length;
  await findVerifiedContract(8453, address(257));
  expect(seen).toHaveLength(before);
  await findVerifiedContract(8453, address(1));
  expect(seen).toHaveLength(before + 1);
});

test("a proxy's answer is kept for ten minutes, since its implementation can change", async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const seen = fakeFetch(() => sourcify({ proxyResolution: { isProxy: true, proxyType: "EIP1967Proxy", implementations: [IMPL] } }));
    await findVerifiedContract(8453, TOKEN);
    await findVerifiedContract(8453, TOKEN);
    expect(seen).toHaveLength(1);
    now += 10 * 60_000 + 1;
    await findVerifiedContract(8453, TOKEN);
    expect(seen).toHaveLength(2);
  } finally {
    Date.now = realNow;
  }
});

test("a not-verified answer is kept for ten minutes, a verified one for good", async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    let verified = false;
    const seen = fakeFetch(() => (verified ? sourcify({}) : new Response("{}", { status: 404 })));
    expect((await findVerifiedContract(8453, TOKEN)).contract).toBeUndefined();
    verified = true;
    expect((await findVerifiedContract(8453, TOKEN)).contract).toBeUndefined();
    now += 10 * 60_000 + 1;
    expect((await findVerifiedContract(8453, TOKEN)).contract?.provider).toBe("sourcify");
    now += 24 * 60 * 60_000;
    const before = seen.length;
    expect((await findVerifiedContract(8453, TOKEN)).contract?.provider).toBe("sourcify");
    expect(seen).toHaveLength(before);
  } finally {
    Date.now = realNow;
  }
});

test("viewFunctions lists old constant functions and skips malformed entries", () => {
  const abi = [
    { type: "function", name: "old", inputs: [], outputs: [{ type: "uint256" }], constant: true },
    { type: "function", name: "bad", inputs: "address", outputs: [], stateMutability: "view" },
  ] as unknown as Abi;
  expect(viewFunctions(abi)).toEqual(["function old() view returns (uint256)"]);
});

test("visibleSource keeps layout and marks hidden characters", () => {
  const zwsp = String.fromCodePoint(0x200b);
  expect(visibleSource(`a\r\n\tb${zwsp}c${String.fromCodePoint(7)}`)).toBe("a\n\tb[U+200B]c[U+0007]");
});
