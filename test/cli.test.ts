import { expect, test } from "bun:test";

test("bin/cli.js writes nothing but JSON-RPC to stdout in stdio mode", async () => {
  const build = Bun.spawn(["bun", "run", "build"], { stdout: "ignore", stderr: "pipe" });
  expect(await build.exited).toBe(0);
  const child = Bun.spawn(["node", "bin/cli.js"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    })}\n`);
    await child.stdin.flush();
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text.length).toBeGreaterThan(0);
    const first = JSON.parse(text.split("\n")[0]) as { id: number; result?: unknown };
    expect(first.id).toBe(1);
    expect(first.result).toBeDefined();
  } finally {
    child.kill();
  }
}, 30_000);
