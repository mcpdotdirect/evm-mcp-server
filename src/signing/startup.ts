import { loadSignerConfig, type SignerConfig } from "./signer.js";

/**
 * Decides whether this server can sign, and says so on stderr (stdout carries stdio JSON-RPC).
 * Signing exists only over stdio, so HTTP ignores EVM_SIGNER without reading any key. Throws when
 * the configuration is refused; the caller stops the server with the message.
 */
export function configureSigning(
  transport: "stdio" | "HTTP",
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => console.error(line),
): SignerConfig {
  if (transport === "HTTP") {
    if (env.EVM_SIGNER?.trim()) log("EVM_SIGNER is set but HTTP mode never signs, so it is ignored. Run the server over stdio to sign.");
    return { mode: "prepare-only", notices: [] };
  }
  const config = loadSignerConfig(env);
  for (const notice of config.notices) log(notice);
  if (config.mode === "signing") {
    log(`Signer: ${config.signer.backend}, account ${config.signer.address()}`);
    log(`Signing policy: ${config.policy.mode}${config.policy.mode !== "off" && config.policy.confirm === "never" ? ", confirmation off" : ""}`);
    log(`Spend ledger: ${config.ledgerPath}`);
    // The command line is not logged: an argument could be a secret.
    if (config.policy.preflight) log(`Preflight command: on, and a failure of it ${config.policy.preflight.onError === "block" ? "blocks the send" : "counts as a warning"}`);
  }
  return config;
}
