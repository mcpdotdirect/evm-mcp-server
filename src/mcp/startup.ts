import { getSupportedChainCount, getSupportedNetworks, loadChainRegistry } from "../core/chains.js";
import { redactedMessage, validateRpcOverrides } from "../core/rpc.js";
import { LEGACY_PROTOCOL_VERSION, MODERN_PROTOCOL_VERSION, SERVER_INFO } from "./protocol.js";

/**
 * Loads the chain registry and checks every EVM_RPC_<chainId>, so a broken EVM_CHAINS_FILE or
 * override stops the server with its next step, and logs what is being served. Everything goes
 * to stderr: stdout carries stdio JSON-RPC.
 */
export function prepareStartup(transport: string): void {
  try {
    loadChainRegistry();
    validateRpcOverrides();
  } catch (error) {
    console.error(`Failed to start: ${redactedMessage(error)}`);
    process.exit(1);
  }
  console.error(`EVM MCP Server v${SERVER_INFO.version} on ${transport}`);
  console.error(`Protocol: MCP ${MODERN_PROTOCOL_VERSION}, and ${LEGACY_PROTOCOL_VERSION} for older clients`);
  console.error(`Supported chains: ${getSupportedChainCount()} (${getSupportedNetworks().length} names and aliases)`);
}
