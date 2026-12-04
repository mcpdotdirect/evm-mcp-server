/**
 * Replays the two proven HTTP findings from the v2.0.4 security audit against a local
 * server configured with anvil's throwaway account #0, and checks that both now fail.
 * Nothing here touches a live network.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ANVIL_KEY, callToolOverHttp, httpRequest, INITIALIZE, postMcp, rpcMessage, startHttpServer, type RunningServer } from "./helpers.js";

const V2_SIGNING_TOOLS = ["write_contract", "transfer_native", "transfer_erc20", "approve_token_spending", "sign_message", "sign_typed_data"];

describe("finding 1: unauthenticated open wallet over HTTP", () => {
  let server: RunningServer;

  beforeAll(async () => {
    // The old opt-in is set on purpose: no flag brings the unconfirmed tools back.
    server = await startHttpServer({ EVM_PRIVATE_KEY: ANVIL_KEY, EVM_MCP_ENABLE_SIGNING: "1" });
  });

  afterAll(async () => {
    await server.stop();
  });

  test("no tool that signs or sends is registered", async () => {
    const list = await postMcp(server.port, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = (rpcMessage(list.body).result.tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toContain("get_balance");
    for (const name of V2_SIGNING_TOOLS) expect(names).not.toContain(name);
  });

  test("calling one by name gets no signature", async () => {
    const msg = await callToolOverHttp(server.port, "sign_message", { message: "I authorize draining this wallet" });
    expect(JSON.stringify(msg)).not.toMatch(/0x[0-9a-f]{130}/);
    expect(msg.error ?? msg.result?.isError).toBeTruthy();
  });
});

describe("finding 4: DNS rebinding", () => {
  let server: RunningServer;

  beforeAll(async () => {
    server = await startHttpServer({ EVM_PRIVATE_KEY: ANVIL_KEY });
  });

  afterAll(async () => {
    await server.stop();
  });

  test("initialize with the audit's Origin and Host is refused", async () => {
    const res = await httpRequest({
      port: server.port, method: "POST", path: "/mcp",
      headers: { Origin: "https://evil.example", Host: "attacker-rebind.com" },
      body: INITIALIZE,
    });
    expect(res.status).toBe(403);
    expect(rpcMessage(res.body).error.message).toContain("Host not allowed");
  });

  test("a cross-site page posting to 127.0.0.1 is refused by the Origin check", async () => {
    const res = await httpRequest({
      port: server.port, method: "POST", path: "/mcp",
      headers: { Origin: "https://evil.example" },
      body: INITIALIZE,
    });
    expect(res.status).toBe(403);
    expect(rpcMessage(res.body).error.message).toContain("Origin not allowed");
  });
});
