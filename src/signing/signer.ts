import { createHash } from "node:crypto";
import { bytesToHex, type Address, type Hex, type TransactionSerializable } from "viem";
import { english, mnemonicToAccount, privateKeyToAccount, type LocalAccount } from "viem/accounts";
import { normalizeMnemonic } from "../core/rpc.js";
import { invalid } from "./invalid.js";
import type { Policy } from "./policy.js";
import type { Keychain } from "./keychain.js";
import { keystoreSigner } from "./keystore-signer.js";
import { ledgerPath, loadPolicy } from "./policy-config.js";
import { optionalSignerAddress, parseSignerAddress, parseSignerProtocol, parseSignerUrl, remoteSigner } from "./remote.js";

/**
 * Something that can sign a transaction for one account. The account is fixed when the server
 * starts, and a signer never takes a key, password or mnemonic from a tool call.
 */
export interface Signer {
  readonly backend: SignerBackend;
  /** The account this signer signs for. */
  address(): Address;
  /** The signed transaction, serialized and ready to broadcast. */
  signTransaction(transaction: TransactionSerializable): Promise<Hex>;
  /** Where the key lives, in a few plain words, for `chains` and the confirmation form. */
  describe(): string;
  /** Proves at startup that the signer can sign for `address()`. Only a signer outside this process needs it. */
  verify?(): Promise<void>;
}

export type SignerBackend = "env" | "keystore" | "remote";

/**
 * What EVM_SIGNER and the rest of the environment add up to. `notices` go to stderr at startup.
 * A signing config carries the policy every send is checked against and where the spend ledger lives.
 */
export type SignerConfig =
  | { mode: "prepare-only"; notices: string[] }
  | { mode: "signing"; signer: Signer; policy: Policy; ledgerPath: string; notices: string[] };

/**
 * Backends the design names for later releases, so a request for one is "not yet" rather than "no
 * such thing". Only these exact names are ever echoed back: an unknown EVM_SIGNER value could be a
 * secret pasted into the wrong variable.
 */
const PLANNED = ["ledger", "safe", "session"];

const BIP39_WORD_COUNTS = [12, 15, 18, 21, 24];

/** Whether the words are English BIP-39 words and their checksum holds, so a typo is caught before it derives a different wallet. */
function isValidMnemonic(words: string[]): boolean {
  if (!BIP39_WORD_COUNTS.includes(words.length)) return false;
  const indexes = words.map((word) => english.indexOf(word));
  if (indexes.includes(-1)) return false;
  const bits = indexes.map((index) => index.toString(2).padStart(11, "0")).join("");
  const checksumLength = words.length / 3;
  const entropy = bits.slice(0, bits.length - checksumLength);
  const bytes = Uint8Array.from(entropy.match(/.{8}/g) ?? [], (byte) => Number.parseInt(byte, 2));
  const digest = createHash("sha256").update(bytes).digest();
  const expected = [...digest].map((byte) => byte.toString(2).padStart(8, "0")).join("").slice(0, checksumLength);
  return bits.slice(bits.length - checksumLength) === expected;
}

const ACCOUNT_INDEX_MAX = 2 ** 31 - 1;

/** EVM_ACCOUNT_INDEX, which only EVM_MNEMONIC uses: the `N` in the path m/44'/60'/N'/0/0. */
function accountIndex(env: NodeJS.ProcessEnv): number {
  const raw = env.EVM_ACCOUNT_INDEX?.trim();
  if (raw === undefined || raw === "") return 0;
  const index = /^\d{1,10}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(index <= ACCOUNT_INDEX_MAX)) {
    throw invalid("EVM_ACCOUNT_INDEX is not a whole number from 0 to 2147483647", "Set it to the index of the account to sign with, such as 0");
  }
  return index;
}

/**
 * The private key EVM_PRIVATE_KEY holds, or the one EVM_MNEMONIC derives at EVM_ACCOUNT_INDEX.
 * Every refusal is a fixed message that never quotes the value. `evm-cli wallet import --from-env` uses it too.
 */
export function envPrivateKey(env: NodeJS.ProcessEnv): Hex {
  return accountWithKey(env).key;
}

function account(env: NodeJS.ProcessEnv): LocalAccount {
  return accountWithKey(env).account;
}

function accountWithKey(env: NodeJS.ProcessEnv): { account: LocalAccount; key: Hex } {
  const key = env.EVM_PRIVATE_KEY?.trim();
  const mnemonic = env.EVM_MNEMONIC?.trim();
  if (key && mnemonic) {
    throw invalid("Both EVM_PRIVATE_KEY and EVM_MNEMONIC are set", "Set one of them, not both");
  }
  if (!key && !mnemonic) {
    throw invalid("EVM_SIGNER=env needs EVM_PRIVATE_KEY or EVM_MNEMONIC", "Set one of them in the server's environment, or remove EVM_SIGNER to keep preparing transactions only");
  }
  // viem's own errors can quote their input, so every failure here is replaced by a fixed message.
  if (key) {
    if (!/^(0x)?[0-9a-f]{64}$/i.test(key)) {
      throw invalid("EVM_PRIVATE_KEY is not a 32-byte hex key", "Set it to 64 hex characters, with or without 0x");
    }
    const hex: Hex = `0x${key.replace(/^0x/i, "").toLowerCase()}`;
    try {
      return { account: privateKeyToAccount(hex), key: hex };
    } catch {
      throw invalid("EVM_PRIVATE_KEY is not a valid secp256k1 key", "Use a key generated by a wallet, not zero or a made-up value");
    }
  }
  const normalized = normalizeMnemonic(mnemonic as string);
  const words = normalized.split(" ");
  if (!BIP39_WORD_COUNTS.includes(words.length)) {
    throw invalid("EVM_MNEMONIC must have 12, 15, 18, 21 or 24 words", "Check the words and the spaces between them");
  }
  if (!isValidMnemonic(words)) {
    throw invalid("EVM_MNEMONIC is not a valid BIP-39 mnemonic", "Check every word and their order; a typo would derive a different wallet");
  }
  const index = accountIndex(env);
  try {
    const hd = mnemonicToAccount(normalized, { accountIndex: index });
    const derived = hd.getHdKey().privateKey;
    if (!derived) throw new Error("no key");
    return { account: hd, key: bytesToHex(derived) };
  } catch {
    throw invalid("EVM_MNEMONIC did not derive an account", "Check the words and EVM_ACCOUNT_INDEX");
  }
}

/**
 * A local key held in the server's environment: EVM_PRIVATE_KEY, or EVM_MNEMONIC at EVM_ACCOUNT_INDEX.
 * EVM_SIGNER_ADDRESS, when set, must be that key's account.
 */
function envSigner(env: NodeJS.ProcessEnv): Signer {
  const expected = optionalSignerAddress(env.EVM_SIGNER_ADDRESS);
  const local = account(env);
  if (expected !== undefined && expected !== local.address) {
    throw invalid(
      "The key in the environment is not for EVM_SIGNER_ADDRESS",
      "Set EVM_PRIVATE_KEY, or EVM_MNEMONIC and EVM_ACCOUNT_INDEX, for that account, or correct or remove EVM_SIGNER_ADDRESS",
    );
  }
  return {
    backend: "env",
    address: () => local.address,
    signTransaction: (transaction) => local.signTransaction(transaction),
    describe: () => "a local key from the server's environment",
  };
}

/**
 * Reads EVM_SIGNER. Unset means the server only prepares transactions, as in 3.0. A key in the
 * environment without EVM_SIGNER=env does not sign: one notice says how to turn signing on.
 * No error ever quotes an EVM_SIGNER value that is not an exact backend name.
 * Throws a SIGNER_CONFIG_INVALID error, with the next step, when the signer or its policy cannot be used.
 * The policy is read only when a signer is configured, so a bad policy file never stops a server that does not sign.
 */
export function loadSignerConfig(
  env: NodeJS.ProcessEnv = process.env,
  readFile?: (path: string) => string,
  keychain?: () => Keychain,
): SignerConfig {
  const name = env.EVM_SIGNER?.trim();
  if (!name) {
    const set = ["EVM_PRIVATE_KEY", "EVM_MNEMONIC"].filter((variable) => env[variable]?.trim());
    const notices =
      set.length === 0
        ? []
        : [`${set.join(" and ")} ${set.length === 1 ? "is" : "are"} set but EVM_SIGNER is not, so this server only prepares transactions and cannot sign. To let it sign, set EVM_SIGNER=env, or run evm-cli wallet import --from-env to move the key into a keystore.`];
    return { mode: "prepare-only", notices };
  }
  if (name === "env" || name === "keystore" || name === "remote") {
    const notices: string[] = [];
    const signer =
      name === "env"
        ? envSigner(env)
        : name === "keystore"
          ? keystoreSigner(env, notices, keychain)
          : remoteSigner({
              url: parseSignerUrl(env.EVM_SIGNER_URL),
              address: parseSignerAddress(env.EVM_SIGNER_ADDRESS),
              protocol: parseSignerProtocol(env.EVM_SIGNER_PROTOCOL),
            });
    const policy = loadPolicy(env, readFile);
    if (policy.notice) notices.push(policy.notice);
    return { mode: "signing", signer, policy, ledgerPath: ledgerPath(env), notices };
  }
  if (PLANNED.includes(name)) {
    throw invalid(`EVM_SIGNER=${name} is not available in this release`, "Remove EVM_SIGNER to keep preparing transactions only, or set EVM_SIGNER to keystore (an encrypted key file), env (a key in the environment) or remote (a Web3Signer or Clef)");
  }
  if (name.startsWith("adapter:")) {
    throw invalid("Adapter signers are not available in this release", "Remove EVM_SIGNER to keep preparing transactions only, or set EVM_SIGNER to keystore (an encrypted key file), env (a key in the environment) or remote (a Web3Signer or Clef)");
  }
  throw invalid("EVM_SIGNER is not a signer this server knows", "Remove EVM_SIGNER to keep preparing transactions only, or set EVM_SIGNER to keystore (an encrypted key file), env (a key in the environment) or remote (a Web3Signer or Clef)");
}
