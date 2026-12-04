import { expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/server";
import { registerEVMPrompts } from "../src/mcp/prompts.js";
import { connectClient, connectToolsClient } from "./helpers.js";

test("no v2 tool that signs or sends is registered, whatever the environment", async () => {
  const saved = process.env.EVM_MCP_ENABLE_SIGNING;
  process.env.EVM_MCP_ENABLE_SIGNING = "1";
  try {
    const { tools } = await (await connectToolsClient()).listTools();
    const names = tools.map((tool) => tool.name);
    expect(names.length).toBe(19);
    for (const name of ["write_contract", "transfer_native", "transfer_erc20", "approve_token_spending", "sign_message", "sign_typed_data"]) {
      expect(names).not.toContain(name);
    }
  } finally {
    if (saved === undefined) delete process.env.EVM_MCP_ENABLE_SIGNING;
    else process.env.EVM_MCP_ENABLE_SIGNING = saved;
  }
});

test("three chat entry-point prompts remain", async () => {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerEVMPrompts(server);
  const { prompts } = await (await connectClient(server)).listPrompts();
  expect(prompts.map((prompt) => prompt.name).sort()).toEqual(["analyze_wallet", "diagnose_transaction", "explore_contract"]);
});
