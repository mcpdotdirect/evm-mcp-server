/**
 * evm-cli wallet: creates and imports keystores the keystore signer opens, stores their passwords in
 * the OS keychain and prints the MCP client config. Keys and passwords are only typed at a hidden
 * prompt or read from EVM_PRIVATE_KEY / EVM_MNEMONIC, and nothing here ever prints a key or a password.
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import packageInfo from "../../package.json" with { type: "json" };
import { EvmError } from "../core/errors.js";
import { invalid } from "../signing/invalid.js";
import { osKeychain, type Keychain } from "../signing/keychain.js";
import { decryptKeystore, encryptKeystore, MAX_KEYSTORE_BYTES, parseKeystore, STANDARD_SCRYPT } from "../signing/keystore.js";
import { readSmallFile } from "../signing/keystore-signer.js";
import { envPrivateKey } from "../signing/signer.js";

export interface WalletIo {
  out(text: string): void;
  err(text: string): void;
}

export interface WalletDeps {
  env: NodeJS.ProcessEnv;
  /** The home folder the default keystore folder sits in. */
  home: string;
  keychain: () => Keychain;
  /** Asks `question` and returns what was typed, without echoing it. Throws off a terminal. */
  secret: (question: string) => Promise<string>;
  /** scrypt cost for new keystores; tests lower it. */
  scrypt?: { n: number; r: number; p: number };
}

export const WALLET_USAGE = `Usage:
  evm-cli wallet create [--dir <folder>]          Make a new key in a keystore and store its password
  evm-cli wallet import [--dir <folder>]          Type a private key and move it into a keystore
  evm-cli wallet import --from-env [--dir <folder>]
                                                  Move EVM_PRIVATE_KEY, or EVM_MNEMONIC at
                                                  EVM_ACCOUNT_INDEX, into a keystore
  evm-cli wallet import --keystore <file>         Store the password of an existing keystore
  evm-cli wallet list [--dir <folder>]            List keystores and whether their password is stored
  evm-cli wallet address --keystore <file>        Print a keystore's address

Keystores go to ~/.evm-mcp-server/keystores unless --dir names another folder. The password is
asked at a hidden prompt and stored in the OS keychain (service evm-mcp-server, account the
address), and the MCP client config for the keystore signer is printed on stdout. Nothing prints
a private key or a password.
`;

const MIN_PASSWORD_LENGTH = 8;

class UsageError extends Error {}

/** A refusal with the next step, printed as `Error: <detail>. <next>`. */
const refuse = (detail: string, next: string) => invalid(detail, next);

interface Flags {
  dir?: string;
  keystore?: string;
  fromEnv: boolean;
}

function parseFlags(args: readonly string[], allowed: ReadonlyArray<keyof Flags>): Flags {
  const flags: Flags = { fromEnv: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--from-env" && allowed.includes("fromEnv")) {
      flags.fromEnv = true;
      continue;
    }
    const name = arg === "--dir" ? "dir" : arg === "--keystore" ? "keystore" : undefined;
    // The argument is not quoted: a key pasted onto the command line by mistake must not be echoed.
    if (name === undefined || !allowed.includes(name)) throw new UsageError("That command takes no such argument");
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
    // A key pasted where a path belongs would otherwise be echoed back in path errors and listings.
    if (/[0-9a-f]{64}/i.test(value)) throw new UsageError(`${arg} takes a path, not a key`);
    flags[name] = value;
  }
  return flags;
}

const keystoreFolder = (flags: Flags, deps: WalletDeps) =>
  flags.dir !== undefined ? resolve(flags.dir) : join(deps.home, ".evm-mcp-server", "keystores");

/** The MCP client config that runs this version of the server with the keystore signer. */
function clientConfig(path: string, address: Address | undefined): string {
  const env: Record<string, string> = { EVM_SIGNER: "keystore", EVM_KEYSTORE_FILE: path };
  if (address !== undefined) env.EVM_SIGNER_ADDRESS = address;
  const config = {
    mcpServers: {
      "evm-mcp-server": { command: "npx", args: ["-y", `@mcpdotdirect/evm-mcp-server@${packageInfo.version}`], env },
    },
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

const CONFIG_NOTE =
  "Add this to your MCP client config. Under the standard policy nothing is sent until EVM_SIGNING_CAPS (such as ETH:0.05/0.2) caps the asset.\n";

/** Asks for a new password twice. */
async function newPassword(deps: WalletDeps): Promise<string> {
  const password = await deps.secret("New keystore password: ");
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw refuse(`The password must be at least ${MIN_PASSWORD_LENGTH} characters`, "Run the command again with a longer password");
  }
  if ((await deps.secret("Repeat the password: ")) !== password) {
    throw refuse("The passwords do not match", "Run the command again and type the same password twice");
  }
  return password;
}

/** A typed private key, checked without ever quoting it. */
function typedKey(text: string): Hex {
  const trimmed = text.trim();
  if (!/^(0x)?[0-9a-f]{64}$/i.test(trimmed)) {
    throw refuse("That is not a 32-byte hex private key", "Type the key as 64 hex characters, with or without 0x");
  }
  const key: Hex = `0x${trimmed.replace(/^0x/i, "").toLowerCase()}`;
  try {
    privateKeyToAddress(key);
  } catch {
    throw refuse("That is not a valid secp256k1 private key", "Type a key a wallet generated, not zero or a made-up value");
  }
  return key;
}

interface Target {
  key: Hex;
  address: Address;
  folder: string;
  path: string;
}

const alreadyExists = (path: string) =>
  refuse(`A keystore for this account already exists at ${path}`, "Use that keystore, or remove it first if you mean to replace it");
/** Refuses before any password is asked for when the keychain already holds one for `address`. */
function keychainFree(keychain: Keychain, address: Address): void {
  if (keychain.get(address) !== null) throw keychainTaken(address);
}
const keychainTaken = (address: Address) =>
  refuse(
    `The OS keychain already holds a password for ${address}, and it may open another keystore for that account`,
    "Use that keystore with evm-cli wallet import --keystore <file>, or remove the keychain entry first",
  );
const notWritable = (folder: string) =>
  refuse(`The keystore cannot be written to ${folder}`, "Check that it is a folder you can write to, or pass --dir");

/**
 * Where `key` will be written, checked before any password is asked for: an existing keystore for
 * the account, or a folder path that is not a folder, is refused here. `wx` still guards the write.
 */
function target(key: Hex, folder: string): Target {
  const address = privateKeyToAddress(key);
  const path = join(folder, `${address}.json`);
  if (existsSync(path)) throw alreadyExists(path);
  if (existsSync(folder) && !statSync(folder).isDirectory()) throw notWritable(folder);
  return { key, address, folder, path };
}

/**
 * Writes the keystore and then stores `password` in the keychain. The file is created with `wx`,
 * so an existing keystore for the account is never overwritten, and removed again if the write
 * fails part way, so a retry is not refused.
 */
function writeKeystore({ key, address, folder, path }: Target, password: string, keychain: Keychain, deps: WalletDeps, io: WalletIo): string {
  const text = encryptKeystore(key, password, deps.scrypt ?? STANDARD_SCRYPT);
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  } catch {
    throw notWritable(folder);
  }
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw alreadyExists(path);
    throw notWritable(folder);
  }
  try {
    writeFileSync(fd, text);
    closeSync(fd);
  } catch {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
    rmSync(path, { force: true });
    throw notWritable(folder);
  }
  try {
    keychain.set(address, password);
  } catch (error) {
    const reason = error instanceof EvmError ? error.detail : "The password could not be stored in the OS keychain";
    throw refuse(`${reason}; the keystore was written to ${path}`, `Store its password later with evm-cli wallet import --keystore ${path}`);
  }
  io.err(`Keystore for ${address} written to ${path}\nIts password is stored in the OS keychain.\n${CONFIG_NOTE}`);
  return path;
}

async function create(args: readonly string[], io: WalletIo, deps: WalletDeps): Promise<number> {
  const flags = parseFlags(args, ["dir"]);
  const keychain = deps.keychain();
  const where = target(generatePrivateKey(), keystoreFolder(flags, deps));
  keychainFree(keychain, where.address);
  const password = await newPassword(deps);
  const path = writeKeystore(where, password, keychain, deps, io);
  io.out(clientConfig(path, undefined));
  return 0;
}

/** A keystore file named on the command line, read with the signer's own limits and parsed. */
function readKeystoreFile(raw: string): { path: string; text: string; address: Address | undefined } {
  const path = resolve(raw);
  const file = readSmallFile(path, MAX_KEYSTORE_BYTES);
  if (file === "missing") throw refuse(`No file exists at ${path}`, "Check the path to the keystore file");
  if (file === "not-a-file") throw refuse(`${path} is not a regular file`, "Name the keystore file itself");
  if (file === "too-large") throw refuse(`${path} is too large to be a keystore`, "Name the keystore file itself");
  if (file === "unreadable") throw refuse(`${path} cannot be read`, "Check that you can read the file");
  const text = file.bytes.toString("utf8");
  return { path, text, address: parseKeystore(text).address };
}

async function importKeystore(raw: string, io: WalletIo, deps: WalletDeps): Promise<number> {
  const { path, text, address: recorded } = readKeystoreFile(raw);
  const keychain = deps.keychain();
  const password = await deps.secret("Keystore password: ");
  const { address } = decryptKeystore(text, password);
  // Passwords are stored by address, so a different one already stored would be replaced.
  const stored = keychain.get(address);
  if (stored !== null && stored !== password) throw keychainTaken(address);
  if (stored === null) keychain.set(address, password);
  const named = recorded !== undefined;
  io.err(`The password for ${address} is stored in the OS keychain.\n${CONFIG_NOTE}`);
  io.out(clientConfig(path, named ? undefined : address));
  return 0;
}

async function importKey(args: readonly string[], io: WalletIo, deps: WalletDeps): Promise<number> {
  const flags = parseFlags(args, ["dir", "keystore", "fromEnv"]);
  if (flags.keystore !== undefined) {
    if (flags.dir !== undefined || flags.fromEnv) throw new UsageError("--keystore takes no other option");
    return importKeystore(flags.keystore, io, deps);
  }
  let key: Hex;
  let keychain: Keychain;
  if (flags.fromEnv) {
    key = envPrivateKey(deps.env);
    keychain = deps.keychain();
  } else {
    keychain = deps.keychain();
    key = typedKey(await deps.secret("Private key (hidden): "));
  }
  const where = target(key, keystoreFolder(flags, deps));
  keychainFree(keychain, where.address);
  const password = await newPassword(deps);
  const path = writeKeystore(where, password, keychain, deps, io);
  if (flags.fromEnv) {
    io.err("Remove EVM_PRIVATE_KEY or EVM_MNEMONIC from the client config once the new config works.\n");
  }
  io.out(clientConfig(path, undefined));
  return 0;
}

function list(args: readonly string[], io: WalletIo, deps: WalletDeps): number {
  const folder = keystoreFolder(parseFlags(args, ["dir"]), deps);
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw refuse(`${folder} cannot be read as a folder of keystores`, "Pass --dir with a folder you can read");
    }
    names = [];
  }
  if (names.length === 0) {
    io.out(`No keystores in ${folder}. evm-cli wallet create makes one.\n`);
    return 0;
  }
  let keychain: Keychain | undefined;
  try {
    keychain = deps.keychain();
  } catch {
    keychain = undefined;
  }
  for (const name of names) {
    const path = join(folder, name);
    let address: Address | undefined;
    try {
      address = readKeystoreFile(path).address;
    } catch {
      io.out(`(not a keystore)  ${path}\n`);
      continue;
    }
    let status = "keychain unavailable";
    if (address === undefined) status = "no address field";
    else if (keychain !== undefined) {
      try {
        status = keychain.get(address) !== null ? "password in keychain" : "no keychain entry";
      } catch {
        status = "keychain unreadable";
      }
    }
    io.out(`${address ?? "(unknown address)"}  ${path}  ${status}\n`);
  }
  return 0;
}

function address(args: readonly string[], io: WalletIo): number {
  const flags = parseFlags(args, ["keystore"]);
  if (flags.keystore === undefined) throw new UsageError("evm-cli wallet address needs --keystore <file>");
  const { address: recorded } = readKeystoreFile(flags.keystore);
  if (recorded === undefined) {
    throw refuse("The keystore file has no address field", "Its address is only known once it is opened: evm-cli wallet import --keystore <file> prints it");
  }
  io.out(`${recorded}\n`);
  return 0;
}

/**
 * Runs `evm-cli wallet <subcommand>`. Returns 0 on success, 1 for a refusal and 2 for a wrong
 * command line. Refusals are fixed text plus paths and addresses, never a key or a password.
 */
export async function walletCommand(args: readonly string[], io: WalletIo, deps: WalletDeps = processDeps()): Promise<number> {
  const [sub, ...rest] = args;
  try {
    switch (sub) {
      case "create":
        return await create(rest, io, deps);
      case "import":
        return await importKey(rest, io, deps);
      case "list":
        return list(rest, io, deps);
      case "address":
        return address(rest, io);
      case "--help":
      case "-h":
      case "help":
        io.out(WALLET_USAGE);
        return 0;
      default:
        io.err(sub === undefined ? WALLET_USAGE : `There is no such wallet command.\n\n${WALLET_USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\n\n${WALLET_USAGE}`);
      return 2;
    }
    if (error instanceof EvmError) {
      io.err(`Error: ${error.detail}. ${error.next}\n`);
      return 1;
    }
    // Anything else could quote its input, so only a fixed line is printed.
    io.err("Error: evm-cli wallet stopped on an unexpected error. Nothing was printed from it\n");
    return 1;
  }
}

function processDeps(): WalletDeps {
  return { env: process.env, home: homedir(), keychain: osKeychain, secret: hiddenPrompt };
}

/**
 * Reads a line from the terminal with echo off. Refuses when stdin is not a terminal, so a key or
 * password is never read from a pipe a script or agent filled.
 */
export function hiddenPrompt(question: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY || !process.stderr.isTTY) {
    return Promise.reject(refuse("evm-cli wallet needs an interactive terminal to ask for a key or password", "Run it yourself in a terminal; it never reads secrets from a pipe or a flag"));
  }
  return new Promise((resolvePrompt, rejectPrompt) => {
    process.stderr.write(question);
    const chars: string[] = [];
    // A decoder keeps a multibyte character split across two reads whole.
    const decoder = new StringDecoder("utf8");
    const finish = (error?: EvmError) => {
      input.setRawMode(false);
      input.pause();
      input.off("data", onData);
      process.stderr.write("\n");
      if (error) rejectPrompt(error);
      else resolvePrompt(chars.join(""));
    };
    const onData = (data: Buffer) => {
      // Escape sequences (arrow keys, Delete) are dropped rather than kept in the secret.
      const text = decoder.write(data).replace(/\u001b(\[[0-9;?]*[ -\/]*[@-~]|O.|.)?/g, "");
      for (const char of text) {
        if (char === "\r" || char === "\n") return finish();
        if (char === "\u0003" || char === "\u0004") return finish(refuse("Cancelled", "Nothing was written"));
        if (char === "\u007f" || char === "\b") chars.pop();
        else if (char >= " ") chars.push(char);
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}
