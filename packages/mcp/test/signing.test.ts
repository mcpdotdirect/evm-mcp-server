import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getWalletClient } from "@mcpdotdirect/evm-core/services/clients";
import { getConfiguredPrivateKey, signMessage, signTypedData } from "@mcpdotdirect/evm-core/services/wallet";
import { isSigningEnabled, SIGNING_FLAG, SIGNING_TOOLS } from "@mcpdotdirect/evm-core/signing";
import { ANVIL_ADDRESS, ANVIL_ADDRESS_1, ANVIL_KEY, ANVIL_MNEMONIC, connectToolsClient, resultText } from "./helpers.js";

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

  test("advertise destructiveHint, so clients do not auto-approve them", async () => {
    const { tools } = await client.listTools();
    for (const name of SIGNING_TOOLS) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.annotations?.destructiveHint, name).toBe(true);
      expect(tool.annotations?.readOnlyHint, name).toBe(false);
    }
  });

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

describe("service-layer signing gate", () => {
  const saved = { key: process.env.EVM_PRIVATE_KEY, flag: process.env[SIGNING_FLAG] };

  beforeEach(() => {
    process.env.EVM_PRIVATE_KEY = ANVIL_KEY;
    delete process.env[SIGNING_FLAG];
  });

  afterAll(() => {
    if (saved.key === undefined) delete process.env.EVM_PRIVATE_KEY; else process.env.EVM_PRIVATE_KEY = saved.key;
    if (saved.flag === undefined) delete process.env[SIGNING_FLAG]; else process.env[SIGNING_FLAG] = saved.flag;
  });

  test("the helpers that expose or use the key refuse when signing is off", async () => {
    const disabled = `Signing is disabled. Restart the server with ${SIGNING_FLAG}=1`;
    expect(() => getConfiguredPrivateKey()).toThrow(disabled);
    expect(() => getWalletClient(ANVIL_KEY, "ethereum")).toThrow(disabled);
    await expect(signMessage("hello")).rejects.toThrow(disabled);
    await expect(
      signTypedData({ name: "Test", version: "1", chainId: 1 }, { Mail: [{ name: "contents", type: "string" }] }, "Mail", { contents: "hello" })
    ).rejects.toThrow(disabled);
  });

  test("they work once the flag is set", async () => {
    process.env[SIGNING_FLAG] = "1";
    expect(getConfiguredPrivateKey()).toBe(ANVIL_KEY);
    expect(getWalletClient(ANVIL_KEY, "ethereum").account?.address).toBe(ANVIL_ADDRESS);
    expect(await signMessage("hello")).toMatch(/^0x[0-9a-f]{130}$/);
  });
});

describe("get_allowance without ownerAddress", () => {
  const realFetch = globalThis.fetch;
  const saved = { key: process.env.EVM_PRIVATE_KEY, mnemonic: process.env.EVM_MNEMONIC, flag: process.env[SIGNING_FLAG] };
  let client: Client;
  let ethCallData = "";

  beforeAll(async () => {
    client = await connectToolsClient();
  });

  beforeEach(() => {
    delete process.env[SIGNING_FLAG];
    delete process.env.EVM_PRIVATE_KEY;
    delete process.env.EVM_MNEMONIC;
    ethCallData = "";
    // Stand-in RPC: answers eth_call with an allowance of 5 and records the calldata.
    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.method === "eth_call") ethCallData = body.params[0].data;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: `0x${"0".repeat(63)}5` }), {
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  afterAll(async () => {
    await client.close();
    for (const [name, value] of [["EVM_PRIVATE_KEY", saved.key], ["EVM_MNEMONIC", saved.mnemonic], [SIGNING_FLAG, saved.flag]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  const args = { tokenAddress: ANVIL_ADDRESS_1, spenderAddress: ANVIL_ADDRESS_1 };

  test("derives the owner from EVM_PRIVATE_KEY with signing off, read-only", async () => {
    process.env.EVM_PRIVATE_KEY = ANVIL_KEY;
    const result = await client.callTool({ name: "get_allowance", arguments: args });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toContain(ANVIL_ADDRESS);
    expect(ethCallData.toLowerCase()).toContain(ANVIL_ADDRESS.slice(2).toLowerCase());
  });

  test("derives the owner from EVM_MNEMONIC the same way", async () => {
    process.env.EVM_MNEMONIC = ANVIL_MNEMONIC;
    const result = await client.callTool({ name: "get_allowance", arguments: args });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toContain(ANVIL_ADDRESS);
  });

  test("with no key configured it fails before any RPC call", async () => {
    const result = await client.callTool({ name: "get_allowance", arguments: args });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("Neither EVM_PRIVATE_KEY nor EVM_MNEMONIC");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
