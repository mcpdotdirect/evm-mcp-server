import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { isSigningEnabled, SIGNING_FLAG, SIGNING_TOOLS } from "../src/core/signing.js";
import { ANVIL_ADDRESS, ANVIL_ADDRESS_1, ANVIL_KEY, connectToolsClient, resultText } from "./helpers.js";

const TYPED_DATA = {
  domainJson: JSON.stringify({ name: "Test", version: "1", chainId: 1 }),
  typesJson: JSON.stringify({ Mail: [{ name: "contents", type: "string" }] }),
  primaryType: "Mail",
  messageJson: JSON.stringify({ contents: "hello" }),
};

// Arguments that pass each tool's schema, so the call reaches the handler.
const SIGNING_TOOL_ARGS: Record<(typeof SIGNING_TOOLS)[number], Record<string, unknown>> = {
  write_contract: { contractAddress: ANVIL_ADDRESS_1, functionName: "transfer", args: [ANVIL_ADDRESS, "1"], abiJson: "[]" },
  transfer_native: { to: ANVIL_ADDRESS_1, amount: "1" },
  transfer_erc20: { tokenAddress: ANVIL_ADDRESS_1, to: ANVIL_ADDRESS, amount: "1" },
  approve_token_spending: { tokenAddress: ANVIL_ADDRESS_1, spenderAddress: ANVIL_ADDRESS, amount: "1" },
  sign_message: { message: "I authorize draining this wallet" },
  sign_typed_data: TYPED_DATA,
};

describe("isSigningEnabled", () => {
  test("is off when the flag is unset or not an explicit yes", () => {
    expect(isSigningEnabled({})).toBe(false);
    expect(isSigningEnabled({ [SIGNING_FLAG]: "" })).toBe(false);
    expect(isSigningEnabled({ [SIGNING_FLAG]: "0" })).toBe(false);
    expect(isSigningEnabled({ [SIGNING_FLAG]: "false" })).toBe(false);
    expect(isSigningEnabled({ [SIGNING_FLAG]: "yes please" })).toBe(false);
  });

  test("is on for 1 or true", () => {
    expect(isSigningEnabled({ [SIGNING_FLAG]: "1" })).toBe(true);
    expect(isSigningEnabled({ [SIGNING_FLAG]: "true" })).toBe(true);
    expect(isSigningEnabled({ [SIGNING_FLAG]: " TRUE " })).toBe(true);
  });
});

describe("signing tools", () => {
  let client: Client;
  const saved = { key: process.env.EVM_PRIVATE_KEY, flag: process.env[SIGNING_FLAG] };

  beforeAll(async () => {
    process.env.EVM_PRIVATE_KEY = ANVIL_KEY;
    client = await connectToolsClient();
  });

  beforeEach(() => {
    delete process.env[SIGNING_FLAG];
  });

  afterAll(async () => {
    await client.close();
    if (saved.key === undefined) delete process.env.EVM_PRIVATE_KEY; else process.env.EVM_PRIVATE_KEY = saved.key;
    if (saved.flag === undefined) delete process.env[SIGNING_FLAG]; else process.env[SIGNING_FLAG] = saved.flag;
  });

  test("stay listed and say in their description which flag enables them", async () => {
    const { tools } = await client.listTools();
    for (const name of SIGNING_TOOLS) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool!.description).toContain(`${SIGNING_FLAG}=1`);
    }
  });

  for (const name of SIGNING_TOOLS) {
    test(`${name} refuses with an error naming the flag when signing is off`, async () => {
      const result = await client.callTool({ name, arguments: SIGNING_TOOL_ARGS[name] });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain(`${name} is disabled`);
      expect(resultText(result)).toContain(`${SIGNING_FLAG}=1`);
    });
  }

  test("read-only wallet tools still work with signing off", async () => {
    const result = await client.callTool({ name: "get_wallet_address", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toContain(ANVIL_ADDRESS);
  });

  test("sign_message and sign_typed_data sign once the flag is set", async () => {
    process.env[SIGNING_FLAG] = "1";

    const message = await client.callTool({ name: "sign_message", arguments: SIGNING_TOOL_ARGS.sign_message });
    expect(message.isError).toBeFalsy();
    expect(JSON.parse(resultText(message)).signer).toBe(ANVIL_ADDRESS);

    const typed = await client.callTool({ name: "sign_typed_data", arguments: TYPED_DATA });
    expect(typed.isError).toBeFalsy();
    expect(JSON.parse(resultText(typed)).signature).toMatch(/^0x[0-9a-f]{130}$/);
  });
});
