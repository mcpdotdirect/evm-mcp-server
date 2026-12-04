/**
 * Replays every recorded tool fixture in test/fixtures/tools and checks the tool still gives the
 * recorded output from the recorded RPC responses, using every recorded call. Record new cases
 * with scripts/record-fixture.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setTransportProvider } from "../src/core/services/clients.js";
import { connectToolsClient, resultText } from "./helpers.js";
import { takeBlockedHosts } from "./setup.js";
import { setExplorerFetch } from "../src/core/explorers.js";
import { loadToolFixtures, recordingProvider, replayFetch, replayProvider, RPC_URL_PLACEHOLDER } from "./support/fixtures.js";

// Fixtures were recorded without an Etherscan key; a key in the test environment would change the explorer order.
const etherscanKey = process.env.ETHERSCAN_API_KEY;
beforeAll(() => {
  delete process.env.ETHERSCAN_API_KEY;
});

afterAll(() => {
  setTransportProvider();
  setExplorerFetch();
  if (etherscanKey !== undefined) process.env.ETHERSCAN_API_KEY = etherscanKey;
});

describe("recorded tool fixtures", () => {
  for (const { file, fixture } of loadToolFixtures()) {
    test(`${file}: ${fixture.description}`, async () => {
      const replay = replayProvider(fixture.calls);
      setTransportProvider(replay.provider);
      const explorer = replayFetch(fixture.fetches);
      setExplorerFetch(explorer.fetch);
      const client = await connectToolsClient();
      const result = await client.callTool({ name: fixture.tool, arguments: fixture.args });
      expect(resultText(result)).toBe(fixture.output.text);
      expect(Boolean(result.isError)).toBe(fixture.output.isError);
      if (fixture.output.structuredContent !== undefined) expect(result.structuredContent).toEqual(fixture.output.structuredContent);
      expect(replay.unused()).toEqual([]);
      expect(explorer.unused()).toEqual([]);
    });
  }
});

test("no fixture carries an API key or an endpoint URL", () => {
  for (const { file, fixture } of loadToolFixtures()) {
    const text = JSON.stringify(fixture);
    expect({ file, apikey: /apikey=/i.test(text) }).toEqual({ file, apikey: false });
    for (const { url } of fixture.fetches ?? []) expect(new URL(url).search).not.toMatch(/key|token|secret/i);
  }
});

describe("replay transport", () => {
  test("an unrecorded request fails loudly instead of reaching the network", async () => {
    setTransportProvider(replayProvider([]).provider);
    const client = await connectToolsClient();
    const result = await client.callTool({ name: "chains", arguments: { chain: "base", block: "latest" } });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("No recorded response for eth_getBlockByNumber on chain 8453");
  });

  test("the network guard blocks a live fetch", async () => {
    await expect(fetch("https://example.com/")).rejects.toThrow("Live network call to example.com blocked in tests");
    expect(takeBlockedHosts()).toEqual(["example.com"]);
  });
});

describe("recorder", () => {
  test("scrubs a keyed endpoint URL from errors and tool output", async () => {
    const keyed = "https://base-mainnet.example.invalid/v2/SECRETKEY123";
    const recorder = recordingProvider(keyed);
    setTransportProvider(recorder.provider);
    const client = await connectToolsClient();
    const result = await client.callTool({ name: "chains", arguments: { chain: "base", block: "latest" } });
    expect(takeBlockedHosts()).toEqual(["base-mainnet.example.invalid"]);
    const recorded = recorder.scrub(JSON.stringify({ calls: recorder.calls, text: resultText(result) }));
    expect(recorded).not.toContain("SECRETKEY123");
    expect(recorder.scrub(`request to ${keyed} failed`)).toBe(`request to ${RPC_URL_PLACEHOLDER} failed`);
  });
});
