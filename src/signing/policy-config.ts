import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isAddress, parseUnits, type Address } from "viem";
import { invalid } from "./invalid.js";
import { FLAGS, SCALE, presetPolicy, type Cap, type Flag, type FlagMode, type Policy, type PolicyMode } from "./policy.js";
import type { PreflightConfig } from "./preflight.js";

/**
 * Reads the signing policy from the environment and, when EVM_SIGNING_POLICY names one, a JSON
 * file. Every refusal says what is wrong and what to do, and never quotes a value: a setting
 * pasted into the wrong place could be a key.
 */

const PRESETS: readonly PolicyMode[] = ["strict", "standard", "off"];
const FILE_FIELDS = ["extends", "allow", "spenders", "caps", "confirm", "flags", "preflight"] as const;
/** What a file may still set when it starts from `off`, which checks nothing else. */
const OFF_FIELDS = ["extends", "confirm"];
const MAX_FILE_BYTES = 64 * 1024;
const MAX_ADDRESSES = 1000;
const MAX_COMMAND_PARTS = 32;
const MAX_COMMAND_PART_LENGTH = 1024;
const PREFLIGHT_EXAMPLE = '"preflight": {"command": ["/usr/local/bin/check-transaction", "--strict"], "onError": "block"}';
const CAPS_EXAMPLE = "ETH:0.05/0.2,USDC:100/500";

/** A name that is safe to show back: short and made of plain characters, so it cannot be a pasted secret. */
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,30}$/;
const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9.$_-]{0,15}$/;
const AMOUNT = /^\d{1,30}(\.\d{1,18})?$/;

const named = (name: string, fallback: string): string => (SAFE_NAME.test(name) ? `"${name}"` : fallback);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function readPolicyFile(path: string, readFile: (path: string) => string): Json {
  let text: string;
  try {
    text = readFile(path);
  } catch {
    throw invalid("The policy file named in EVM_SIGNING_POLICY could not be read", "Check that the path exists and the server can read it, or set EVM_SIGNING_POLICY to strict, standard or off");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) {
    throw invalid("The policy file is too large (over 64 KiB)", "Keep only the allowlist, caps and flags in it");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid("The policy file is not valid JSON", "Check it with a JSON validator: quotes around names and text, commas between entries, no comments");
  }
  if (!isObject(parsed)) {
    throw invalid("The policy file must be one JSON object", 'Start it with { and name the fields you set, such as {"extends": "strict"}');
  }
  return parsed;
}

function parseAddresses(value: unknown, field: string): Address[] {
  if (!Array.isArray(value)) throw invalid(`${field} in the policy file must be a list of addresses`, `Write it as a list, such as "${field}": ["0x..."]`);
  if (value.length === 0) {
    // Outside strict an empty list would mean "no restriction", the opposite of what writing one suggests.
    throw invalid(`${field} in the policy file is empty`, `List at least one address, or remove "${field}" to use the preset's rule`);
  }
  if (value.length > MAX_ADDRESSES) throw invalid(`${field} in the policy file has more than ${MAX_ADDRESSES} addresses`, "Keep the list short enough to review");
  const out = new Set<Address>();
  for (const entry of value) {
    if (typeof entry !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(entry) || !isAddress(entry)) {
      throw invalid(`An entry in ${field} is not a valid 0x address`, "Use full 0x addresses, not ENS names; a mixed-case address must have the right checksum");
    }
    out.add(entry.toLowerCase() as Address);
  }
  return [...out];
}

/** A cap amount as 18-decimal units. Only quoted decimal strings are exact; a JSON number would round. */
function parseAmount(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !AMOUNT.test(value)) return undefined;
  const amount = parseUnits(value, SCALE);
  return amount > 0n ? amount : undefined;
}

/** `<chainId>:<address>` for a token the server does not list, or a symbol. Returns the key to store. */
function capKey(raw: string): string | undefined {
  if (SYMBOL.test(raw)) return raw;
  const match = /^(\d{1,10}):(0x[0-9a-fA-F]{40})$/.exec(raw);
  if (!match || !isAddress(match[2]!)) return undefined;
  const chainId = Number(match[1]);
  if (!Number.isSafeInteger(chainId) || chainId < 1 || String(chainId) !== match[1]) return undefined;
  return `${chainId}:${match[2]!.toLowerCase()}`;
}

function parseFileCaps(value: unknown): Record<string, Cap> {
  if (!isObject(value)) throw invalid("caps in the policy file must be an object", 'Write it as "caps": {"ETH": {"perTx": "0.05", "per24h": "0.2"}}');
  const caps: Record<string, Cap> = {};
  for (const [name, entry] of Object.entries(value)) {
    const key = capKey(name);
    if (key === undefined) {
      throw invalid("A cap in the policy file has a name that is not a symbol or chain:address", "Name a cap by symbol, such as ETH or USDC, or by <chain id>:<token address> for a token the server does not list");
    }
    if (Object.hasOwn(caps, key)) throw invalid(`The policy file lists the ${key} cap twice`, "Keep one entry for it");
    if (!isObject(entry)) throw invalid(`The ${key} cap must be an object with perTx and per24h`, 'Write it as {"perTx": "0.05", "per24h": "0.2"}');
    for (const field of Object.keys(entry)) {
      if (field !== "perTx" && field !== "per24h") {
        throw invalid(`The ${key} cap has ${named(field, "an unknown field")}, which is not used`, "A cap has only perTx and per24h");
      }
    }
    const perTx = parseAmount(entry.perTx);
    const per24h = parseAmount(entry.per24h);
    if (perTx === undefined) throw invalid(`The ${key} cap's perTx is not a positive amount with at most 18 decimals`, 'Write the amount as a string in quotes, such as "0.05"');
    if (per24h === undefined) throw invalid(`The ${key} cap's per24h is not a positive amount with at most 18 decimals`, 'Write the amount as a string in quotes, such as "0.2"');
    if (perTx > per24h) throw invalid(`The ${key} cap allows more per transaction than per 24 hours`, "Make perTx no larger than per24h");
    caps[key] = { perTx, per24h };
  }
  return caps;
}

/** EVM_SIGNING_CAPS: `SYMBOL:perTx/per24h`, comma separated. Symbols only: a token by address needs a policy file. */
function parseEnvCaps(value: string | undefined): Record<string, Cap> {
  const text = value?.trim();
  if (!text) return {};
  const shape = invalid("EVM_SIGNING_CAPS has an entry that is not like SYMBOL:perTx/per24h", `Write it like EVM_SIGNING_CAPS=${CAPS_EXAMPLE}, with positive amounts and the per-transaction cap no larger than the 24-hour one`);
  const caps: Record<string, Cap> = {};
  for (const part of text.split(",")) {
    const match = /^\s*([A-Za-z0-9][A-Za-z0-9.$_-]{0,15}):(\d{1,30}(?:\.\d{1,18})?)\/(\d{1,30}(?:\.\d{1,18})?)\s*$/.exec(part);
    if (!match) throw shape;
    const [, symbol, rawPerTx, rawPer24h] = match as unknown as [string, string, string, string];
    const perTx = parseAmount(rawPerTx);
    const per24h = parseAmount(rawPer24h);
    if (perTx === undefined || per24h === undefined || perTx > per24h) throw shape;
    if (Object.hasOwn(caps, symbol)) throw invalid(`EVM_SIGNING_CAPS lists ${symbol} twice`, "Keep one entry for it");
    caps[symbol] = { perTx, per24h };
  }
  return caps;
}

function parseConfirm(value: unknown, source: string, example: string): "always" | "never" | undefined {
  if (value === undefined) return undefined;
  if (value === "always" || value === "never") return value;
  throw invalid(`${source} must be never or always`, example);
}

function parseFlags(value: unknown): Partial<Record<Flag, FlagMode>> {
  if (!isObject(value)) throw invalid("flags in the policy file must be an object", 'Write it as "flags": {"unlimited-approval": "warn"}');
  const flags: Partial<Record<Flag, FlagMode>> = {};
  for (const [name, mode] of Object.entries(value)) {
    if (!(FLAGS as readonly string[]).includes(name)) {
      throw invalid(`The policy file sets ${named(name, "an unknown flag")}, which is not a flag`, `The flags are ${FLAGS.join(", ")}`);
    }
    if (mode !== "stop" && mode !== "warn") throw invalid(`The flag ${name} must be stop or warn`, "Use stop to refuse the send, or warn to show it in the confirmation");
    flags[name as Flag] = mode;
  }
  return flags;
}

/**
 * The `preflight` block: one local command as a list of the program and its arguments, and what a
 * failure of it counts as. The list is never joined into a line for a shell, so there is no string
 * form, and `onError` has no default: whether a broken check stops a send is for the person to say.
 */
function parsePreflight(value: unknown, platform: NodeJS.Platform): PreflightConfig {
  if (!isObject(value)) throw invalid("preflight in the policy file must be an object", `Write it as ${PREFLIGHT_EXAMPLE}`);
  // Named on its own, so a file written with this spelling says what to change.
  if (Object.hasOwn(value, "on_error")) {
    throw invalid('preflight in the policy file has "on_error", which is spelled "onError"', 'Rename "on_error" to "onError"; its value stays the same');
  }
  for (const field of Object.keys(value)) {
    if (field !== "command" && field !== "onError") {
      throw invalid(`preflight in the policy file has ${named(field, "an unknown field")}, which is not used`, "preflight has only command and onError");
    }
  }
  const { command, onError } = value;
  if (!Array.isArray(command) || command.length === 0) {
    throw invalid("command in preflight must be a list of the program and its arguments", `Write each part as its own entry, as in ${PREFLIGHT_EXAMPLE}; a single command line is not accepted, because no shell runs it`);
  }
  if (command.length > MAX_COMMAND_PARTS) throw invalid(`command in preflight has more than ${MAX_COMMAND_PARTS} parts`, "Put the rest in a script and name the script");
  for (const part of command) {
    if (typeof part !== "string" || part.length > MAX_COMMAND_PART_LENGTH || part.includes("\0")) {
      throw invalid("A part of command in preflight is not a short piece of text", "Write the program and each argument as a string");
    }
  }
  const program = command[0] as string;
  // A bare name is looked up on PATH; a path must be absolute, for the same reason the policy file's own path must be.
  if (program === "" || (/[\\/]/.test(program) && !isAbsolute(program))) {
    throw invalid("The program in preflight's command is not a name or an absolute path", "Start command with the program's absolute path, or with its name when it is on PATH; a relative path would depend on where the server was started");
  }
  if (platform === "win32" && /\.(cmd|bat)$/i.test(program)) {
    throw invalid("The program in preflight's command is a batch file, which Windows runs through a shell", "Name the program that runs your script, such as node.exe, and pass the script as an argument");
  }
  if (onError === undefined) {
    throw invalid("preflight in the policy file has no onError", 'Set "onError" to "block" to refuse a send when the command fails or runs out of time, or to "warn" to treat that as a warning');
  }
  if (onError !== "warn" && onError !== "block") throw invalid("onError in preflight must be warn or block", 'Set it to "block" or "warn"');
  return { command: [...(command as string[])], onError };
}

const OFF_NOTICE =
  "The signing policy is off (EVM_SIGNING_POLICY=off). This server will sign whatever the agent asks, with no limits and no allowlist, and without asking you to confirm unless you ask for it with a policy file or EVM_SIGNING_CONFIRM=always. Use it only with a throwaway key that holds money you can afford to lose.";

/**
 * The policy for this server: a preset, or a file that starts from one, plus the caps and
 * confirmation settings in the environment. Nothing loosens a strict policy. Throws a
 * SIGNER_CONFIG_INVALID error when something cannot be used.
 */
export function loadPolicy(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
  platform: NodeJS.Platform = process.platform,
): Policy {
  const setting = env.EVM_SIGNING_POLICY?.trim() ?? "";
  let file: Json | undefined;
  let start: PolicyMode = "standard";
  if (setting === "") {
    // standard, from the preset
  } else if ((PRESETS as readonly string[]).includes(setting)) {
    start = setting as PolicyMode;
  } else if (isAbsolute(setting)) {
    file = readPolicyFile(setting, readFile);
  } else {
    throw invalid("EVM_SIGNING_POLICY is not strict, standard, off or an absolute path to a policy file", "Set it to strict, standard or off, or to an absolute path (one that starts with /) of a JSON policy file; a relative path would depend on where the server was started");
  }

  if (file) {
    for (const field of Object.keys(file)) {
      if (!(FILE_FIELDS as readonly string[]).includes(field)) {
        throw invalid(`The policy file has ${named(field, "an unknown field")}, which is not used`, `The fields are ${FILE_FIELDS.join(", ")}`);
      }
    }
    if (Object.hasOwn(file, "extends")) {
      if (typeof file.extends !== "string" || !(PRESETS as readonly string[]).includes(file.extends)) {
        throw invalid("extends in the policy file is not a preset", "Set it to strict, standard or off, or leave it out to start from standard");
      }
      start = file.extends as PolicyMode;
    }
  }

  const policy = presetPolicy(start);
  const fromFile = file ?? {};
  if (start === "off") {
    for (const field of Object.keys(fromFile)) {
      if (!OFF_FIELDS.includes(field)) {
        throw invalid(`A policy file that extends off cannot set ${field}, because off checks nothing`, "Extend standard or strict to use allowlists, caps and flags, or remove the field");
      }
    }
    if (env.EVM_SIGNING_CAPS?.trim()) {
      throw invalid("EVM_SIGNING_CAPS is set but the policy is off, which checks no caps", "Remove EVM_SIGNING_CAPS, or choose standard or strict");
    }
  }

  if (Object.hasOwn(fromFile, "allow")) policy.allow = parseAddresses(fromFile.allow, "allow");
  if (Object.hasOwn(fromFile, "spenders")) policy.spenders = parseAddresses(fromFile.spenders, "spenders");

  const fileCaps = Object.hasOwn(fromFile, "caps") ? parseFileCaps(fromFile.caps) : {};
  const envCaps = parseEnvCaps(env.EVM_SIGNING_CAPS);
  for (const key of Object.keys(envCaps)) {
    if (Object.hasOwn(fileCaps, key)) {
      throw invalid(`The ${key} cap is set in both EVM_SIGNING_CAPS and the policy file`, "Set it in one place");
    }
  }
  policy.caps = { ...fileCaps, ...envCaps };

  if (Object.hasOwn(fromFile, "flags")) {
    const flags = parseFlags(fromFile.flags);
    if (start === "strict") {
      for (const [flag, mode] of Object.entries(flags)) {
        if (mode === "warn") throw invalid(`A strict policy stops on every flag, so ${flag} cannot be set to warn`, "Extend standard to choose which flags stop, or set it to stop");
      }
    }
    Object.assign(policy.flags, flags);
  }

  const fileConfirm = parseConfirm(fromFile.confirm, "confirm in the policy file", 'Set it to "always" or "never"');
  const envConfirm = parseConfirm(env.EVM_SIGNING_CONFIRM?.trim() || undefined, "EVM_SIGNING_CONFIRM", "Set it to never or always, or remove it");
  if (fileConfirm && envConfirm && fileConfirm !== envConfirm) {
    throw invalid("EVM_SIGNING_CONFIRM and confirm in the policy file disagree", "Set it in one place");
  }
  const confirm = fileConfirm ?? envConfirm;
  if (confirm === "never" && start === "strict") {
    throw invalid("A strict policy always asks for confirmation, so confirm cannot be never", "Extend standard to turn confirmation off, or remove the setting");
  }
  if (confirm) policy.confirm = confirm;

  if (Object.hasOwn(fromFile, "preflight")) policy.preflight = parsePreflight(fromFile.preflight, platform);

  if (start === "off") policy.notice = OFF_NOTICE;
  return policy;
}

/** Where the spend ledger lives: a private folder in the home directory, or an absolute EVM_SIGNING_LEDGER. */
export function ledgerPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const setting = env.EVM_SIGNING_LEDGER?.trim();
  if (!setting) return join(home, ".evm-mcp-server", "ledger.jsonl");
  if (!isAbsolute(setting)) {
    throw invalid("EVM_SIGNING_LEDGER is not an absolute path", "Use an absolute path (one that starts with /), or remove it to use the default in the home folder");
  }
  return setting;
}
