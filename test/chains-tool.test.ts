import { expect, test } from "bun:test";
import { getSupportedChainCount } from "../src/core/chains.js";
import { connectToolsClient, resultText } from "./helpers.js";

type Listing = { chains: Array<{ id: number; names: string[] }>; total: number; meta: object; truncated?: boolean };

test("lists chains a page at a time", async () => {
  const client = await connectToolsClient();
  const first = await client.callTool({ name: "chains", arguments: { limit: 3 } });
  const listing = first.structuredContent as Listing;
  expect(listing.total).toBe(getSupportedChainCount());
  expect(listing.chains).toHaveLength(3);
  expect(listing.chains[0].id).toBe(1);
  expect(listing.truncated).toBe(true);
  expect(resultText(first)).toContain("Call again with offset 3 for more.");
  const next = (await client.callTool({ name: "chains", arguments: { limit: 3, offset: 3 } })).structuredContent as Listing;
  expect(next.chains[0].id).toBeGreaterThan(listing.chains[2].id);
});

test("filters the list by id, name or alias", async () => {
  const client = await connectToolsClient();
  const result = await client.callTool({ name: "chains", arguments: { query: "base" } });
  const listing = result.structuredContent as Listing;
  expect(listing.chains.some((chain) => chain.id === 8453 && chain.names.includes("base"))).toBe(true);
  expect(listing.truncated).toBeUndefined();
  expect(resultText(result)).toMatch(/^\d+ chains match "base"; 1 to \d+: /);
});

test("bad input is an error with a code, a next step and no retry", async () => {
  const client = await connectToolsClient();
  const cases = [
    { arguments: { block: "1" }, code: "INVALID_INPUT" },
    { arguments: { chain: "base", block: "yesterday" }, code: "INVALID_INPUT" },
    { arguments: { chain: "base", block: "pending" }, code: "INVALID_INPUT" },
    { arguments: { chain: "base", block: "9".repeat(80) }, code: "INVALID_INPUT" },
    { arguments: { chain: "ethreum" }, code: "CHAIN_UNKNOWN" },
  ];
  for (const { arguments: args, code } of cases) {
    const result = await client.callTool({ name: "chains", arguments: args });
    expect(result.isError, code).toBe(true);
    const { error } = result.structuredContent as { error: { code: string; next: string; retriable: boolean } };
    expect(error.code).toBe(code);
    expect(error.next.length).toBeGreaterThan(0);
    expect(error.retriable).toBe(false);
    expect(resultText(result)).toEndWith(error.next);
  }
});
