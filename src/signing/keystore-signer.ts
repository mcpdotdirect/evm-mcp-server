import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { invalid } from "./invalid.js";
import { osKeychain, type Keychain } from "./keychain.js";
import { decryptKeystore, MAX_KEYSTORE_BYTES, parseKeystore } from "./keystore.js";
import { optionalSignerAddress } from "./remote.js";
import type { Signer } from "./signer.js";

/** The longest password file read, in bytes. */
const MAX_PASSWORD_BYTES = 4096;

/** What can go wrong reading a file, so each caller can word its own refusal. */
type FileProblem = "missing" | "not-a-file" | "too-large" | "unreadable";

/** A regular file's bytes, at most `max`, with its mode. Checks the open file, so a swap between check and read cannot change what is read. */
export function readSmallFile(path: string, max: number): { bytes: Buffer; mode: number } | FileProblem {
  let fd: number;
  try {
    // Non-blocking, so a FIFO is refused below instead of waiting for a writer.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return "not-a-file";
    if (stat.size > max) return "too-large";
    const buffer = Buffer.alloc(max + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length <= max; length += read) {
      read = readSync(fd, buffer, length, buffer.length - length, null);
    }
    if (length > max) return "too-large";
    return { bytes: buffer.subarray(0, length), mode: stat.mode };
  } catch {
    return "unreadable";
  } finally {
    closeSync(fd);
  }
}

function absolutePath(variable: string, raw: string | undefined, what: string): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (!isAbsolute(value)) throw invalid(`${variable} is not an absolute path`, `Set it to the full path of ${what}`);
  return value;
}

function keystoreText(path: string): string {
  const file = readSmallFile(path, MAX_KEYSTORE_BYTES);
  if (file === "missing") throw invalid("No file exists at EVM_KEYSTORE_FILE", "Check the path, or create a keystore with evm-cli wallet create");
  if (file === "not-a-file") throw invalid("EVM_KEYSTORE_FILE is not a regular file", "Point it at the keystore file itself");
  if (file === "too-large") throw invalid("The file at EVM_KEYSTORE_FILE is too large to be a keystore", "Point it at the keystore file itself");
  if (file === "unreadable") throw invalid("The file at EVM_KEYSTORE_FILE cannot be read", "Check that the user running the server can read it");
  return file.bytes.toString("utf8");
}

/** The password file's first line, as bytes. A file that group or others can read is used, with a notice. */
function passwordFromFile(path: string, notices: string[]): Buffer {
  const file = readSmallFile(path, MAX_PASSWORD_BYTES);
  if (file === "missing") throw invalid("No file exists at EVM_KEYSTORE_PASSWORD_FILE", "Check the path, or remove the variable to read the password from the OS keychain");
  if (file === "not-a-file") throw invalid("EVM_KEYSTORE_PASSWORD_FILE is not a regular file", "Point it at a file that holds the password on its first line");
  if (file === "too-large") throw invalid("The file at EVM_KEYSTORE_PASSWORD_FILE is too large to be a password file", "Point it at a file that holds the password on its first line");
  if (file === "unreadable") throw invalid("The file at EVM_KEYSTORE_PASSWORD_FILE cannot be read", "Check that the user running the server can read it");
  // The first line with its trailing carriage returns removed, byte for byte as geth reads a password file.
  const newline = file.bytes.indexOf(0x0a);
  let end = newline === -1 ? file.bytes.length : newline;
  while (end > 0 && file.bytes[end - 1] === 0x0d) end--;
  const password = file.bytes.subarray(0, end);
  if (password.length === 0) throw invalid("The password file is empty", "Write the keystore password on its first line");
  if (process.platform !== "win32" && (file.mode & 0o077) !== 0) {
    notices.push("The keystore password file can be read by other users on this machine. Restrict it to your user (chmod 600).");
  }
  return password;
}

function notForSignerAddress() {
  return invalid("The keystore is not for EVM_SIGNER_ADDRESS", "Point EVM_KEYSTORE_FILE at the keystore for that account, or correct EVM_SIGNER_ADDRESS");
}

function passwordFromKeychain(address: Address, keychain: () => Keychain): string {
  const password = keychain().get(address);
  if (password === null || password === "") {
    throw invalid(
      `The OS keychain holds no keystore password for ${address}`,
      "Store it with evm-cli wallet import --keystore <file>, or set EVM_KEYSTORE_PASSWORD_FILE",
    );
  }
  return password;
}

/**
 * EVM_SIGNER=keystore: an encrypted keystore at EVM_KEYSTORE_FILE, opened at startup with the
 * password from the OS keychain, or from EVM_KEYSTORE_PASSWORD_FILE when that is set. The password
 * is read once, only to unlock the key, and never logged. EVM_SIGNER_ADDRESS, when set, must be the keystore's account.
 */
export function keystoreSigner(env: NodeJS.ProcessEnv, notices: string[], keychain: () => Keychain = osKeychain): Signer {
  const keystorePath = absolutePath("EVM_KEYSTORE_FILE", env.EVM_KEYSTORE_FILE, "the keystore file");
  if (keystorePath === undefined) {
    throw invalid("EVM_SIGNER=keystore needs EVM_KEYSTORE_FILE", "Set it to the full path of the keystore file; evm-cli wallet create prints it");
  }
  const passwordPath = absolutePath("EVM_KEYSTORE_PASSWORD_FILE", env.EVM_KEYSTORE_PASSWORD_FILE, "a file that holds the keystore password");
  const expected = optionalSignerAddress(env.EVM_SIGNER_ADDRESS);

  const text = keystoreText(keystorePath);
  const fileAddress = parseKeystore(text).address;
  if (expected !== undefined && fileAddress !== undefined && expected !== fileAddress) {
    throw notForSignerAddress();
  }
  // The MAC does not cover the IV, so a damaged file can open as a different, valid key: the account is always checked.
  const account = fileAddress ?? expected;
  if (account === undefined) {
    throw invalid(
      "The keystore file has no address field, so EVM_SIGNER_ADDRESS must name its account",
      "Set EVM_SIGNER_ADDRESS to the keystore's address; it is checked against the key once the keystore is open",
    );
  }
  const password = passwordPath !== undefined ? passwordFromFile(passwordPath, notices) : passwordFromKeychain(account, keychain);
  const { key, address } = decryptKeystore(text, password);
  if (expected !== undefined && expected !== address) {
    throw notForSignerAddress();
  }
  const local = privateKeyToAccount(key);
  const source = passwordPath !== undefined ? "a password file" : "the OS keychain";
  return {
    backend: "keystore",
    address: () => local.address,
    signTransaction: (transaction) => local.signTransaction(transaction),
    describe: () => `an encrypted keystore on this machine, unlocked with a password from ${source}`,
  };
}
