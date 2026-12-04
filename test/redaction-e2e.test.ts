/**
 * End-to-end redaction against RPC endpoints that echo what they receive (the Authorization
 * header, the request path, the key in another case) in their error bodies, as many providers and
 * proxies do. Each case runs through the HTTP server under Bun and under the Node bundle, and the
 * Node stdio bundle gets a URL with credentials, which Node's fetch refuses while quoting it.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { isNFTOwner } from "../src/core/services/balance.js";
import { setTransportProvider } from "../src/core/services/clients.js";
import { callToolOverHttp, openSession, RUNTIMES, startHttpServer } from "./helpers.js";

const USER = "rpcuser0123456789";
const PASSWORD = "SUPERS3CRETPASSWORD99";
const KEY = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const SHORT_KEY = "SHORTKEY123";

/** An RPC endpoint that answers 401 and quotes the request's Authorization header, path and key back. */
function echoingEndpoint() {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      const body = { error: `denied ${request.headers.get("authorization")} for POST ${pathname}, key ${pathname.split("/").pop()?.toLowerCase()}` };
      return Response.json(body, { status: 401 });
    },
  });
}

function expectNoSecret(text: string, label: string) {
  for (const secret of [USER, PASSWORD, btoa(`${USER}:${PASSWORD}`), KEY, KEY.toLowerCase(), SHORT_KEY, "ShortPass12"]) {
    expect(text, label).not.toContain(secret);
  }
}

describe("an echoing RPC endpoint leaks nothing through a tool result", () => {
  const endpoint = echoingEndpoint();
  afterAll(() => endpoint.stop(true));

  const overrides = () => ({
    basic: `http://${USER}:${PASSWORD}@127.0.0.1:${endpoint.port}/v2/${KEY}`,
    shortPath: `http://127.0.0.1:${endpoint.port}/v2/${SHORT_KEY}`,
  });

  for (const runtime of RUNTIMES) {
    for (const [name, url] of Object.entries(overrides())) {
      test(`[${runtime}] ${name}`, async () => {
        const server = await startHttpServer({ EVM_RPC_8453: url }, runtime);
        try {
          const sessionId = await openSession(server.port);
          const message = await callToolOverHttp(server.port, sessionId, "get_latest_block", { network: "base" });
          const text = JSON.stringify(message);
          expect(text).toContain("EVM_RPC_8453#1");
          expect(text).toContain("denied");
          expectNoSecret(text, name);
          expectNoSecret(server.logs(), `${name} logs`);
        } finally {
          await server.stop();
        }
      }, 30_000);
    }
  }
});

describe("Node's fetch quotes a URL with credentials in its error", () => {
  test("the stdio bundle under Node returns the label instead", async () => {
    const build = Bun.spawn(["bun", "run", "build"], { stdout: "ignore", stderr: "pipe" });
    if ((await build.exited) !== 0) throw new Error(`bun run build failed:\n${await new Response(build.stderr).text()}`);
    const child = Bun.spawn(["node", "build/index.js"], {
      env: { PATH: process.env.PATH ?? "", EVM_RPC_8453: "http://:ShortPass12@127.0.0.1:80/rpc" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const messages = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_balance", arguments: { address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", network: "base" } } },
      ];
      child.stdin.write(messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
      await child.stdin.flush();
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let stdout = "";
      while (!/"id":2[,}]/.test(stdout)) {
        const { value, done } = await reader.read();
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
      }
      expect(stdout).toContain("credentials");
      expect(stdout).toContain("EVM_RPC_8453#1");
      expectNoSecret(stdout, "stdout");
      child.kill();
      expectNoSecret(await new Response(child.stderr).text(), "stderr");
    } finally {
      child.kill();
    }
  }, 60_000);
});

describe("core services log redacted errors", () => {
  test("isNFTOwner logs the label, not the URL", async () => {
    const saved = process.env.EVM_RPC_8453;
    process.env.EVM_RPC_8453 = "http://127.0.0.1:1/v2/STDERRSECRET0123456";
    setTransportProvider();
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await isNFTOwner("0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002", 1n, "base");
      const logged = spy.mock.calls.flat().map(String).join("\n");
      expect(logged).toContain("EVM_RPC_8453#1");
      expect(logged).not.toContain("STDERRSECRET0123456");
    } finally {
      spy.mockRestore();
      if (saved === undefined) delete process.env.EVM_RPC_8453;
      else process.env.EVM_RPC_8453 = saved;
      setTransportProvider();
    }
  });
});
