import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { getAddress, keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { invalid } from "./invalid.js";

/**
 * Web3 Secret Storage version 3, the encrypted key file geth, Clef and `cast wallet` write: the key
 * is encrypted with AES-128-CTR under the first half of a key derived from the password by scrypt
 * or PBKDF2, and the second half authenticates the ciphertext through a Keccak-256 MAC.
 *
 * Every refusal is a fixed message: no part of the file, the password or the key is ever quoted.
 */

/** The largest keystore file read, in bytes. A real one is under 1 KiB. */
export const MAX_KEYSTORE_BYTES = 64 * 1024;

/** scrypt bounds. The upper ones keep a hostile file from asking for gigabytes or minutes. geth's standard is n 2^18, r 8, p 1. */
const SCRYPT_MAX_N = 2 ** 20;
const SCRYPT_MAX_R = 32;
const SCRYPT_MAX_P = 16;
const SCRYPT_MAX_MEMORY = 256 * 1024 * 1024;
// Four times geth's standard cost (n 2^18, r 8, p 1), so a hostile file cannot stall startup for long.
const SCRYPT_MAX_WORK = 2 ** 23;
const PBKDF2_MAX_ROUNDS = 10_000_000;

/** What `encryptKeystore` uses unless told otherwise: geth's standard scrypt cost. */
export const STANDARD_SCRYPT = { n: 2 ** 18, r: 8, p: 1 };

type Kdf =
  | { kdf: "scrypt"; salt: Buffer; dklen: number; n: number; r: number; p: number }
  | { kdf: "pbkdf2"; salt: Buffer; dklen: number; c: number };

interface Parsed {
  address?: Address;
  iv: Buffer;
  ciphertext: Buffer;
  mac: Buffer;
  kdf: Kdf;
}

const malformed = (detail: string) =>
  invalid(`The keystore file ${detail}`, "Point EVM_KEYSTORE_FILE at a Web3 Secret Storage (version 3) file, such as one evm-cli wallet, geth or cast wallet wrote");

function hexBytes(value: unknown, what: string, length?: number): Buffer {
  if (typeof value !== "string" || !/^(0x)?([0-9a-f]{2})+$/i.test(value)) throw malformed(`has no valid ${what}`);
  const bytes = Buffer.from(value.replace(/^0x/i, ""), "hex");
  if (length !== undefined && bytes.length !== length) throw malformed(`has a ${what} of the wrong length`);
  return bytes;
}

function whole(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw malformed(`has a ${what} outside what this server accepts`);
  }
  return value;
}

function parseKdf(crypto: Record<string, unknown>): Kdf {
  const params = crypto.kdfparams;
  if (typeof params !== "object" || params === null) throw malformed("has no key derivation parameters");
  const p = params as Record<string, unknown>;
  const salt = hexBytes(p.salt, "salt");
  if (salt.length < 16 || salt.length > 64) throw malformed("has a salt of the wrong length");
  // Version 3 uses exactly 32 bytes; a longer key would only add KDF work (a second PBKDF2 block).
  const dklen = whole(p.dklen, "derived key length", 32, 32);
  if (crypto.kdf === "scrypt") {
    const n = whole(p.n, "scrypt cost", 2, SCRYPT_MAX_N);
    if ((n & (n - 1)) !== 0) throw malformed("has a scrypt cost that is not a power of two");
    const r = whole(p.r, "scrypt block size", 1, SCRYPT_MAX_R);
    const parallel = whole(p.p, "scrypt parallelism", 1, SCRYPT_MAX_P);
    if (128 * n * r > SCRYPT_MAX_MEMORY) throw malformed("asks for more scrypt memory than this server allows");
    if (n * r * parallel > SCRYPT_MAX_WORK) throw malformed("asks for more scrypt work than this server allows");
    // RFC 7914 requires n < 2^(16r); OpenSSL refuses anything else, so it is refused here with a plain message.
    if (n >= 2 ** (16 * r)) throw malformed("has a scrypt cost too large for its block size");
    return { kdf: "scrypt", salt, dklen, n, r, p: parallel };
  }
  if (crypto.kdf === "pbkdf2") {
    if (p.prf !== "hmac-sha256") throw malformed("uses a PBKDF2 hash other than hmac-sha256");
    return { kdf: "pbkdf2", salt, dklen, c: whole(p.c, "PBKDF2 round count", 1, PBKDF2_MAX_ROUNDS) };
  }
  throw malformed("uses a key derivation other than scrypt or pbkdf2");
}

/** Reads the file's fields and checks their shape and bounds before any work is done with them. */
export function parseKeystore(text: string): Parsed {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw malformed("is not JSON");
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw malformed("is not a JSON object");
  const file = json as Record<string, unknown>;
  if (file.version !== 3) throw malformed("is not version 3");
  // geth wrote "Crypto" before 1.4; both spellings are read.
  const crypto = file.crypto ?? file.Crypto;
  if (typeof crypto !== "object" || crypto === null) throw malformed("has no crypto section");
  const c = crypto as Record<string, unknown>;
  if (c.cipher !== "aes-128-ctr") throw malformed("uses a cipher other than aes-128-ctr");
  const iv = hexBytes((c.cipherparams as Record<string, unknown> | undefined)?.iv, "IV", 16);
  const ciphertext = hexBytes(c.ciphertext, "ciphertext", 32);
  const mac = hexBytes(c.mac, "MAC", 32);
  let address: Address | undefined;
  if (file.address !== undefined) {
    if (typeof file.address !== "string" || !/^(0x)?[0-9a-f]{40}$/i.test(file.address)) throw malformed("has an address field that is not an address");
    address = getAddress(`0x${file.address.replace(/^0x/i, "").toLowerCase()}`);
  }
  return { address, iv, ciphertext, mac, kdf: parseKdf(c) };
}

function derive(password: string | Uint8Array, kdf: Kdf): Buffer {
  // Raw bytes, as geth uses them: a string is UTF-8 and is not normalized.
  const secret = typeof password === "string" ? Buffer.from(password, "utf8") : Buffer.from(password);
  if (kdf.kdf === "scrypt") {
    return scryptSync(secret, kdf.salt, kdf.dklen, { N: kdf.n, r: kdf.r, p: kdf.p, maxmem: 128 * kdf.n * kdf.r * 2 + 1024 * 1024 });
  }
  return pbkdf2Sync(secret, kdf.salt, kdf.c, kdf.dklen, "sha256");
}

function macOf(derived: Buffer, ciphertext: Buffer): Buffer {
  return Buffer.from(keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])).slice(2), "hex");
}

/** The keystore's private key. Throws a fixed refusal when the file is malformed or the password does not open it. */
export function decryptKeystore(text: string, password: string | Uint8Array): { key: Hex; address: Address } {
  const parsed = parseKeystore(text);
  const derived = derive(password, parsed.kdf);
  if (!timingSafeEqual(macOf(derived, parsed.ciphertext), parsed.mac)) {
    throw invalid("The keystore password is wrong", "Check the password stored for this keystore. If the password is right, the file may be damaged: restore it from a backup");
  }
  const decipher = createDecipheriv("aes-128-ctr", derived.subarray(0, 16), parsed.iv);
  const key: Hex = `0x${Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]).toString("hex")}`;
  let address: Address;
  try {
    address = privateKeyToAccount(key).address;
  } catch {
    throw malformed("does not hold a valid secp256k1 key");
  }
  if (parsed.address !== undefined && parsed.address !== address) {
    throw invalid("The keystore file's address field does not match the key it holds", "The file may have been edited; use a keystore written by evm-cli wallet, geth or cast wallet");
  }
  return { key, address };
}

/** A version 3 keystore for `key`, encrypted under `password` with scrypt, as geth writes it. */
export function encryptKeystore(key: Hex, password: string | Uint8Array, scrypt: { n: number; r: number; p: number } = STANDARD_SCRYPT): string {
  const address = privateKeyToAccount(key).address;
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const kdf: Kdf = { kdf: "scrypt", salt, dklen: 32, ...scrypt };
  const derived = derive(password, kdf);
  const cipher = createCipheriv("aes-128-ctr", derived.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(key.slice(2), "hex")), cipher.final()]);
  return JSON.stringify({
    address: address.slice(2).toLowerCase(),
    crypto: {
      cipher: "aes-128-ctr",
      cipherparams: { iv: iv.toString("hex") },
      ciphertext: ciphertext.toString("hex"),
      kdf: "scrypt",
      kdfparams: { dklen: 32, n: scrypt.n, p: scrypt.p, r: scrypt.r, salt: salt.toString("hex") },
      mac: macOf(derived, ciphertext).toString("hex"),
    },
    id: randomUUID(),
    version: 3,
  });
}
