/**
 * Replays the two proven HTTP findings from the v2.0.4 security audit against a local
 * server configured with anvil's throwaway account #0, and checks that both now fail.
 * Nothing here touches a live network: the signing gate refuses before any RPC call.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ANVIL_ADDRESS, ANVIL_ADDRESS_1, ANVIL_KEY, callToolOverHttp, httpRequest, INITIALIZE, openSession, rpcMessage, startHttpServer, type RunningServer } from "./helpers.js";

describe("finding 1: unauthenticated open wallet over HTTP", () => {
  let server: RunningServer;

  beforeAll(async () => {
    server = await startHttpServer({ EVM_PRIVATE_KEY: ANVIL_KEY });
  });

  afterAll(async () => {
    await server.stop();
  });

  test("an unauthenticated client can no longer get a signature", async () => {
    const sessionId = await openSession(server.port);
    const msg = await callToolOverHttp(server.port, sessionId, "sign_message", { message: "I authorize draining this wallet" });
    expect(msg.result.isError).toBe(true);
    expect(msg.result.content[0].text).toContain("sign_message is disabled");
    expect(msg.result.content[0].text).toContain("EVM_MCP_ENABLE_SIGNING=1");
    expect(JSON.stringify(msg)).not.toContain("signature");
  });

  test("nor send funds or grant approvals", async () => {
    const sessionId = await openSession(server.port);
    const transfer = await callToolOverHttp(server.port, sessionId, "transfer_native", { to: ANVIL_ADDRESS_1, amount: "1" });
    expect(transfer.result.isError).toBe(true);
    expect(transfer.result.content[0].text).toContain("transfer_native is disabled");

    const approve = await callToolOverHttp(server.port, sessionId, "approve_token_spending", {
      tokenAddress: ANVIL_ADDRESS_1, spenderAddress: ANVIL_ADDRESS, amount: "max",
    });
    expect(approve.result.isError).toBe(true);
    expect(approve.result.content[0].text).toContain("approve_token_spending is disabled");
  });

  test("control: with the opt-in set, the same call signs (so the test would catch a regression)", async () => {
    const enabled = await startHttpServer({ EVM_PRIVATE_KEY: ANVIL_KEY, EVM_MCP_ENABLE_SIGNING: "1" });
    try {
      const sessionId = await openSession(enabled.port);
      const msg = await callToolOverHttp(enabled.port, sessionId, "sign_message", { message: "I authorize draining this wallet" });
      expect(msg.result.isError).toBeFalsy();
      expect(JSON.parse(msg.result.content[0].text).signer).toBe(ANVIL_ADDRESS);
    } finally {
      await enabled.stop();
    }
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

  test("initialize with the audit's Origin and Host is refused and issues no session", async () => {
    const res = await httpRequest({
      port: server.port, method: "POST", path: "/mcp",
      headers: { Origin: "https://evil.example", Host: "attacker-rebind.com" },
      body: INITIALIZE,
    });
    expect(res.status).toBe(403);
    expect(res.headers["mcp-session-id"]).toBeUndefined();
    expect(rpcMessage(res.body).error.message).toContain("Host not allowed");
  });

  test("a cross-site page posting to 127.0.0.1 is refused by the Origin check", async () => {
    const res = await httpRequest({
      port: server.port, method: "POST", path: "/mcp",
      headers: { Origin: "https://evil.example" },
      body: INITIALIZE,
    });
    expect(res.status).toBe(403);
    expect(res.headers["mcp-session-id"]).toBeUndefined();
    expect(rpcMessage(res.body).error.message).toContain("Origin not allowed");
  });
});
