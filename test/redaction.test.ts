import { afterEach, describe, expect, test } from "bun:test";
import { setTransportProvider } from "../src/core/services/clients.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { withRedaction } from "../src/mcp/redaction.js";
import { connectToolsClient, freePort, resultText } from "./helpers.js";

describe("tool output never carries a configured RPC URL", () => {
  const saved = process.env.EVM_RPC_8453;
  afterEach(() => {
    if (saved === undefined) delete process.env.EVM_RPC_8453;
    else process.env.EVM_RPC_8453 = saved;
    setTransportProvider();
  });

  test("a failing keyed endpoint appears in the error only by its label", async () => {
    const port = await freePort(); // nothing listens here
    process.env.EVM_RPC_8453 = `http://127.0.0.1:${port}/v2/SECRETKEY123`;
    setTransportProvider();
    const client = await connectToolsClient();
    const result = await client.callTool({ name: "get_balance", arguments: { address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", network: "base" } });
    const text = resultText(result);
    expect(result.isError).toBe(true);
    expect(text).not.toContain("SECRETKEY123");
    expect(text).not.toContain(String(port));
    expect(text).toContain("EVM_RPC_8453#1");
  });

  test("get_chain_info reports endpoint labels, not URLs", async () => {
    const up = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = (await request.json()) as { id: number; method: string };
        const result = body.method === "eth_chainId" ? "0x2105" : "0x10";
        return Response.json({ jsonrpc: "2.0", id: body.id, result });
      },
    });
    try {
      process.env.EVM_RPC_8453 = `http://127.0.0.1:${up.port}/v2/SECRETKEY123`;
      setTransportProvider();
      const client = await connectToolsClient();
      const text = resultText(await client.callTool({ name: "get_chain_info", arguments: { network: "base" } }));
      expect(JSON.parse(text)).toEqual({ network: "base", chainId: 8453, blockNumber: "16", rpc: ["EVM_RPC_8453#1"] });
    } finally {
      up.stop(true);
    }
  });
});

describe("withRedaction", () => {
  const saved = process.env.EVM_RPC_1;
  afterEach(() => {
    if (saved === undefined) delete process.env.EVM_RPC_1;
    else process.env.EVM_RPC_1 = saved;
  });

  function fakeServer() {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const record = (name: string, ...rest: unknown[]) => { handlers.set(name, rest.at(-1) as (...args: unknown[]) => unknown); };
    const server = { registerTool: record, registerResource: record, registerPrompt: record, tool: record, resource: record, prompt: record };
    return { server: withRedaction(server as unknown as McpServer) as unknown as Record<string, (...args: unknown[]) => unknown>, handlers };
  }

  test("redacts nested structuredContent and every content item", async () => {
    process.env.EVM_RPC_1 = "https://rpc.example/v2/NESTEDSECRET0123456";
    const { server, handlers } = fakeServer();
    server.registerTool!("t", {}, async () => ({
      content: [{ type: "text", text: "via https://rpc.example/v2/NESTEDSECRET0123456" }, { type: "resource", resource: { uri: "x", text: "NESTEDSECRET0123456" } }],
      structuredContent: { meta: { endpoints: ["https://rpc.example/v2/NESTEDSECRET0123456"] }, count: 3 },
    }));
    const out = JSON.stringify(await handlers.get("t")!());
    expect(out).not.toContain("NESTEDSECRET0123456");
    expect(out).toContain("EVM_RPC_1#1");
    expect(out).toContain('"count":3');
  });

  test("redacts null-prototype objects and keys", async () => {
    process.env.EVM_RPC_1 = "https://rpc.example/v2/KEYSSECRET012345678";
    const { server, handlers } = fakeServer();
    const inner = Object.assign(Object.create(null), { url: "https://rpc.example/v2/KEYSSECRET012345678" });
    server.registerTool!("k", {}, async () => ({ structuredContent: { inner, ["https://rpc.example/v2/KEYSSECRET012345678"]: 1 } }));
    expect(JSON.stringify(await handlers.get("k")!())).not.toContain("KEYSSECRET012345678");
  });

  test("keeps an McpError's code while redacting it", async () => {
    process.env.EVM_RPC_1 = "https://rpc.example/v2/CODESECRET0123456789";
    const { server, handlers } = fakeServer();
    server.registerResource!("c", "evm://c", {}, async () => { throw new McpError(ErrorCode.InvalidParams, "bad https://rpc.example/v2/CODESECRET0123456789", { url: "CODESECRET0123456789" }); });
    const error = await (handlers.get("c")!() as Promise<unknown>).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe(ErrorCode.InvalidParams);
    expect(JSON.stringify({ message: (error as McpError).message, data: (error as McpError).data })).not.toContain("CODESECRET0123456789");
  });

  test("redacts a thrown error from any registration method", async () => {
    process.env.EVM_RPC_1 = "https://rpc.example/v2/THROWNSECRET0123456";
    const { server, handlers } = fakeServer();
    server.registerResource!("r", "evm://x", {}, async () => { throw new Error("request to https://rpc.example/v2/THROWNSECRET0123456 failed"); });
    server.prompt!("p", async () => { throw new Error("THROWNSECRET0123456"); });
    await expect(handlers.get("r")!()).rejects.toThrow("request to EVM_RPC_1#1 failed");
    await expect(handlers.get("p")!()).rejects.toThrow("EVM_RPC_1#1");
  });
});
