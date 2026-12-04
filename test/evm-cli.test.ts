/**
 * evm-cli: main() against the fake RPC, and the built CLI and `./core` export under Node, as a
 * package install runs them.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { custom, HttpRequestError, parseAbi } from "viem";
import { main, parseArguments } from "../src/cli/main.js";
import * as core from "../src/core/index.js";
import { callTool, findTool, readTool, tools, type AnyTool } from "../src/core/index.js";
import { toolDefinitions } from "../src/core/tools/index.js";
import { setTransportProvider } from "../src/core/services/clients.js";
import { fakeChain } from "./support/fake-chain.js";

const TOKEN = "0x3333333333333333333333333333333333333333";

afterEach(() => setTransportProvider());

async function run(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, { out: text => void (out += text), err: text => void (err += text) });
  return { code, out, err };
}

describe("evm-cli", () => {
  test("lists the tools, as text and as JSON with their input schemas", async () => {
    const text = await run("tools");
    expect(text.code).toBe(0);
    expect(text.out.split("\n").filter(Boolean)).toHaveLength(tools.length);
    const json = await run("tools", "--json");
    const listed = JSON.parse(json.out) as Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
    expect(listed.map(tool => tool.name)).toEqual(tools.map(tool => tool.name));
    expect(Object.keys(listed.find(tool => tool.name === "read")!.inputSchema.properties)).toContain("args");
  });

  test("shows a tool's parameters with --help", async () => {
    const { code, out } = await run("read", "--help");
    expect(code).toBe(0);
    expect(out).toContain("--chain <string> (required)");
    expect(out).toContain("--args <json>...");
  });

  test("runs a tool and prints its summary, or the whole result with --json", async () => {
    fakeChain({ code: { [TOKEN]: "0x60" }, calls: { [TOKEN]: { abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), handle: () => 42n } } });
    const args = ["read", "--chain", "base", "--address", TOKEN, "--function=balanceOf(address) view returns (uint256)", "--args", TOKEN];
    const text = await run(...args);
    expect(text).toMatchObject({ code: 0, err: "" });
    expect(text.out).toContain("42");
    const json = await run(...args, "--json");
    expect(JSON.parse(json.out)).toMatchObject({ summary: text.out.trim(), data: { value: "42" }, meta: { chainId: 8453 } });
  });

  test("a tool error goes to stderr with exit 1, and a bad command line exits 2", async () => {
    fakeChain({ code: { [TOKEN]: "0x60" }, down: true });
    const read = ["read", "--chain", "base", "--address", TOKEN, "--function", "totalSupply() view returns (uint256)"];
    const failed = await run(...read);
    expect(failed).toMatchObject({ code: 1, out: "" });
    expect(failed.err).toStartWith("Error RPC_UNAVAILABLE:");
    const failedJson = await run(...read, "--json");
    expect(JSON.parse(failedJson.err)).toMatchObject({ error: { code: "RPC_UNAVAILABLE", retriable: true } });
    expect(await run("inspect", "--chain", "base")).toMatchObject({ code: 1, err: expect.stringContaining("target: ") });

    expect(await run()).toMatchObject({ code: 2, err: expect.stringContaining("Usage:") });
    expect(await run("nope")).toMatchObject({ code: 2, err: expect.stringContaining('There is no tool named "nope"') });
    expect(await run("chains", "--bogus", "1")).toMatchObject({ code: 2, err: expect.stringContaining("chains has no parameter --bogus") });
    expect(await run("chains", "--query")).toMatchObject({ code: 2, err: "--query needs a value\n" });
    expect(await run("chains", "base")).toMatchObject({ code: 2 });
    expect(await run("chains", "--query", "a", "--query", "b")).toMatchObject({ code: 2, err: expect.stringContaining("was given 2 times") });
    expect(await run("chains", "--query", "--json")).toMatchObject({ code: 2, err: "--query needs a value\n" });
    expect(await run("chains", "--query=--json")).toMatchObject({ code: 0 });
    expect(await run("chains", "--limit", "0x10")).toMatchObject({ code: 1, err: expect.stringContaining("limit: ") });
  });

  test("arrays repeat their flag or take one JSON array, and numbers and JSON items are parsed", () => {
    const read = findTool("read")!;
    expect(parseArguments(read, ["--args", "1", "--args", "[2,3]", "--args", "0xab"]).input).toEqual({ args: ["1", [2, 3], "0xab"] });
    expect(parseArguments(read, ["--args", '["1",["2","3"]]']).input).toEqual({ args: ["1", ["2", "3"]] });
    expect(parseArguments(findTool("chains")!, ["--limit", "5", "--query=a b", "--json"])).toEqual({ input: { limit: 5, query: "a b" }, json: true });
    expect(parseArguments(findTool("balances")!, ["--token-id", "7"]).input).toEqual({ tokenId: "7" });
  });

  test("a configured secret never reaches the output", async () => {
    const secret = "https://rpc.example/v2/SuperSecretKey123";
    process.env.EVM_RPC_8453 = secret;
    try {
      // A node failure whose error carries the keyed URL, as viem's does.
      setTransportProvider(() => custom({ request: async () => { throw new HttpRequestError({ url: secret, status: 503 }); } }));
      const read = { chain: "base", address: TOKEN, function: "totalSupply() view returns (uint256)" };
      const { err } = await run("read", "--chain", read.chain, "--address", read.address, "--function", read.function);
      expect(err).toContain("RPC_UNAVAILABLE");
      expect(err).not.toContain("SuperSecretKey123");
      for (const argv of [["chains", `--${secret}`], [secret], ["chains", "--query", "a", secret]]) {
        const usage = await run(...argv);
        expect(usage.code).toBe(2);
        expect(usage.err).not.toContain("SuperSecretKey123");
      }
      const thrown = await callTool("read", read).catch((error: Error) => error);
      expect(thrown).toMatchObject({ code: "RPC_UNAVAILABLE" });
      expect(JSON.stringify({ ...thrown, message: (thrown as Error).message, stack: (thrown as Error).stack })).not.toContain("SuperSecretKey123");
      // The exported definitions redact too, for a caller that runs one directly.
      const direct = await readTool.run(read).catch((error: Error) => error);
      expect(direct).toMatchObject({ code: "RPC_UNAVAILABLE" });
      expect(JSON.stringify({ ...direct, message: (direct as Error).message, stack: (direct as Error).stack })).not.toContain("SuperSecretKey123");
      expect(tools).toContain(readTool);
      expect(tools.map((tool) => tool.name)).toEqual(toolDefinitions.map((tool) => tool.name));
      // Each named export is the redacting copy in `tools`, and every tool has one.
      const exported = Object.entries(core).filter(([name]) => name.endsWith("Tool") && name !== "callTool" && name !== "findTool").map(([, tool]) => tool as AnyTool);
      expect(exported).toHaveLength(tools.length);
      expect(exported.every((tool) => tools.includes(tool))).toBe(true);
    } finally {
      delete process.env.EVM_RPC_8453;
    }
  });
});

describe("packaged evm-cli and ./core", () => {
  beforeAll(async () => {
    const build = Bun.spawn(["bun", "run", "build"], { stdout: "ignore", stderr: "pipe" });
    if ((await build.exited) !== 0) throw new Error(`bun run build failed:\n${await new Response(build.stderr).text()}`);
  }, 60_000);

  const node = async (args: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn(["node", ...args], { env: { PATH: process.env.PATH ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  };

  test("bin/evm-cli.js runs under Node and exits with the tool's code", async () => {
    const listed = await node(["bin/evm-cli.js", "tools"]);
    expect(listed).toMatchObject({ code: 0, err: "" });
    expect(listed.out).toContain("prepare");
    const chains = await node(["bin/evm-cli.js", "chains", "--query", "base", "--limit", "1", "--json"]);
    expect(chains.code).toBe(0);
    expect(JSON.parse(chains.out)).toMatchObject({ data: { total: expect.any(Number) } });
    expect((await node(["bin/evm-cli.js", "nope"])).code).toBe(2);
  }, 30_000);

  test("a broken RPC override stops evm-cli with its next step and no secret", async () => {
    const { code, out, err } = await node(["bin/evm-cli.js", "chains"], { EVM_RPC_8453: "ftp://user:HiddenPass99@rpc.example" });
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("RPC_CONFIG_INVALID");
    expect(err).not.toContain("HiddenPass99");
  }, 30_000);

  test("./core imports by package name under Node, with its types", async () => {
    const script = "import { tools, callTool } from '@mcpdotdirect/evm-mcp-server/core'; const r = await callTool('chains', { query: 'optimism', limit: 1 }); console.log(tools.length, r.data.total > 0);";
    const { code, out, err } = await node(["--input-type=module", "-e", script]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out.trim()).toBe(`${tools.length} true`);
    expect(await Bun.file("build/types/core/index.d.ts").text()).toContain("export declare function callTool");
  }, 30_000);
});
