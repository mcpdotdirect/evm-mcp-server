/**
 * evm-cli wallet: refusals first, then keystores the keystore signer opens. A scripted prompt and an
 * in-memory keychain stand in for the terminal and the OS keychain.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAddress } from "viem/accounts";
import { main } from "../src/cli/main.js";
import { hiddenPrompt, walletCommand, type WalletDeps } from "../src/cli/wallet.js";
import type { Keychain } from "../src/signing/keychain.js";
import { encryptKeystore } from "../src/signing/keystore.js";
import { keystoreSigner } from "../src/signing/keystore-signer.js";
import { invalid } from "../src/signing/invalid.js";

const CHEAP = { n: 1024, r: 8, p: 1 };
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ADDRESS = privateKeyToAddress(KEY);
// The second account of the standard test mnemonic at index 1.
const MNEMONIC = "test test test test test test test test test test test junk";
const MNEMONIC_INDEX_2 = "0x98e503f35D0a019cB0a251aD243a4cCFCF371F46";
const CAST_FIXTURE = join(import.meta.dir, "fixtures/keystore/cast-no-address.json");

const root = mkdtempSync(join(tmpdir(), "evm-wallet-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let home: string;
let store: Map<string, string>;
let keychainAvailable: boolean;
let prompts: string[];

beforeEach(() => {
  home = mkdtempSync(join(root, "home-"));
  store = new Map();
  keychainAvailable = true;
  prompts = [];
});

const memoryKeychain = (): Keychain => {
  if (!keychainAvailable) throw invalid("The OS keychain is not available on this machine", "Install the optional dependency");
  return { get: (account) => store.get(account) ?? null, set: (account, password) => void store.set(account, password) };
};

/** Runs `evm-cli wallet ...` with `answers` typed at the hidden prompts, in order. */
async function wallet(args: string[], answers: string[] = [], env: NodeJS.ProcessEnv = {}) {
  let out = "";
  let err = "";
  const queue = [...answers];
  const deps: WalletDeps = {
    env,
    home,
    keychain: memoryKeychain,
    scrypt: CHEAP,
    secret: async (question) => {
      prompts.push(question);
      const answer = queue.shift();
      if (answer === undefined) throw invalid("evm-cli wallet needs a terminal to ask for secrets", "Run it in an interactive terminal");
      return answer;
    },
  };
  const code = await walletCommand(args, { out: (text) => void (out += text), err: (text) => void (err += text) }, deps);
  return { code, out, err, all: out + err };
}

const keystoreDir = () => join(home, ".evm-mcp-server", "keystores");
const onlyKeystore = () => {
  const files = readdirSync(keystoreDir());
  expect(files).toHaveLength(1);
  return join(keystoreDir(), files[0]);
};

describe("evm-cli wallet refuses", () => {
  test("an unknown subcommand, an unknown flag and a flag without its value, with exit code 2", async () => {
    expect((await wallet([])).code).toBe(2);
    expect((await wallet(["export"])).code).toBe(2);
    expect((await wallet(["create", "--force"])).code).toBe(2);
    expect((await wallet(["create", "--dir"])).code).toBe(2);
    expect((await wallet(["address"])).code).toBe(2);
    expect((await wallet(["import", "--keystore"])).code).toBe(2);
    expect((await wallet(["import", "--keystore", CAST_FIXTURE, "--from-env"])).code).toBe(2);
    expect(prompts).toEqual([]);
  });

  test("to create a keystore when the keychain is unavailable, before asking anything", async () => {
    keychainAvailable = false;
    const result = await wallet(["create"], ["password1", "password1"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("The OS keychain is not available");
    expect(prompts).toEqual([]);
    expect(existsSync(keystoreDir())).toBe(false);
  });

  test("passwords that differ or are shorter than 8 characters, and writes nothing", async () => {
    const differ = await wallet(["create"], ["password1", "password2"]);
    expect(differ.code).toBe(1);
    expect(differ.err).toContain("The passwords do not match");
    const short = await wallet(["create"], ["short", "short"]);
    expect(short.code).toBe(1);
    expect(short.err).toContain("at least 8 characters");
    expect(existsSync(keystoreDir()) ? readdirSync(keystoreDir()) : []).toEqual([]);
    expect(store.size).toBe(0);
  });

  test("off a terminal, with the prompt's refusal", async () => {
    const result = await wallet(["create"], []);
    expect(result.code).toBe(1);
    expect(result.err).toContain("needs a terminal");
  });

  test("a typed key that is not a valid secp256k1 key, without quoting it", async () => {
    for (const bad of ["0x1234", "0x" + "0".repeat(64), "not a key at all"]) {
      const result = await wallet(["import"], [bad]);
      expect(result.code).toBe(1);
      expect(result.all).not.toContain(bad);
    }
    expect(store.size).toBe(0);
  });

  test("--from-env without a key in the environment, or with both, without quoting either", async () => {
    const none = await wallet(["import", "--from-env"], ["password1", "password1"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("EVM_PRIVATE_KEY or EVM_MNEMONIC");
    const both = await wallet(["import", "--from-env"], ["password1", "password1"], { EVM_PRIVATE_KEY: KEY, EVM_MNEMONIC: MNEMONIC });
    expect(both.code).toBe(1);
    expect(both.all).not.toContain(KEY.slice(2));
    expect(prompts).toEqual([]);
  });

  test("to overwrite a keystore that already exists for the account, before asking for a password", async () => {
    expect((await wallet(["import"], [KEY, "password1", "password1"])).code).toBe(0);
    const path = onlyKeystore();
    const before = readFileSync(path, "utf8");
    store.clear();
    prompts = [];
    const again = await wallet(["import"], [KEY, "password2", "password2"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("A keystore for this account already exists");
    expect(prompts).toHaveLength(1);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(store.size).toBe(0);
  });

  test("a --dir that is a file, before asking for a password", async () => {
    const file = join(home, "not-a-folder");
    writeFileSync(file, "x");
    const result = await wallet(["create", "--dir", file], ["password1", "password1"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("cannot be written");
    expect(prompts).toEqual([]);
    expect(store.size).toBe(0);
  });

  test("to read a secret when stdin is not a terminal, in the real prompt", async () => {
    expect(process.stdin.isTTY).toBeFalsy();
    await expect(hiddenPrompt("Password: ")).rejects.toThrow("needs an interactive terminal");
  });

  test("a key pasted as an argument, without echoing it", async () => {
    for (const args of [["import", KEY], [KEY], ["create", KEY.slice(2)]]) {
      const result = await wallet(args);
      expect(result.code).toBe(2);
      expect(result.all).not.toContain(KEY.slice(2));
    }
    expect(prompts).toEqual([]);
  });

  test("a key passed as a --dir or --keystore value, without echoing it", async () => {
    for (const args of [["create", "--dir", KEY], ["list", "--dir", KEY.slice(2)], ["import", "--keystore", KEY], ["address", "--keystore", KEY]]) {
      const result = await wallet(args);
      expect(result.code).toBe(2);
      expect(result.all).not.toContain(KEY.slice(2));
    }
    expect(prompts).toEqual([]);
  });

  test("to replace a different password the keychain already holds for the account", async () => {
    store.set(ADDRESS, "first-password");
    const typed = await wallet(["import"], [KEY]);
    expect(typed.code).toBe(1);
    expect(typed.err).toContain("already holds a password");
    expect(prompts).toEqual(["Private key (hidden): "]);
    expect(existsSync(keystoreDir())).toBe(false);

    const cast = "0x3FFBAcFb13CBa959B0225136E0AD469E33560dE5";
    store.set(cast, "first-password");
    const second = await wallet(["import", "--keystore", CAST_FIXTURE], ["pw2"]);
    expect(second.code).toBe(1);
    expect(second.err).toContain("already holds a password");
    expect(store.get(cast)).toBe("first-password");
    store.set(cast, "pw2");
    expect((await wallet(["import", "--keystore", CAST_FIXTURE], ["pw2"])).code).toBe(0);
  });

  test("to list a --dir that is a file, instead of calling it empty", async () => {
    const file = join(home, "file");
    writeFileSync(file, "x");
    const result = await wallet(["list", "--dir", file]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("cannot be read");
  });

  test("a wrong password for an existing keystore, and stores nothing", async () => {
    const result = await wallet(["import", "--keystore", CAST_FIXTURE], ["wrong-password"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("The keystore password is wrong");
    expect(store.size).toBe(0);
  });

  test("a missing or malformed keystore file, before asking for its password", async () => {
    const missing = await wallet(["import", "--keystore", join(home, "nope.json")], ["pw"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("No file exists");
    expect(prompts).toEqual([]);
    const junk = join(home, "junk.json");
    writeFileSync(junk, "{not json");
    const malformed = await wallet(["import", "--keystore", junk], ["pw"]);
    expect(malformed.code).toBe(1);
    expect(malformed.err).toContain("The keystore file");
    expect(prompts).toEqual([]);
  });

  test("to print an address the keystore file does not record", async () => {
    const result = await wallet(["address", "--keystore", CAST_FIXTURE]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("has no address field");
  });
});

describe("evm-cli wallet", () => {
  test("create writes a 0600 keystore in a 0700 folder, stores the password and prints a config the signer accepts", async () => {
    const result = await wallet(["create"], ["password1", "password1"]);
    expect(result.code).toBe(0);
    const path = onlyKeystore();
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(keystoreDir()).mode & 0o777).toBe(0o700);
    }
    const config = JSON.parse(result.out);
    const server = config.mcpServers["evm-mcp-server"];
    expect(server.env).toMatchObject({ EVM_SIGNER: "keystore", EVM_KEYSTORE_FILE: path });
    expect(server.args.at(-1)).toMatch(/^@mcpdotdirect\/evm-mcp-server@\d+\.\d+\.\d+$/);
    const address = JSON.parse(readFileSync(path, "utf8")).address;
    const signer = keystoreSigner(server.env, [], memoryKeychain);
    expect(signer.address().toLowerCase()).toBe(`0x${address}`);
    expect(store.get(signer.address())).toBe("password1");
    expect(path).toBe(join(keystoreDir(), `${signer.address()}.json`));
    expect(result.all).not.toContain("password1");
    expect(prompts).toHaveLength(2);
  });

  test("import takes a typed key and never prints it", async () => {
    const result = await wallet(["import"], [KEY, "password1", "password1"]);
    expect(result.code).toBe(0);
    expect(result.all).not.toContain(KEY.slice(2));
    expect(result.all).not.toContain("password1");
    expect(store.get(ADDRESS)).toBe("password1");
    const env = JSON.parse(result.out).mcpServers["evm-mcp-server"].env;
    expect(keystoreSigner(env, [], memoryKeychain).address()).toBe(ADDRESS);
  });

  test("import --from-env moves EVM_PRIVATE_KEY or EVM_MNEMONIC at EVM_ACCOUNT_INDEX into a keystore", async () => {
    const fromKey = await wallet(["import", "--from-env"], ["password1", "password1"], { EVM_PRIVATE_KEY: KEY.slice(2) });
    expect(fromKey.code).toBe(0);
    expect(store.get(ADDRESS)).toBe("password1");
    expect(fromKey.err).toContain("EVM_PRIVATE_KEY");
    const fromWords = await wallet(["import", "--from-env"], ["password2", "password2"], { EVM_MNEMONIC: MNEMONIC, EVM_ACCOUNT_INDEX: "2" });
    expect(fromWords.code).toBe(0);
    expect(store.get(MNEMONIC_INDEX_2)).toBe("password2");
    expect(fromWords.all).not.toContain("junk");
  });

  test("import --keystore stores the password for a cast keystore and names its address in the config", async () => {
    const result = await wallet(["import", "--keystore", CAST_FIXTURE], ["pw2"]);
    expect(result.code).toBe(0);
    const env = JSON.parse(result.out).mcpServers["evm-mcp-server"].env;
    expect(env.EVM_SIGNER_ADDRESS).toBe("0x3FFBAcFb13CBa959B0225136E0AD469E33560dE5");
    expect(env.EVM_KEYSTORE_FILE).toBe(CAST_FIXTURE);
    expect(store.get("0x3FFBAcFb13CBa959B0225136E0AD469E33560dE5")).toBe("pw2");
    expect(keystoreSigner(env, [], memoryKeychain).address()).toBe("0x3FFBAcFb13CBa959B0225136E0AD469E33560dE5");
    expect(prompts).toHaveLength(1);
  });

  test("list shows each keystore's address and whether the keychain holds its password", async () => {
    await wallet(["import"], [KEY, "password1", "password1"]);
    writeFileSync(join(keystoreDir(), "other.json"), encryptKeystore(`0x${"11".repeat(32)}`, "x", CHEAP), { mode: 0o600 });
    writeFileSync(join(keystoreDir(), "notes.txt"), "ignored");
    const result = await wallet(["list"]);
    expect(result.code).toBe(0);
    const lines = result.out.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines.find((line) => line.startsWith(ADDRESS))).toContain("password in keychain");
    expect(lines.find((line) => !line.startsWith(ADDRESS))).toContain("no keychain entry");
  });

  test("list says when there are no keystores and does not need the keychain to list them", async () => {
    expect((await wallet(["list"])).out).toContain("No keystores");
    await wallet(["import"], [KEY, "password1", "password1"]);
    keychainAvailable = false;
    const result = await wallet(["list"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(ADDRESS);
    expect(result.out).toContain("keychain unavailable");
  });

  test("address prints the address field without asking for a password", async () => {
    await wallet(["import"], [KEY, "password1", "password1"]);
    prompts = [];
    const result = await wallet(["address", "--keystore", onlyKeystore()]);
    expect(result.code).toBe(0);
    expect(result.out.trim()).toBe(ADDRESS);
    expect(prompts).toEqual([]);
  });

  test("evm-cli routes wallet and its help, and lists it in the usage", async () => {
    let out = "";
    const code = await main(["wallet", "--help"], { out: (text) => void (out += text), err: () => {} });
    expect(code).toBe(0);
    for (const command of ["create", "import", "list", "address"]) expect(out).toContain(`evm-cli wallet ${command}`);
    let usage = "";
    await main(["--help"], { out: (text) => void (usage += text), err: () => {} });
    expect(usage).toContain("evm-cli wallet");
  });
});
