/**
 * Replays every recorded tool fixture in fixtures/tools and checks the tool still gives the
 * recorded output from the recorded RPC responses, using every recorded call. Record new cases
 * with packages/mcp/scripts/record-fixture.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { setTransportProvider } from "@mcpdotdirect/evm-core/services/clients";
import { connectToolsClient, resultText, TOOL_FIXTURE_DIR } from "./helpers.js";
import { takeBlockedHosts } from "@mcpdotdirect/evm-core/test/network-guard";
import { loadToolFixtures, recordingProvider, replayProvider, RPC_URL_PLACEHOLDER } from "@mcpdotdirect/evm-core/test/fixtures";

afterAll(() => setTransportProvider());

describe("recorded tool fixtures", () => {
  for (const { file, fixture } of loadToolFixtures(TOOL_FIXTURE_DIR)) {
    test(`${file}: ${fixture.description}`, async () => {
      const replay = replayProvider(fixture.calls);
      setTransportProvider(replay.provider);
      const client = await connectToolsClient();
      const result = await client.callTool({ name: fixture.tool, arguments: fixture.args });
      expect(resultText(result)).toBe(fixture.output.text);
      expect(Boolean(result.isError)).toBe(fixture.output.isError);
      expect(replay.unused()).toEqual([]);
    });
  }
});

describe("replay transport", () => {
  test("an unrecorded request fails loudly instead of reaching the network", async () => {
    setTransportProvider(replayProvider([]).provider);
    const client = await connectToolsClient();
    const result = await client.callTool({ name: "get_latest_block", arguments: { network: "base" } });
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
    const result = await client.callTool({ name: "get_latest_block", arguments: { network: "base" } });
    expect(takeBlockedHosts()).toEqual(["base-mainnet.example.invalid"]);
    const recorded = recorder.scrub(JSON.stringify({ calls: recorder.calls, text: resultText(result) }));
    expect(recorded).not.toContain("SECRETKEY123");
    expect(recorded).toContain(RPC_URL_PLACEHOLDER);
  });
});
