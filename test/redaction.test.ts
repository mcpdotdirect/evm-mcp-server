import { afterEach, describe, expect, test } from "bun:test";
import { setTransportProvider } from "../src/core/services/clients.js";
import { redactSecrets } from "../src/core/rpc.js";
import type { Client } from "@modelcontextprotocol/client";
import { McpServer, ProtocolError, ProtocolErrorCode, ResourceTemplate } from "@modelcontextprotocol/server";
import { HttpRequestError, RpcRequestError } from "viem";
import { redactError, redactValue, withRedaction } from "../src/mcp/redaction.js";
import { connectClient, connectToolsClient, freePort, resultText } from "./helpers.js";

describe("tool output never carries a configured RPC URL", () => {
  const saved = process.env.EVM_RPC_8453;
  afterEach(() => {
    if (saved === undefined) delete process.env.EVM_RPC_8453;
    else process.env.EVM_RPC_8453 = saved;
    setTransportProvider();
  });

  test("a failing keyed endpoint never appears in the error", async () => {
    const port = await freePort(); // nothing listens here
    process.env.EVM_RPC_8453 = `http://127.0.0.1:${port}/v2/SECRETKEY123`;
    setTransportProvider();
    const client = await connectToolsClient();
    const result = await client.callTool({ name: "balances", arguments: { owner: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", chain: "base" } });
    const text = resultText(result);
    expect(result.isError).toBe(true);
    expect(text).not.toContain("SECRETKEY123");
    expect(text).not.toContain(String(port));
    expect(result.structuredContent).toMatchObject({ error: { code: "RPC_UNAVAILABLE", retriable: true } });
  });

  test("chains reports endpoint labels, not URLs", async () => {
    const block = {
      number: "0x10", hash: `0x${"ab".repeat(32)}`, parentHash: `0x${"cd".repeat(32)}`, timestamp: "0x6553f100",
      gasUsed: "0x5208", gasLimit: "0x1c9c380", baseFeePerGas: "0x3b9aca00", miner: `0x${"11".repeat(20)}`,
      transactions: [], nonce: "0x0000000000000000", difficulty: "0x0", extraData: "0x", logsBloom: `0x${"00".repeat(256)}`,
      receiptsRoot: `0x${"00".repeat(32)}`, sha3Uncles: `0x${"00".repeat(32)}`, size: "0x1", stateRoot: `0x${"00".repeat(32)}`,
      totalDifficulty: "0x0", transactionsRoot: `0x${"00".repeat(32)}`, uncles: [], mixHash: `0x${"00".repeat(32)}`,
    };
    const answers: Record<string, unknown> = { eth_chainId: "0x2105", eth_getBlockByNumber: block, eth_gasPrice: "0x3b9aca00", eth_maxPriorityFeePerGas: "0x1" };
    const up = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = (await request.json()) as { id: number; method: string };
        return Response.json({ jsonrpc: "2.0", id: body.id, result: answers[body.method] ?? null });
      },
    });
    try {
      process.env.EVM_RPC_8453 = `http://127.0.0.1:${up.port}/v2/SECRETKEY123`;
      setTransportProvider();
      const client = await connectToolsClient();
      const result = await client.callTool({ name: "chains", arguments: { chain: "base" } });
      const structured = result.structuredContent as { meta: { endpoints: string[]; blockNumber: string } };
      expect(structured.meta).toMatchObject({ chainId: 8453, blockNumber: "16", endpoints: ["EVM_RPC_8453#1"] });
      expect(resultText(result)).toContain("Endpoints: EVM_RPC_8453#1.");
      expect(JSON.stringify(result)).not.toContain("SECRETKEY123");
    } finally {
      up.stop(true);
    }
  });
});

describe("withRedaction on a real server and client", () => {
  const SECRET = "WIREDSECRET0123456789";
  const URL_WITH_KEY = `https://rpc.example/v2/${SECRET}`;
  const saved = process.env.EVM_RPC_1;
  afterEach(() => {
    if (saved === undefined) delete process.env.EVM_RPC_1;
    else process.env.EVM_RPC_1 = saved;
  });

  /** A server whose registrations all go through withRedaction, connected to a client in memory. */
  async function connect(register: (server: McpServer) => void): Promise<Client> {
    process.env.EVM_RPC_1 = URL_WITH_KEY;
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { completions: {} } });
    register(withRedaction(server));
    return connectClient(server);
  }

  test("redacts content, nested structuredContent, keys, URLs and errors inside a result", async () => {
    const client = await connect((server) => {
      server.registerTool("t", {}, async () => ({
        content: [{ type: "text", text: `via ${URL_WITH_KEY}` }],
        structuredContent: {
          meta: { endpoints: [URL_WITH_KEY] },
          [URL_WITH_KEY]: 1,
          inner: Object.assign(Object.create(null), { url: URL_WITH_KEY }),
          endpoint: new URL(URL_WITH_KEY),
          failure: new HttpRequestError({ url: URL_WITH_KEY, status: 500, details: "boom" }),
          count: 3,
        },
      }) as never);
    });
    const out = JSON.stringify(await client.callTool({ name: "t", arguments: {} }));
    expect(out).not.toContain(SECRET);
    expect(out).toContain("EVM_RPC_1#1");
    expect(out).toContain('"count":3');
  });

  test("keeps an ProtocolError's code and redacts its message and data, errors inside the data included", async () => {
    const client = await connect((server) => {
      server.registerResource("c", "evm://c", {}, async () => {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `bad ${URL_WITH_KEY}`, { underlying: new HttpRequestError({ url: URL_WITH_KEY, status: 500 }) });
      });
      server.registerResource("f", "evm://f", {}, async () => {
        throw Object.freeze(new ProtocolError(ProtocolErrorCode.InvalidParams, `frozen ${URL_WITH_KEY}`));
      });
    });
    for (const uri of ["evm://c", "evm://f"]) {
      const error = (await client.readResource({ uri }).catch((e: unknown) => e)) as ProtocolError;
      expect(error.code, uri).toBe(ProtocolErrorCode.InvalidParams);
      expect(JSON.stringify({ message: error.message, data: error.data }), uri).not.toContain(SECRET);
    }
  });

  test("redacts a viem error thrown from a tool, prompt or resource", async () => {
    const client = await connect((server) => {
      server.registerTool("t", {}, async () => {
        throw new RpcRequestError({ body: { method: "eth_call" }, error: { code: -32000, message: "nope" }, url: `https://user:pass@rpc.example/v2/${SECRET}` });
      });
      server.registerPrompt("p", {}, async () => { throw new Error(SECRET); });
    });
    expect(resultText(await client.callTool({ name: "t", arguments: {} }))).not.toContain(SECRET);
    const prompt = (await client.getPrompt({ name: "p" }).catch((e: unknown) => e)) as Error;
    expect(prompt.message).toContain("EVM_RPC_1#1");
  });

  test("redacts a resource template's list and complete callbacks", async () => {
    const client = await connect((server) => {
      const template = new ResourceTemplate("evm://chain/{id}", {
        list: async () => ({ resources: [{ uri: "evm://chain/1", name: URL_WITH_KEY }] }),
        complete: { id: async () => [URL_WITH_KEY] },
      });
      server.registerResource("chain", template, {}, async (uri) => ({ contents: [{ uri: uri.href, text: URL_WITH_KEY }] }));
    });
    expect(JSON.stringify(await client.listResources())).not.toContain(SECRET);
    expect(JSON.stringify(await client.readResource({ uri: "evm://chain/1" }))).not.toContain(SECRET);
    const completion = await client.complete({ ref: { type: "ref/resource", uri: "evm://chain/{id}" }, argument: { name: "id", value: "" } });
    expect(JSON.stringify(completion)).not.toContain(SECRET);
    expect(completion.completion.values).toEqual(["EVM_RPC_1#1"]);
  });
});

describe("redactError and redactValue", () => {
  const env = { EVM_RPC_1: "https://user:pass@rpc.example/v2/ERRORSECRET012345678" };
  const SECRET = "ERRORSECRET012345678";
  const redact = (text: string) => redactSecrets(text, env);

  test("redacts the url, details and metaMessages viem puts on its errors, and drops the cause", () => {
    const error = new RpcRequestError({ body: { method: "eth_call" }, error: { code: -32000, message: "nope" }, url: env.EVM_RPC_1 });
    Object.assign(error, { cause: new Error(env.EVM_RPC_1) });
    const out = redactError(error, redact);
    expect(out).toBeInstanceOf(RpcRequestError);
    const own = Object.fromEntries(Reflect.ownKeys(out).map((key) => [String(key), (out as unknown as Record<PropertyKey, unknown>)[key]]));
    expect(JSON.stringify(own)).not.toContain(SECRET);
    expect(JSON.stringify(own)).not.toContain("user:pass");
    expect(out.cause).toBeUndefined();
  });

  test("redacts each error inside an AggregateError", () => {
    const out = redactError(new AggregateError([new Error(`a ${env.EVM_RPC_1}`), new Error(SECRET)], "outer"), redact) as AggregateError;
    expect(out.errors.map((error: Error) => error.message)).toEqual(["a EVM_RPC_1#1", "EVM_RPC_1#1"]);
  });

  test("copies an error with a read-only message onto the same prototype", () => {
    const error = new HttpRequestError({ url: env.EVM_RPC_1, status: 500 });
    Object.defineProperty(error, "message", { value: `read-only ${env.EVM_RPC_1}`, writable: false, configurable: true });
    const out = redactError(error, redact);
    expect(out).toBeInstanceOf(HttpRequestError);
    expect(out.message).toBe("read-only EVM_RPC_1#1");
  });

  test("redacts a message a subclass defines as a getter", () => {
    class Getter extends Error {
      override get message() { return `getter ${env.EVM_RPC_1}`; }
    }
    expect(redactError(new Getter(), redact).message).toBe("getter EVM_RPC_1#1");
  });

  test("keeps a field named __proto__ or constructor as a field", () => {
    const data = JSON.parse('{"value":{"__proto__":"5","constructor":"6","b":"7"}}');
    const out = redactValue(data) as { value: Record<string, unknown> };
    expect(Object.getPrototypeOf(out.value)).toBe(Object.prototype);
    expect(Object.keys(out.value)).toEqual(["__proto__", "constructor", "b"]);
    expect(JSON.stringify(out)).toBe('{"value":{"__proto__":"5","constructor":"6","b":"7"}}');
  });

  test("handles a cycle without recursing forever", () => {
    process.env.EVM_RPC_1 = env.EVM_RPC_1;
    try {
      const data: Record<string, unknown> = { url: env.EVM_RPC_1 };
      data.self = data;
      const out = redactValue(data) as Record<string, unknown>;
      expect(out.url).toBe("EVM_RPC_1#1");
      expect(out.self).toBe(out);
    } finally {
      delete process.env.EVM_RPC_1;
    }
  });
});
