import { beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SERVER_INFO } from "../src/mcp/protocol.js";
import { nodeBundle } from "./helpers.js";

/** bin/cli.js as `npx @mcpdotdirect/evm-mcp-server` runs it: the built bundles under Node. */
describe("packaged CLI", () => {
  beforeAll(async () => {
    const build = Bun.spawn(["bun", "run", "build"], { stdout: "ignore", stderr: "pipe" });
    if ((await build.exited) !== 0) throw new Error(`bun run build failed:\n${await new Response(build.stderr).text()}`);
    await nodeBundle();
  }, 60_000);

  test("writes nothing but JSON-RPC to stdout in stdio mode", async () => {
    const child = Bun.spawn(["node", "bin/cli.js"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    try {
      const messages = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ];
      child.stdin.write(messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
      await child.stdin.flush();
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!/"id":2[,}]/.test(text) || !text.endsWith("\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      const lines = text.split("\n").filter((line) => line.length > 0);
      const parsed = lines.map((line) => JSON.parse(line) as { jsonrpc: string; id?: number; result?: unknown });
      for (const message of parsed) expect(message.jsonrpc).toBe("2.0");
      expect(parsed.map((message) => message.id)).toEqual([1, 2]);
      expect(parsed.every((message) => message.result !== undefined)).toBe(true);
    } finally {
      child.kill();
    }
  }, 30_000);

  test("exits 0 when the server is stopped with SIGTERM", async () => {
    const child = Bun.spawn(["node", "bin/cli.js"], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
    const decoder = new TextDecoder();
    const reader = child.stderr.getReader();
    let logs = "";
    while (!logs.includes("Supported chains")) {
      const { value, done } = await reader.read();
      if (done) break;
      logs += decoder.decode(value, { stream: true });
    }
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
  }, 30_000);

  test("exits 1 with nothing on stdout when HTTP mode refuses to start", async () => {
    const child = Bun.spawn(["node", "bin/cli.js", "--http"], {
      env: { PATH: process.env.PATH ?? "", MCP_HOST: "0.0.0.0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("is not a loopback address");
  }, 30_000);

  test("exits 1 with its next step and no secret when an RPC override is broken", async () => {
    const child = Bun.spawn(["node", "bin/cli.js"], {
      env: { PATH: process.env.PATH ?? "", EVM_RPC_8453: "ftp://user:HiddenPass99@rpc.example" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Failed to start: EVM_RPC_8453#1");
    expect(stderr).toContain("Set EVM_RPC_8453 to one or more comma-separated http(s) URLs");
    expect(stderr).not.toContain("HiddenPass99");
  }, 30_000);

  test("exits 1 with its next step and no secret when the signer cannot start", async () => {
    const key = "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
    const child = Bun.spawn(["node", "bin/cli.js"], {
      env: { PATH: process.env.PATH ?? "", EVM_SIGNER: "env", EVM_PRIVATE_KEY: key.slice(0, 40) },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Failed to start: EVM_PRIVATE_KEY is not a 32-byte hex key");
    expect(stderr).toContain("Set it to 64 hex characters");
    expect(stderr).not.toContain(key.slice(0, 20));
  }, 30_000);

  test("exits 1 before serving when the remote signer fails its startup check, and never prints the signer's URL", async () => {
    // Nothing listens on port 9 of this machine, so the check cannot reach a signing service.
    const url = "http://127.0.0.1:9/rpc?token=SignerToken42";
    const child = Bun.spawn(["node", "bin/cli.js"], {
      env: {
        PATH: process.env.PATH ?? "",
        EVM_SIGNER: "remote",
        EVM_SIGNER_URL: url,
        EVM_SIGNER_ADDRESS: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
        EVM_SIGNER_PROTOCOL: "web3signer",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Checking that the signing service signs for 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC");
    expect(stderr).toContain("Failed to start: The signing service could not be reached");
    expect(stderr).not.toContain("SignerToken42");
    expect(stderr).not.toContain("127.0.0.1:9");
  }, 30_000);

  test("exits 1 with its next step when the signing policy cannot be used, and names nothing that was set", async () => {
    const key = "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
    const child = Bun.spawn(["node", "bin/cli.js"], {
      env: { PATH: process.env.PATH ?? "", EVM_SIGNER: "env", EVM_PRIVATE_KEY: key, EVM_SIGNING_POLICY: "lenient-hunter2" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Failed to start: EVM_SIGNING_POLICY");
    expect(stderr).toContain("strict");
    expect(stderr).not.toContain("hunter2");
    expect(stderr).not.toContain(key.slice(0, 20));
  }, 30_000);

  test("names the signing account at startup, and tells a v2 user with only a key how to turn signing on", async () => {
    const key = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
    const startupLog = async (env: Record<string, string>) => {
      const child = Bun.spawn(["node", "bin/cli.js"], { env: { PATH: process.env.PATH ?? "", ...env }, stdin: "pipe", stdout: "ignore", stderr: "pipe" });
      const decoder = new TextDecoder();
      const reader = child.stderr.getReader();
      let logs = "";
      while (!logs.includes("Supported chains")) {
        const { value, done } = await reader.read();
        if (done) break;
        logs += decoder.decode(value, { stream: true });
      }
      child.kill("SIGTERM");
      await child.exited;
      return logs;
    };
    const signing = await startupLog({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: key });
    expect(signing).toMatch(/Signer: env, account 0x[0-9a-fA-F]{40}/);
    expect(signing).toContain("Signing policy: standard");
    expect(signing).toMatch(/Spend ledger: .*ledger\.jsonl/);
    expect(signing).not.toContain(key.slice(2, 20));
    const bare = await startupLog({ EVM_PRIVATE_KEY: key });
    expect(bare).toContain("EVM_PRIVATE_KEY is set but EVM_SIGNER is not");
    expect(bare).not.toContain("Signer: ");
    expect(bare).not.toContain(key.slice(2, 20));
  }, 30_000);

  for (const era of ["modern", "legacy"] as const) {
    test(`a stdio client on the ${era} protocol gets tools, resources and prompts`, async () => {
      const client = new Client(
        { name: "stdio-test", version: "0.0.0" },
        { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } }
      );
      const errors: Error[] = [];
      client.onerror = (error) => errors.push(error);
      try {
        await client.connect(new StdioClientTransport({ command: "node", args: ["bin/cli.js"], stderr: "pipe" }));
        expect(client.getProtocolEra()).toBe(era);
        expect(client.getServerVersion()).toEqual(expect.objectContaining(SERVER_INFO));
        expect((await client.listTools()).tools).toHaveLength(8);
        const result = await client.callTool({ name: "chains", arguments: {} });
        expect(result.isError).toBeFalsy();
        expect((await client.readResource({ uri: "evm://networks" })).contents.length).toBeGreaterThan(0);
        expect((await client.listPrompts()).prompts).toHaveLength(3);
        expect(errors).toEqual([]);
      } finally {
        await client.close();
      }
    }, 30_000);
  }
});
