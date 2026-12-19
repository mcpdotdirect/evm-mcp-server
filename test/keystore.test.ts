import { afterAll, describe, expect, test } from "bun:test";
import { createCipheriv, pbkdf2Sync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, parseGwei, recoverTransactionAddress, type Address, type Hex, type TransactionSerializable } from "viem";
import { EvmError } from "../src/core/errors.js";
import { osKeychain, type Keychain, type KeyringModule } from "../src/signing/keychain.js";
import { decryptKeystore, encryptKeystore } from "../src/signing/keystore.js";
import { loadSignerConfig } from "../src/signing/signer.js";
import { configureSigning } from "../src/signing/startup.js";

// A throwaway anvil key, never funded on a real chain.
const KEY: Hex = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ADDRESS: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const OTHER: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const PASSWORD = "correct horse battery staple";
// Cheap scrypt so the suite stays fast; the format is the same as geth's standard cost.
const CHEAP = { n: 1024, r: 8, p: 1 };

// The PBKDF2 test vector from the Web3 Secret Storage definition.
const SPEC_PBKDF2 =
  '{"crypto":{"cipher":"aes-128-ctr","cipherparams":{"iv":"6087dab2f9fdbbfaddc31a909735c1e6"},"ciphertext":"5318b4d5bcd28de64ee5559e671353e16f075ecae9f99c7a79a38af5f869aa46","kdf":"pbkdf2","kdfparams":{"c":262144,"dklen":32,"prf":"hmac-sha256","salt":"ae3cd4e7013836a3df6bd7241b12db061dbe2c6785853cce422d148a624ce0bd"},"mac":"517ead924a9d0dc3124507e3393d175ce3ff7c1e96529c6c555ce9e51205e9b2"},"id":"3198bc9c-6672-5ab3-d995-4942343ae5b6","version":3}';
// Written by `cast wallet new` (Foundry 1.5.1) with the password "pw2": no address field, scrypt n 8192.
const CAST_FILE = readFileSync(join(import.meta.dir, "fixtures/keystore/cast-no-address.json"), "utf8");
const CAST_ADDRESS: Address = "0x3FFBAcFb13CBa959B0225136E0AD469E33560dE5";

const dir = mkdtempSync(join(tmpdir(), "evm-keystore-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
function file(content: string, mode = 0o600): string {
  const path = join(dir, `file-${files++}`);
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

const keystore = encryptKeystore(KEY, PASSWORD, CHEAP);
const keystorePath = file(keystore);

function edit(text: string, change: (json: any) => void): string {
  const json = JSON.parse(text);
  change(json);
  return JSON.stringify(json);
}

/** A keystore around any 32 bytes, so a file holding an invalid key can be built. */
function rawKeystore(secret: Buffer, password: string): string {
  const salt = Buffer.alloc(32, 7);
  const iv = Buffer.alloc(16, 9);
  const derived = pbkdf2Sync(password, salt, 1, 32, "sha256");
  const cipher = createCipheriv("aes-128-ctr", derived.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  const mac = keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])).slice(2);
  return JSON.stringify({
    crypto: { cipher: "aes-128-ctr", cipherparams: { iv: iv.toString("hex") }, ciphertext: ciphertext.toString("hex"), kdf: "pbkdf2", kdfparams: { c: 1, dklen: 32, prf: "hmac-sha256", salt: salt.toString("hex") }, mac },
    version: 3,
  });
}

class FakeKeychain implements Keychain {
  reads: string[] = [];
  constructor(readonly entries: Record<string, string> = {}) {}
  get(account: string) {
    this.reads.push(account);
    return this.entries[account] ?? null;
  }
  set(account: string, password: string) {
    this.entries[account] = password;
  }
}

function caught(run: () => unknown): EvmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(EvmError);
    const evm = error as EvmError;
    expect(evm.code).toBe("SIGNER_CONFIG_INVALID");
    // No refusal ever quotes the password or any part of the key.
    for (const secret of [PASSWORD, "pw2", KEY.slice(2, 18), KEY.slice(-16)]) expect(evm.message).not.toContain(secret);
    return evm;
  }
  throw new Error("expected a refusal");
}

const transfer: TransactionSerializable = {
  type: "eip1559",
  chainId: 8453,
  nonce: 0,
  to: OTHER,
  value: 1n,
  gas: 21_000n,
  maxFeePerGas: parseGwei("2"),
  maxPriorityFeePerGas: parseGwei("1"),
};

describe("Web3 Secret Storage", () => {
  test("the wrong password is refused, and nothing in the refusal comes from the file or the password", () => {
    const error = caught(() => decryptKeystore(keystore, "wrong password"));
    expect(error.detail).toBe("The keystore password is wrong");
    const castError = caught(() => decryptKeystore(CAST_FILE, PASSWORD));
    expect(castError.detail).toBe("The keystore password is wrong");
  });

  test("a password that differs only by Unicode normalization or a trailing newline is wrong, as in geth", () => {
    const accented = encryptKeystore(KEY, "caf\u00e9", CHEAP);
    expect(decryptKeystore(accented, "caf\u00e9").address).toBe(ADDRESS);
    caught(() => decryptKeystore(accented, "cafe\u0301"));
    caught(() => decryptKeystore(accented, "caf\u00e9\n"));
  });

  test("malformed files are refused with a fixed message before any key derivation", () => {
    const cases: [string, string][] = [
      ["not json", "is not JSON"],
      ["[]", "is not a JSON object"],
      [edit(keystore, (j) => (j.version = 4)), "is not version 3"],
      [edit(keystore, (j) => delete j.crypto), "has no crypto section"],
      [edit(keystore, (j) => (j.crypto.cipher = "aes-128-cbc")), "aes-128-ctr"],
      [edit(keystore, (j) => (j.crypto.cipherparams.iv = "00")), "IV of the wrong length"],
      [edit(keystore, (j) => (j.crypto.ciphertext = "zz")), "no valid ciphertext"],
      [edit(keystore, (j) => (j.crypto.ciphertext += "00")), "ciphertext of the wrong length"],
      [edit(keystore, (j) => (j.crypto.mac = j.crypto.mac.slice(2))), "MAC of the wrong length"],
      [edit(keystore, (j) => (j.crypto.kdf = "argon2")), "other than scrypt or pbkdf2"],
      [edit(keystore, (j) => delete j.crypto.kdfparams), "no key derivation parameters"],
      [edit(keystore, (j) => (j.crypto.kdfparams.salt = "00")), "salt of the wrong length"],
      [edit(keystore, (j) => (j.crypto.kdfparams.dklen = 16)), "derived key length"],
      [edit(keystore, (j) => (j.crypto.kdfparams.dklen = 33)), "derived key length"],
      [edit(keystore, (j) => (j.crypto.kdfparams.n = 1000)), "not a power of two"],
      [edit(keystore, (j) => (j.crypto.kdfparams.n = 2 ** 30)), "scrypt cost outside"],
      [edit(keystore, (j) => (j.crypto.kdfparams.n = 2 ** 20)), "more scrypt memory"],
      [edit(keystore, (j) => ((j.crypto.kdfparams.n = 2 ** 16), (j.crypto.kdfparams.r = 1))), "too large for its block size"],
      [edit(keystore, (j) => (j.crypto.kdfparams.p = 1000)), "scrypt parallelism"],
      [edit(keystore, (j) => Object.assign(j.crypto.kdfparams, { n: 2 ** 19, r: 4, p: 16 })), "more scrypt work"],
      [edit(SPEC_PBKDF2, (j) => (j.crypto.kdfparams.prf = "hmac-sha1")), "hmac-sha256"],
      [edit(SPEC_PBKDF2, (j) => (j.crypto.kdfparams.c = 1e9)), "PBKDF2 round count"],
      [edit(keystore, (j) => (j.address = "not an address")), "address field that is not an address"],
    ];
    for (const [text, detail] of cases) {
      const error = caught(() => decryptKeystore(text, PASSWORD));
      expect(error.detail).toContain(detail);
      expect(error.next).toContain("EVM_KEYSTORE_FILE");
    }
  });

  test("a changed ciphertext is refused even with the right password and no address field to compare", () => {
    const flipped = edit(CAST_FILE, (j) => (j.crypto.ciphertext = (j.crypto.ciphertext[0] === "0" ? "1" : "0") + j.crypto.ciphertext.slice(1)));
    expect(caught(() => decryptKeystore(flipped, "pw2")).detail).toBe("The keystore password is wrong");
  });

  test("an address field that does not match the key is refused", () => {
    const error = caught(() => decryptKeystore(edit(keystore, (j) => (j.address = OTHER.slice(2).toLowerCase())), PASSWORD));
    expect(error.detail).toBe("The keystore file's address field does not match the key it holds");
  });

  test("a file that decrypts to something that is not a secp256k1 key is refused", () => {
    caught(() => decryptKeystore(rawKeystore(Buffer.alloc(32), "pw"), "pw"));
    caught(() => decryptKeystore(rawKeystore(Buffer.alloc(32, 0xff), "pw"), "pw"));
  });

  test("reads the specification's PBKDF2 vector, a cast keystore and its own files", () => {
    expect(decryptKeystore(SPEC_PBKDF2, "testpassword").key).toBe("0x7a28b5ba57c53603b0b07b56bba752f7784bf506fa95edc395f5cf6c7514fe9d");
    expect(decryptKeystore(CAST_FILE, "pw2").address).toBe(CAST_ADDRESS);
    expect(decryptKeystore(keystore, PASSWORD)).toEqual({ key: KEY, address: ADDRESS });
    expect(decryptKeystore(edit(keystore, (j) => ((j.Crypto = j.crypto), delete j.crypto)), PASSWORD).address).toBe(ADDRESS);
  });

  test("writes files in geth's layout, with the standard scrypt cost unless told otherwise", () => {
    const json = JSON.parse(keystore);
    expect(json.version).toBe(3);
    expect(json.address).toBe(ADDRESS.slice(2).toLowerCase());
    expect(json.crypto.kdf).toBe("scrypt");
    expect(json.crypto.kdfparams).toMatchObject({ dklen: 32, ...CHEAP });
    expect(json.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(json)).not.toContain(KEY.slice(2));
    const again = JSON.parse(encryptKeystore(KEY, PASSWORD, CHEAP));
    expect(again.crypto.kdfparams.salt).not.toBe(json.crypto.kdfparams.salt);
    expect(again.crypto.cipherparams.iv).not.toBe(json.crypto.cipherparams.iv);
  });
});

describe("EVM_SIGNER=keystore", () => {
  const keychain = (entries: Record<string, string> = { [ADDRESS]: PASSWORD }) => new FakeKeychain(entries);
  const load = (env: NodeJS.ProcessEnv, chain: Keychain = keychain()) => loadSignerConfig({ EVM_SIGNER: "keystore", EVM_SIGNING_CAPS: "ETH:1/2", ...env }, undefined, () => chain);

  test("refuses without EVM_KEYSTORE_FILE, or with a relative path", () => {
    expect(caught(() => load({})).detail).toBe("EVM_SIGNER=keystore needs EVM_KEYSTORE_FILE");
    expect(caught(() => load({ EVM_KEYSTORE_FILE: "keystore.json" })).detail).toBe("EVM_KEYSTORE_FILE is not an absolute path");
    expect(caught(() => load({ EVM_KEYSTORE_FILE: keystorePath, EVM_KEYSTORE_PASSWORD_FILE: "pw.txt" })).detail).toBe("EVM_KEYSTORE_PASSWORD_FILE is not an absolute path");
  });

  test("refuses a missing file, a directory, or a file too large to be a keystore", () => {
    expect(caught(() => load({ EVM_KEYSTORE_FILE: join(dir, "missing.json") })).detail).toBe("No file exists at EVM_KEYSTORE_FILE");
    const sub = join(dir, "a-directory");
    mkdirSync(sub);
    expect(caught(() => load({ EVM_KEYSTORE_FILE: sub })).detail).toBe("EVM_KEYSTORE_FILE is not a regular file");
    expect(caught(() => load({ EVM_KEYSTORE_FILE: file(" ".repeat(64 * 1024 + 1)) })).detail).toContain("too large");
  });

  test.skipIf(process.platform === "win32")("refuses a FIFO instead of waiting for a writer", () => {
    const fifo = join(dir, "a-fifo");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    expect(caught(() => load({ EVM_KEYSTORE_FILE: fifo })).detail).toBe("EVM_KEYSTORE_FILE is not a regular file");
    expect(caught(() => load({ EVM_KEYSTORE_FILE: keystorePath, EVM_KEYSTORE_PASSWORD_FILE: fifo })).detail).toBe("EVM_KEYSTORE_PASSWORD_FILE is not a regular file");
  });

  test("refuses the wrong password from the keychain or from a password file", () => {
    expect(caught(() => load({ EVM_KEYSTORE_FILE: keystorePath }, keychain({ [ADDRESS]: "nope" }))).detail).toBe("The keystore password is wrong");
    expect(caught(() => load({ EVM_KEYSTORE_FILE: keystorePath, EVM_KEYSTORE_PASSWORD_FILE: file("nope\n") })).detail).toBe("The keystore password is wrong");
  });

  test("refuses when the keychain has no password for the address, or cannot be used", () => {
    const empty = keychain({});
    const error = caught(() => load({ EVM_KEYSTORE_FILE: keystorePath }, empty));
    expect(error.detail).toBe(`The OS keychain holds no keystore password for ${ADDRESS}`);
    expect(error.next).toContain("evm-cli wallet import");
    expect(empty.reads).toEqual([ADDRESS]);
    const broken = () => {
      throw new EvmError("SIGNER_CONFIG_INVALID", "The OS keychain is not available on this machine", "set EVM_KEYSTORE_PASSWORD_FILE");
    };
    const unavailable = caught(() => loadSignerConfig({ EVM_SIGNER: "keystore", EVM_KEYSTORE_FILE: keystorePath }, undefined, broken));
    expect(unavailable.detail).toBe("The OS keychain is not available on this machine");
  });

  test("refuses a missing, empty or oversized password file", () => {
    const env = (path: string) => ({ EVM_KEYSTORE_FILE: keystorePath, EVM_KEYSTORE_PASSWORD_FILE: path });
    expect(caught(() => load(env(join(dir, "no-password")))).detail).toBe("No file exists at EVM_KEYSTORE_PASSWORD_FILE");
    expect(caught(() => load(env(file("")))).detail).toBe("The password file is empty");
    expect(caught(() => load(env(file("\nsecond line")))).detail).toBe("The password file is empty");
    expect(caught(() => load(env(file("x".repeat(5000))))).detail).toContain("too large");
    expect(caught(() => load(env(dir))).detail).toBe("EVM_KEYSTORE_PASSWORD_FILE is not a regular file");
  });

  test("refuses a keystore that is not for EVM_SIGNER_ADDRESS, before reading the keychain when the file names its address", () => {
    const chain = keychain();
    const error = caught(() => load({ EVM_KEYSTORE_FILE: keystorePath, EVM_SIGNER_ADDRESS: OTHER }, chain));
    expect(error.detail).toBe("The keystore is not for EVM_SIGNER_ADDRESS");
    expect(chain.reads).toEqual([]);
    // A file without an address field is checked after decryption.
    const cast = file(CAST_FILE);
    const mismatch = caught(() => load({ EVM_KEYSTORE_FILE: cast, EVM_SIGNER_ADDRESS: OTHER, EVM_KEYSTORE_PASSWORD_FILE: file("pw2") }));
    expect(mismatch.detail).toBe("The keystore is not for EVM_SIGNER_ADDRESS");
    expect(caught(() => load({ EVM_KEYSTORE_FILE: keystorePath, EVM_SIGNER_ADDRESS: "0x1234" })).detail).toBe("EVM_SIGNER_ADDRESS is not a valid address");
  });

  test("a keystore without an address field needs EVM_SIGNER_ADDRESS, whichever the password source", () => {
    const cast = file(CAST_FILE);
    const chain = keychain({ [CAST_ADDRESS]: "pw2" });
    const error = caught(() => load({ EVM_KEYSTORE_FILE: cast }, chain));
    expect(error.detail).toContain("has no address field");
    expect(chain.reads).toEqual([]);
    expect(caught(() => load({ EVM_KEYSTORE_FILE: cast, EVM_KEYSTORE_PASSWORD_FILE: file("pw2") })).detail).toContain("has no address field");
    // A changed IV is not covered by the MAC, so it opens as another account; the address check refuses it.
    const changedIv = file(edit(CAST_FILE, (j) => (j.crypto.cipherparams.iv = (j.crypto.cipherparams.iv[0] === "0" ? "1" : "0") + j.crypto.cipherparams.iv.slice(1))));
    expect(caught(() => load({ EVM_KEYSTORE_FILE: changedIv, EVM_SIGNER_ADDRESS: CAST_ADDRESS, EVM_KEYSTORE_PASSWORD_FILE: file("pw2") })).detail).toBe("The keystore is not for EVM_SIGNER_ADDRESS");
    const config = load({ EVM_KEYSTORE_FILE: cast, EVM_SIGNER_ADDRESS: CAST_ADDRESS.toLowerCase() }, keychain({ [CAST_ADDRESS]: "pw2" }));
    if (config.mode !== "signing") throw new Error("expected a signer");
    expect(config.signer.address()).toBe(CAST_ADDRESS);
  });

  test("signs with the key from the keystore, with the password from the keychain", async () => {
    const chain = keychain();
    const config = load({ EVM_KEYSTORE_FILE: keystorePath }, chain);
    if (config.mode !== "signing") throw new Error("expected a signer");
    expect(chain.reads).toEqual([ADDRESS]);
    expect(config.signer.backend).toBe("keystore");
    expect(config.signer.address()).toBe(ADDRESS);
    expect(config.signer.describe()).toContain("OS keychain");
    expect(config.notices).toEqual([]);
    const signed = await config.signer.signTransaction(transfer);
    expect(await recoverTransactionAddress({ serializedTransaction: signed as never })).toBe(ADDRESS);
  });

  test("reads the first line of a password file, and says so when other users can read it", () => {
    const config = load({ EVM_KEYSTORE_FILE: keystorePath, EVM_KEYSTORE_PASSWORD_FILE: file(`${PASSWORD}\r\nignored`, 0o600) });
    if (config.mode !== "signing") throw new Error("expected a signer");
    expect(config.signer.describe()).toContain("password file");
    expect(config.notices).toEqual([]);
    const trailing = load({ EVM_KEYSTORE_FILE: keystorePath, EVM_KEYSTORE_PASSWORD_FILE: file(`${PASSWORD}\r\r`) });
    expect(trailing.mode).toBe("signing");
    const open = load({ EVM_KEYSTORE_FILE: keystorePath, EVM_KEYSTORE_PASSWORD_FILE: file(PASSWORD, 0o644) });
    expect(open.notices.some((notice) => notice.includes("chmod 600"))).toBe(process.platform !== "win32");
  });

  test("a password file is used byte for byte, even when it is not UTF-8", () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x61, 0x62]);
    const raw = file(encryptKeystore(KEY, bytes, CHEAP));
    const path = join(dir, "binary-password");
    writeFileSync(path, Buffer.concat([bytes, Buffer.from("\n")]), { mode: 0o600 });
    expect(load({ EVM_KEYSTORE_FILE: raw, EVM_KEYSTORE_PASSWORD_FILE: path }).mode).toBe("signing");
  });

  test("the OS keychain adapter never passes on what the native module says", () => {
    const sentinel = "SENTINEL-native-text";
    const check = (run: () => unknown, detail: string) => {
      const error = caught(run);
      expect(error.detail).toBe(detail);
      expect(`${error.message} ${error.next}`).not.toContain(sentinel);
    };
    check(() => osKeychain(() => { throw new Error(sentinel); }), "The OS keychain is not available on this machine");
    const module = (entry: Partial<{ getPassword(): string | null; setPassword(p: string): void }>, construct?: () => void): KeyringModule => ({
      Entry: class {
        constructor(readonly service: string, readonly account: string, readonly options?: { linux?: { store?: string } }) {
          construct?.();
          expect(service).toBe("evm-mcp-server");
          expect(options).toEqual({ linux: { store: "secret-service" } });
        }
        getPassword() { return entry.getPassword!(); }
        setPassword(p: string) { entry.setPassword!(p); }
      } as never,
    });
    const failing = () => { throw new Error(sentinel); };
    check(() => osKeychain(() => module({}, failing)).get(ADDRESS), "The OS keychain is not available on this machine");
    check(() => osKeychain(() => module({ getPassword: failing })).get(ADDRESS), "The OS keychain could not be read");
    check(() => osKeychain(() => module({ setPassword: failing })).set(ADDRESS, PASSWORD), "The password could not be stored in the OS keychain");
    expect(osKeychain(() => module({ getPassword: () => null })).get(ADDRESS)).toBeNull();
  });

  test("startup logs the account and never the password, the key or the paths' contents", () => {
    const lines: string[] = [];
    const passwordFile = file(PASSWORD, 0o644);
    configureSigning("stdio", { EVM_SIGNER: "keystore", EVM_SIGNING_CAPS: "ETH:1/2", EVM_KEYSTORE_FILE: keystorePath, EVM_KEYSTORE_PASSWORD_FILE: passwordFile }, (line) => lines.push(line));
    const log = lines.join("\n");
    expect(log).toContain(`Signer: keystore, account ${ADDRESS}`);
    expect(log).not.toContain(PASSWORD);
    expect(log).not.toContain(KEY.slice(2, 18));
    expect(log).not.toContain(JSON.parse(keystore).crypto.ciphertext);
  });

  test("HTTP mode never opens the keystore", () => {
    const lines: string[] = [];
    const config = configureSigning("HTTP", { EVM_SIGNER: "keystore", EVM_KEYSTORE_FILE: join(dir, "missing.json") }, (line) => lines.push(line));
    expect(config.mode).toBe("prepare-only");
  });
});
