import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { english, generateMnemonic, mnemonicToAccount } from "viem/accounts";
import { parseGwei, recoverTransactionAddress, type Address, type TransactionSerializable } from "viem";
import { EvmError } from "../src/core/errors.js";
import { configureSigning } from "../src/signing/startup.js";
import { loadSignerConfig } from "../src/signing/signer.js";

const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const MNEMONIC = "test test test test test test test test test test test junk";

// Pinned literally so a change in the derivation path fails here instead of silently moving funds.
// EVM_ACCOUNT_INDEX is the account level of m/44'/60'/N'/0/0, as in 2.x: index 0 is the first
// anvil account, but index 1 is NOT the second one (0x7099...79C8), which is the address level.
const KEY_ADDRESS: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const MNEMONIC_ACCOUNTS: Record<string, Address> = {
  "0": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "1": "0x8C8d35429F74ec245F8Ef2f4Fd1e551cFF97d650",
  "2": "0x98e503f35D0a019cB0a251aD243a4cCFCF371F46",
  "2147483647": "0xAF49234b7ab4341cDe3b924F949dBF6240216E6D",
};

const transfer: TransactionSerializable = {
  type: "eip1559",
  chainId: 8453,
  nonce: 7,
  to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  value: 1n,
  gas: 21_000n,
  maxFeePerGas: parseGwei("2"),
  maxPriorityFeePerGas: parseGwei("1"),
};

function refusal(env: NodeJS.ProcessEnv): EvmError {
  try {
    loadSignerConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(EvmError);
    return error as EvmError;
  }
  throw new Error("expected the configuration to be refused");
}

describe("signer configuration", () => {
  test("no EVM_SIGNER means prepare-only, with nothing to say", () => {
    for (const value of [undefined, "", "   "]) {
      expect(loadSignerConfig({ EVM_SIGNER: value })).toEqual({ mode: "prepare-only", notices: [] });
    }
  });

  test("a key alone in the environment does not sign, and the notice names the fix but not the key", () => {
    const withKey = loadSignerConfig({ EVM_PRIVATE_KEY: KEY });
    expect(withKey.mode).toBe("prepare-only");
    expect(withKey.notices).toHaveLength(1);
    expect(withKey.notices[0]).toContain("EVM_PRIVATE_KEY is set");
    expect(withKey.notices[0]).toContain("EVM_SIGNER=env");
    expect(withKey.notices[0]).toContain("evm-cli wallet import --from-env");
    expect(withKey.notices[0]).not.toContain(KEY.slice(2, 12));

    const withMnemonic = loadSignerConfig({ EVM_MNEMONIC: MNEMONIC });
    expect(withMnemonic.mode).toBe("prepare-only");
    expect(withMnemonic.notices[0]).toContain("EVM_MNEMONIC is set");
    expect(withMnemonic.notices[0]).not.toContain("junk");
  });

  test("a key and a mnemonic together without EVM_SIGNER give one notice, not two", () => {
    const both = loadSignerConfig({ EVM_PRIVATE_KEY: KEY, EVM_MNEMONIC: MNEMONIC });
    expect(both.mode).toBe("prepare-only");
    expect(both.notices).toHaveLength(1);
    expect(both.notices[0]).toContain("EVM_PRIVATE_KEY and EVM_MNEMONIC are set");
    expect(both.notices[0]).toContain("EVM_SIGNER=env");
  });

  test("EVM_SIGNER=env with a private key signs as that account", async () => {
    const config = loadSignerConfig({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY });
    if (config.mode !== "signing") throw new Error("expected a signer");
    expect(config.signer.backend).toBe("env");
    expect(config.signer.address()).toBe(KEY_ADDRESS);
    const serialized = await config.signer.signTransaction(transfer);
    expect(await recoverTransactionAddress({ serializedTransaction: serialized as `0x02${string}` })).toBe(KEY_ADDRESS);
  });

  test("the key is accepted without its 0x prefix and in any case", () => {
    for (const key of [KEY.slice(2), KEY.toUpperCase().replace("0X", "0x"), `  ${KEY}\n`]) {
      const config = loadSignerConfig({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: key });
      if (config.mode !== "signing") throw new Error("expected a signer");
      expect(config.signer.address()).toBe(KEY_ADDRESS);
    }
  });

  test("EVM_SIGNER=env with a mnemonic signs as the account at EVM_ACCOUNT_INDEX", async () => {
    for (const [index, address] of [
      [undefined, MNEMONIC_ACCOUNTS["0"]],
      ["", MNEMONIC_ACCOUNTS["0"]],
      ["0", MNEMONIC_ACCOUNTS["0"]],
      [" 1 ", MNEMONIC_ACCOUNTS["1"]],
      ["2", MNEMONIC_ACCOUNTS["2"]],
      ["2147483647", MNEMONIC_ACCOUNTS["2147483647"]],
    ] as const) {
      const config = loadSignerConfig({ EVM_SIGNER: "env", EVM_MNEMONIC: MNEMONIC, EVM_ACCOUNT_INDEX: index });
      if (config.mode !== "signing") throw new Error("expected a signer");
      expect(config.signer.address()).toBe(address);
    }
    const config = loadSignerConfig({ EVM_SIGNER: "env", EVM_MNEMONIC: MNEMONIC, EVM_ACCOUNT_INDEX: "1" });
    if (config.mode !== "signing") throw new Error("expected a signer");
    const serialized = await config.signer.signTransaction(transfer);
    expect(await recoverTransactionAddress({ serializedTransaction: serialized as `0x02${string}` })).toBe(MNEMONIC_ACCOUNTS["1"]);
  });

  test("EVM_ACCOUNT_INDEX does nothing to a private key", () => {
    const config = loadSignerConfig({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY, EVM_ACCOUNT_INDEX: "5" });
    if (config.mode !== "signing") throw new Error("expected a signer");
    expect(config.signer.address()).toBe(KEY_ADDRESS);
  });

  test("a mnemonic of any valid length derives the same account viem derives", () => {
    for (const strength of [128, 160, 192, 224, 256] as const) {
      const mnemonic = generateMnemonic(english, strength);
      const config = loadSignerConfig({ EVM_SIGNER: "env", EVM_MNEMONIC: mnemonic });
      if (config.mode !== "signing") throw new Error(`expected a signer for ${strength} bits`);
      expect(config.signer.address()).toBe(mnemonicToAccount(mnemonic).address);
    }
  });

  test("describe() says where the key lives and never shows it", () => {
    const config = loadSignerConfig({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY });
    if (config.mode !== "signing") throw new Error("expected a signer");
    const text = config.signer.describe();
    expect(text).toContain("environment");
    expect(text.toLowerCase()).not.toContain(KEY.slice(2, 12).toLowerCase());
  });

  test("EVM_SIGNER=env without a key or mnemonic is refused, with the next step", () => {
    const error = refusal({ EVM_SIGNER: "env" });
    expect(error.code).toBe("SIGNER_CONFIG_INVALID");
    expect(error.detail).toContain("EVM_PRIVATE_KEY or EVM_MNEMONIC");
    expect(error.next.length).toBeGreaterThan(0);
    expect(error.retriable).toBe(false);
  });

  test("EVM_SIGNER_ADDRESS must be the account of the key or mnemonic", () => {
    const other = "0x2222222222222222222222222222222222222222";
    for (const source of [{ EVM_PRIVATE_KEY: KEY }, { EVM_MNEMONIC: MNEMONIC }]) {
      const error = refusal({ EVM_SIGNER: "env", ...source, EVM_SIGNER_ADDRESS: other });
      expect(error.message).toContain("not for EVM_SIGNER_ADDRESS");
      expect(`${error.message} ${error.detail} ${error.next}`).not.toContain(Object.values(source)[0] as string);
    }
    expect(refusal({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY, EVM_SIGNER_ADDRESS: "0x1234" }).message).toContain("not a valid address");
    const config = loadSignerConfig({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY, EVM_SIGNER_ADDRESS: KEY_ADDRESS.toLowerCase() });
    if (config.mode !== "signing") throw new Error("expected a signer");
    expect(config.signer.address()).toBe(KEY_ADDRESS);
  });

  test("a key and a mnemonic together are ambiguous and refused", () => {
    expect(refusal({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY, EVM_MNEMONIC: MNEMONIC }).next).toContain("not both");
  });

  test("a malformed key is refused without echoing any of it", () => {
    const bad = [
      KEY.slice(0, 40),
      `${KEY}00`,
      `0x${"zz".repeat(32)}`,
      `0x${"00".repeat(32)}`,
      `0x${"ff".repeat(32)}`,
      "not a key at all",
    ];
    for (const value of bad) {
      const error = refusal({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: value });
      expect(error.code).toBe("SIGNER_CONFIG_INVALID");
      expect(error.message).toContain("EVM_PRIVATE_KEY");
      expect(error.message).not.toContain(value.slice(2, 14));
      expect(error.message).not.toContain(value);
    }
  });

  test("a malformed mnemonic or account index is refused", () => {
    expect(refusal({ EVM_SIGNER: "env", EVM_MNEMONIC: "test test test" }).message).toContain("12, 15, 18, 21 or 24 words");
    for (const index of ["-1", "1.5", "abc", "1e3", "0x2", "2147483648", "99999999999"]) {
      const error = refusal({ EVM_SIGNER: "env", EVM_MNEMONIC: MNEMONIC, EVM_ACCOUNT_INDEX: index });
      expect(error.message).toContain("EVM_ACCOUNT_INDEX");
      expect(error.message).not.toContain("junk");
    }
  });

  test("a mnemonic with an unknown word or a bad checksum is refused without echoing its words", () => {
    for (const [mnemonic, secret] of [["zzzzz ".repeat(12).trim(), "zzzzz"], ["test ".repeat(12).trim(), "test test"]]) {
      const error = refusal({ EVM_SIGNER: "env", EVM_MNEMONIC: mnemonic });
      expect(error.message).toContain("not a valid BIP-39 mnemonic");
      expect(error.message).not.toContain(secret);
    }
  });

  test("a mnemonic is accepted in any case and with any spacing", () => {
    const config = loadSignerConfig({ EVM_SIGNER: "env", EVM_MNEMONIC: `  ${MNEMONIC.toUpperCase().replaceAll(" ", "\n ")}\n` });
    if (config.mode !== "signing") throw new Error("expected a signer");
    expect(config.signer.address()).toBe(MNEMONIC_ACCOUNTS["0"]);
  });

  test("backends planned for later releases are refused as unavailable, not as unknown", () => {
    for (const name of ["ledger", "safe", "session"]) {
      const error = refusal({ EVM_SIGNER: name });
      expect(error.code).toBe("SIGNER_CONFIG_INVALID");
      expect(error.detail).toBe(`EVM_SIGNER=${name} is not available in this release`);
      expect(error.next).toContain("EVM_SIGNER to keystore");
    }
    const adapter = refusal({ EVM_SIGNER: "adapter:some-package" });
    expect(adapter.detail).toContain("not available in this release");
    expect(adapter.message).not.toContain("some-package");
  });

  test("an unknown backend is refused with the one fix, and its value is never echoed", () => {
    for (const name of ["ENV ", "yes", "1", "true", "prepare"]) {
      const error = refusal({ EVM_SIGNER: name });
      expect(error.detail).toContain("is not a signer");
      expect(error.next).toContain("EVM_SIGNER to keystore");
      expect(error.message).not.toContain(name.trim());
    }
  });

  test("a secret pasted into EVM_SIGNER is never echoed, whatever it looks like", () => {
    const secrets = [KEY, KEY.slice(2), MNEMONIC, `adapter:${KEY}`, `keystore ${KEY}`];
    for (const value of secrets) {
      const error = refusal({ EVM_SIGNER: value });
      expect(error.code).toBe("SIGNER_CONFIG_INVALID");
      expect(error.message).not.toContain(KEY.slice(2, 14));
      expect(error.message).not.toContain("junk");
    }
  });
});

describe("signing at startup", () => {
  const lines = () => {
    const out: string[] = [];
    return { out, log: (line: string) => out.push(line) };
  };

  test("stdio with a signer logs which backend and account, and returns it", () => {
    const { out, log } = lines();
    const config = configureSigning("stdio", { EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY }, log);
    expect(config.mode).toBe("signing");
    expect(out).toEqual([`Signer: env, account ${KEY_ADDRESS}`, "Signing policy: standard", expect.stringMatching(/^Spend ledger: .*[/\\]\.evm-mcp-server[/\\]ledger\.jsonl$/)]);
    expect(out.join("\n")).not.toContain(KEY.slice(2, 12));
  });

  test("a policy preset is logged by name, and the off preset adds its warning first", () => {
    const strict = lines();
    configureSigning("stdio", { EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY, EVM_SIGNING_POLICY: "strict" }, strict.log);
    expect(strict.out.slice(0, 2)).toEqual([`Signer: env, account ${KEY_ADDRESS}`, "Signing policy: strict"]);
    const off = lines();
    configureSigning("stdio", { EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY, EVM_SIGNING_POLICY: "off" }, off.log);
    expect(off.out).toHaveLength(4);
    expect(off.out[0]).toContain("EVM_SIGNING_POLICY=off");
    expect(off.out[0]).toContain("throwaway key");
    expect(off.out[2]).toBe("Signing policy: off");
  });

  test("the ledger location is logged, so a person can find the file the tools never name", () => {
    const { out, log } = lines();
    configureSigning("stdio", { EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY, EVM_SIGNING_LEDGER: "/var/lib/evm/ledger.jsonl" }, log);
    expect(out).toContain("Spend ledger: /var/lib/evm/ledger.jsonl");
  });

  test("a preflight command is logged as on, with what its failure means, and never its command line", () => {
    const folder = mkdtempSync(join(tmpdir(), "evm-signer-"));
    try {
      const path = join(folder, "policy.json");
      writeFileSync(path, JSON.stringify({ preflight: { command: ["check-transaction", "--token", "hunter2"], onError: "block" } }));
      const { out, log } = lines();
      configureSigning("stdio", { EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY, EVM_SIGNING_POLICY: path }, log);
      expect(out.at(-1)).toBe("Preflight command: on, and a failure of it blocks the send");
      expect(out.join("\n")).not.toContain("hunter2");
      expect(out.join("\n")).not.toContain("check-transaction");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("turning confirmation off shows in the policy line", () => {
    const { out, log } = lines();
    configureSigning("stdio", { EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY, EVM_SIGNING_CONFIRM: "never" }, log);
    expect(out[1]).toBe("Signing policy: standard, confirmation off");
  });

  test("stdio without a signer logs nothing, and a bare key logs the one-line notice", () => {
    const quiet = lines();
    expect(configureSigning("stdio", {}, quiet.log).mode).toBe("prepare-only");
    expect(quiet.out).toEqual([]);
    const bare = lines();
    expect(configureSigning("stdio", { EVM_PRIVATE_KEY: KEY }, bare.log).mode).toBe("prepare-only");
    expect(bare.out).toHaveLength(1);
    expect(bare.out[0]).toContain("EVM_SIGNER=env");
  });

  test("HTTP never signs: EVM_SIGNER is ignored with a notice, and a bad key does not stop the server", () => {
    const { out, log } = lines();
    const config = configureSigning("HTTP", { EVM_SIGNER: "env", EVM_PRIVATE_KEY: "garbage" }, log);
    expect(config).toEqual({ mode: "prepare-only", notices: [] });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("EVM_SIGNER is set");
    expect(out[0]).toContain("stdio");
    expect(out[0]).not.toContain("garbage");
  });

  test("HTTP without EVM_SIGNER says nothing, even with a key set", () => {
    const { out, log } = lines();
    expect(configureSigning("HTTP", { EVM_PRIVATE_KEY: KEY }, log).mode).toBe("prepare-only");
    expect(out).toEqual([]);
  });

  test("a refused configuration throws so startup can stop", () => {
    expect(() => configureSigning("stdio", { EVM_SIGNER: "env" }, () => {})).toThrow(EvmError);
  });

  test("a refused policy throws too, without echoing what was set", () => {
    const env = { EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY };
    for (const bad of [{ EVM_SIGNING_POLICY: "lenient" }, { EVM_SIGNING_CAPS: "ETH:five" }, { EVM_SIGNING_CONFIRM: "maybe" }]) {
      const error = (() => {
        try {
          configureSigning("stdio", { ...env, ...bad }, () => {});
        } catch (caught) {
          return caught as EvmError;
        }
        throw new Error("startup was not refused");
      })();
      expect(error).toBeInstanceOf(EvmError);
      expect(error.code).toBe("SIGNER_CONFIG_INVALID");
      expect(error.message).not.toContain("lenient");
      expect(error.message).not.toContain("five");
    }
  });
});

describe("the signing policy", () => {
  const env = { EVM_SIGNER: "env", EVM_PRIVATE_KEY: KEY };

  test("a configured signer gets the standard policy and the default ledger", () => {
    const config = loadSignerConfig(env);
    if (config.mode !== "signing") throw new Error("expected signing");
    expect(config.policy.mode).toBe("standard");
    expect(config.policy.confirm).toBe("always");
    expect(config.ledgerPath).toMatch(/\.evm-mcp-server\/ledger\.jsonl$/);
    expect(config.notices).toEqual([]);
  });

  test("EVM_SIGNING_POLICY, the caps and the ledger path reach the signing config", () => {
    const config = loadSignerConfig({ ...env, EVM_SIGNING_POLICY: "strict", EVM_SIGNING_CAPS: "ETH:0.05/0.2", EVM_SIGNING_LEDGER: "/var/lib/evm/ledger.jsonl" });
    if (config.mode !== "signing") throw new Error("expected signing");
    expect(config.policy.mode).toBe("strict");
    expect(Object.keys(config.policy.caps)).toEqual(["ETH"]);
    expect(config.ledgerPath).toBe("/var/lib/evm/ledger.jsonl");
  });

  test("a policy file is read through the given reader", () => {
    const reads: string[] = [];
    const config = loadSignerConfig({ ...env, EVM_SIGNING_POLICY: "/etc/evm/policy.json" }, (path) => {
      reads.push(path);
      return JSON.stringify({ extends: "strict", confirm: "always" });
    });
    if (config.mode !== "signing") throw new Error("expected signing");
    expect(reads).toEqual(["/etc/evm/policy.json"]);
    expect(config.policy.mode).toBe("strict");
  });

  test("the off policy puts its warning in the notices", () => {
    const config = loadSignerConfig({ ...env, EVM_SIGNING_POLICY: "off" });
    expect(config.notices).toHaveLength(1);
    expect(config.notices[0]).toContain("throwaway key");
  });

  test("nothing about the policy is read when no signer is set, so a bad policy cannot stop a server that does not sign", () => {
    const config = loadSignerConfig({ EVM_SIGNING_POLICY: "lenient", EVM_SIGNING_CAPS: "!!", EVM_SIGNING_LEDGER: "relative" }, () => {
      throw new Error("must not read a policy file");
    });
    expect(config).toEqual({ mode: "prepare-only", notices: [] });
  });

  test("HTTP ignores the policy settings entirely", () => {
    const logged: string[] = [];
    const config = configureSigning("HTTP", { EVM_SIGNING_POLICY: "lenient" }, (line) => logged.push(line));
    expect(config).toEqual({ mode: "prepare-only", notices: [] });
    expect(logged).toEqual([]);
  });
});
