/** A fake Sourcify for tests: verified contracts by address on Base, anything else not verified. */
import type { Abi } from "viem";
import { setExplorerFetch } from "../../src/core/explorers.js";

/** Sourcify answers for the verified contracts; anything else is not verified. */
export function fakeExplorer(verified: Record<string, { abi: Abi; implementations?: string[] }>, options: { down?: boolean } = {}) {
  setExplorerFetch(async (url) => {
    if (options.down) return new Response("busy", { status: 503 });
    const address = url.split("/contract/8453/")[1]?.split("?")[0]?.toLowerCase();
    const entry = address ? verified[address] : undefined;
    if (!entry) return new Response("{}", { status: 404 });
    return Response.json({
      match: "exact_match", abi: entry.abi, compilation: { name: "Vault" }, sources: {},
      proxyResolution: entry.implementations ? { isProxy: true, proxyType: "EIP1967Proxy", implementations: entry.implementations } : { isProxy: false },
    });
  });
}
