/**
 * Opt-in gate for the tools that use the configured private key to sign or send.
 *
 * Signing is off unless the operator sets EVM_MCP_ENABLE_SIGNING=1 (or "true").
 * The gated tools stay registered so an agent can tell the user which flag to set,
 * but they refuse to run until the flag is present.
 */
export const SIGNING_FLAG = "EVM_MCP_ENABLE_SIGNING";

export const SIGNING_TOOLS = [
  "write_contract",
  "transfer_native",
  "transfer_erc20",
  "approve_token_spending",
  "sign_message",
  "sign_typed_data",
] as const;

export type SigningTool = (typeof SIGNING_TOOLS)[number];

export function isSigningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[SIGNING_FLAG]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/**
 * Service-layer backstop for the same gate. The tool handlers check isSigningEnabled() first
 * and return a friendly error; this throws inside the helpers that hand out the private key or
 * sign with it, so a new tool or refactor that forgets the handler check still cannot sign.
 */
export function assertSigningEnabled(): void {
  if (!isSigningEnabled()) {
    throw new Error(`Signing is disabled. Restart the server with ${SIGNING_FLAG}=1 to allow signing and sending.`);
  }
}
