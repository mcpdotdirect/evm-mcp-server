import { getSupportedChainCount, getSupportedNetworks, loadChainRegistry } from "../core/chains.js";
import { redactedMessage, validateRpcOverrides } from "../core/rpc.js";
import { setReviewPageProvider } from "../core/review-page.js";
import { setSigningInfo } from "../core/signing-info.js";
import { LEGACY_PROTOCOL_VERSION, MODERN_PROTOCOL_VERSION, SERVER_INFO } from "./protocol.js";
import { createReviewPageServer } from "./review-page.js";
import { configureSigning } from "../signing/startup.js";
import type { SignerConfig } from "../signing/signer.js";

/** True for EVM_REVIEW_PAGE set to 1, true, yes or on; anything else leaves the review page off. */
function reviewPageEnabled(): boolean {
  return /^(1|true|yes|on)$/i.test((process.env.EVM_REVIEW_PAGE ?? "").trim());
}

/**
 * Loads the chain registry, checks every EVM_RPC_<chainId> and the signer setting, so a broken
 * EVM_CHAINS_FILE, override or EVM_SIGNER stops the server with its next step, and logs what is
 * being served. Everything goes to stderr: stdout carries stdio JSON-RPC. Returns the signer
 * configuration, which is prepare-only unless a stdio server has EVM_SIGNER set.
 */
export function prepareStartup(transport: "stdio" | "HTTP"): SignerConfig {
  let signing: SignerConfig;
  try {
    loadChainRegistry();
    validateRpcOverrides();
    signing = configureSigning(transport);
    if (signing.mode === "signing") {
      setSigningInfo({ signer: signing.signer.backend, address: signing.signer.address(), policy: signing.policy.mode });
    }
  } catch (error) {
    console.error(`Failed to start: ${redactedMessage(error)}`);
    process.exit(1);
  }
  if (reviewPageEnabled()) {
    // The listener starts only when prepare first serves a page, and binds loopback with a random port.
    setReviewPageProvider(createReviewPageServer().publish);
    console.error("Review page: on (prepare can return a loopback page to sign in a browser wallet)");
  }
  console.error(`EVM MCP Server v${SERVER_INFO.version} on ${transport}`);
  console.error(`Protocol: MCP ${MODERN_PROTOCOL_VERSION}, and ${LEGACY_PROTOCOL_VERSION} for older clients`);
  console.error(`Supported chains: ${getSupportedChainCount()} (${getSupportedNetworks().length} names and aliases)`);
  return signing;
}
