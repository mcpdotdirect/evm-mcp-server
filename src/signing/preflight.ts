import { spawn } from "node:child_process";
import type { Address, Hex } from "viem";
import { onchainText } from "../core/output.js";

/**
 * The preflight: an optional local command, named in the policy file, that looks at a transaction
 * after the policy has allowed it and before any spend is reserved.
 *
 * It is off unless the policy file sets `preflight`. The server starts the command itself, from an
 * argument list and never through a shell, writes one JSON object to its stdin and reads one from
 * its stdout. The server makes no network call here: whatever the command consults is the choice
 * of the person who configured it. The answer can only make a send stricter. `allow` changes
 * nothing, `warn` raises the policy's `hook-warning` flag, and `block` refuses the send. Anything
 * else (the command cannot start, exits with a non-zero code, runs out of time, or prints too much
 * or something that is not an answer) counts as the `onError` the policy file must choose.
 *
 * `submit` runs it in both rounds of a confirmation, so it runs twice for one confirmed send.
 */

/** What a preflight is shown, and nothing more: no key, no signature, no request metadata. */
export interface PreflightTransaction {
  chain_id: number;
  to: Address;
  /** Native currency in wei, as a decimal string. */
  value: string;
  data: Hex;
}

/** The `preflight` block of a policy file. */
export interface PreflightConfig {
  /** The program and its arguments. It is started as given, without a shell. */
  command: string[];
  /** What a failure of the command counts as. */
  onError: "warn" | "block";
}

export type PreflightResult = { decision: "allow" } | { decision: "warn" | "block"; reason: string };

export type Preflight = (transaction: PreflightTransaction) => Promise<PreflightResult>;

/** How long the command may take before it is stopped. */
export const PREFLIGHT_TIMEOUT_MS = 10_000;
/** The most the command may print on stdout. */
export const PREFLIGHT_MAX_OUTPUT_BYTES = 16 * 1024;
/** The most of the command's reason that is shown. */
const MAX_REASON = 200;

/**
 * The only environment variables the command inherits. The server's own environment can hold the
 * signing key, a mnemonic and RPC URLs with keys in them, and none of that is the command's to see.
 */
const PASSED_ENV = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TZ", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
]);

function commandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Names are compared in upper case: Windows spells some of them Path and SystemRoot.
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => value !== undefined && PASSED_ENV.has(name.toUpperCase())));
}

/** The command's stdout as an answer, or undefined when it is not one. */
function parseAnswer(output: string): PreflightResult | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { decision, reason } = parsed as Record<string, unknown>;
  if (typeof reason !== "string") return undefined;
  if (decision === "allow") return { decision };
  if (decision !== "warn" && decision !== "block") return undefined;
  // The reason is text from outside the server, shown to the person and returned to the assistant.
  const shown = onchainText(reason, MAX_REASON) || "it gave no reason";
  return { decision, reason: decision === "warn" ? `The preflight command warns: ${shown}` : `The preflight command blocked this transaction: ${shown}` };
}

export interface CommandLimits {
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** The environment the command's own is taken from. */
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

/**
 * Runs the configured command for one transaction and returns its answer. It never rejects: every
 * failure becomes the configured `onError` decision, with a reason that says what went wrong and
 * quotes nothing the command printed.
 */
export function runCommand(config: PreflightConfig, transaction: PreflightTransaction, limits: CommandLimits = {}): Promise<PreflightResult> {
  const timeoutMs = limits.timeoutMs ?? PREFLIGHT_TIMEOUT_MS;
  const maxOutputBytes = limits.maxOutputBytes ?? PREFLIGHT_MAX_OUTPUT_BYTES;
  const log = limits.log ?? ((line: string) => console.error(line));
  const [program, ...args] = config.command as [string, ...string[]];
  // Written field by field, so nothing else a caller's object carries can reach the command.
  const input = JSON.stringify({ chain_id: transaction.chain_id, to: transaction.to, value: transaction.value, data: transaction.data });

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (result: PreflightResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const failed = (what: string) => {
      if (settled) return;
      log(`Preflight: the command ${what}; treated as ${config.onError}`);
      settle({ decision: config.onError, reason: `The preflight command ${what}, so the transaction could not be checked` });
    };

    let child: ReturnType<typeof spawn>;
    try {
      // No shell: the program is started directly and each argument reaches it as written.
      // Outside Windows it leads its own process group, so stop() can end what it started too.
      child = spawn(program, args, { shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"], env: commandEnv(limits.env ?? process.env) });
    } catch {
      failed("could not be started");
      return;
    }
    /** Ends a command that is still running, with the rest of its process group (on Windows, the command only). */
    const stop = (what: string) => {
      failed(what);
      child.stdout?.destroy();
      if (process.platform !== "win32" && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // The group is gone, or may not be signalled.
        }
      }
      child.kill("SIGKILL");
    };
    timer = setTimeout(() => stop(`did not answer within ${Math.ceil(timeoutMs / 1000)} seconds`), timeoutMs);

    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutputBytes) stop("printed more than an answer needs");
      else chunks.push(chunk);
    });
    // Also raised when a kill is refused, so it must not try to stop the command again.
    child.on("error", () => failed("could not be started"));
    child.on("close", (code) => {
      if (code !== 0) return failed("exited with an error");
      const answer = parseAnswer(Buffer.concat(chunks).toString("utf8"));
      if (answer) settle(answer);
      else failed("did not print a decision of allow, warn or block with a reason");
    });
    // A command that exits without reading its input closes the pipe; its exit code is what counts.
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
  });
}

let override: Preflight | undefined;

/** Runs the preflight for one transaction: the configured command, or nothing when none is configured. */
export function preflight(config: PreflightConfig | undefined, transaction: PreflightTransaction): Promise<PreflightResult> {
  if (override) return override(transaction);
  if (!config) return Promise.resolve({ decision: "allow" });
  return runCommand(config, transaction);
}

/** Replaces the preflight, or restores the configured one. For tests. */
export function setPreflight(implementation?: Preflight): void {
  override = implementation;
}
