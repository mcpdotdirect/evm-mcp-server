import { describe, expect, test } from "bun:test";
import { parseUnits, type Address } from "viem";
import { EvmError } from "../src/core/errors.js";
import { ledgerPath, loadPolicy } from "../src/signing/policy-config.js";
import { FLAGS, presetPolicy } from "../src/signing/policy.js";

const SECRET = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const BOB: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const ROUTER: Address = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const FILE = "/etc/evm/policy.json";

const scaled = (text: string): bigint => parseUnits(text, 18);
const lower = (address: Address): Address => address.toLowerCase() as Address;

/** A policy file that exists only in the test. */
function file(contents: unknown, path = FILE): { env: NodeJS.ProcessEnv; readFile: (path: string) => string; reads: string[] } {
  const reads: string[] = [];
  return {
    env: { EVM_SIGNING_POLICY: path },
    readFile: (requested) => {
      reads.push(requested);
      return typeof contents === "string" ? contents : JSON.stringify(contents);
    },
    reads,
  };
}

function load(contents: unknown, extra: NodeJS.ProcessEnv = {}) {
  const { env, readFile } = file(contents);
  return loadPolicy({ ...env, ...extra }, readFile);
}

function refusal(run: () => unknown): EvmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(EvmError);
    const refused = error as EvmError;
    expect(refused.code).toBe("SIGNER_CONFIG_INVALID");
    expect(refused.next.length).toBeGreaterThan(0);
    expect(refused.message).not.toContain(SECRET);
    expect(refused.message).not.toContain("undefined");
    expect(refused.message).not.toContain("NaN");
    return refused;
  }
  throw new Error("expected the policy to be refused");
}

describe("EVM_SIGNING_POLICY presets", () => {
  test("unset or blank means standard, with no caps, lists or notice", () => {
    for (const value of [undefined, "", "   "]) {
      expect(loadPolicy({ EVM_SIGNING_POLICY: value })).toEqual(presetPolicy("standard"));
    }
  });

  test("strict, standard and off select the preset", () => {
    expect(loadPolicy({ EVM_SIGNING_POLICY: "strict" })).toEqual(presetPolicy("strict"));
    expect(loadPolicy({ EVM_SIGNING_POLICY: " standard " })).toEqual(presetPolicy("standard"));
    const off = loadPolicy({ EVM_SIGNING_POLICY: "off" });
    expect(off).toEqual({ ...presetPolicy("off"), notice: off.notice });
  });

  test("off carries a startup warning that says what it gives up and what to do", () => {
    const { notice } = loadPolicy({ EVM_SIGNING_POLICY: "off" });
    expect(notice).toContain("EVM_SIGNING_POLICY=off");
    expect(notice).toContain("no limits");
    expect(notice).toContain("confirm");
    expect(notice).toContain("EVM_SIGNING_CONFIRM=always");
    expect(notice).toContain("throwaway");
    expect(loadPolicy({ EVM_SIGNING_POLICY: "strict" }).notice).toBeUndefined();
    expect(loadPolicy({}).notice).toBeUndefined();
  });

  test("a value that is neither a preset nor a file path is refused without echoing it", () => {
    for (const value of ["STRICT", "Standard", "paranoid", SECRET, "policy.json", "~/policy.json"]) {
      const error = refusal(() => loadPolicy({ EVM_SIGNING_POLICY: value }));
      expect(error.detail).toContain("EVM_SIGNING_POLICY");
      expect(error.next).toContain("strict, standard or off");
      expect(error.message).not.toContain(SECRET.slice(2, 12));
      if (value.length > 8) expect(error.message).not.toContain(value);
    }
  });
});

describe("policy files", () => {
  test("an absolute path is read once, as given", () => {
    const { env, readFile, reads } = file({}, "/etc/evm/policy.json");
    expect(loadPolicy(env, readFile)).toEqual(presetPolicy("standard"));
    expect(reads).toEqual(["/etc/evm/policy.json"]);
  });

  test("a relative path is refused unread, because the folder it points to depends on where the server was started", () => {
    for (const path of ["./policy.json", "../policy.json", "policy.json", "~/policy.json", "config/policy.json"]) {
      const { env, readFile, reads } = file({}, path);
      const error = refusal(() => loadPolicy(env, readFile));
      expect(error.detail).toContain("EVM_SIGNING_POLICY");
      expect(error.next).toContain("absolute");
      expect(reads).toEqual([]);
    }
  });

  test("a file starts from standard unless it extends another preset", () => {
    expect(load({}).mode).toBe("standard");
    expect(load({ extends: "standard" }).mode).toBe("standard");
    expect(load({ extends: "strict" }).mode).toBe("strict");
    expect(load({ extends: "off" }).mode).toBe("off");
  });

  test("allow and spenders become lowercase address lists, without duplicates", () => {
    const policy = load({
      extends: "strict",
      allow: [BOB, BOB.toLowerCase(), ROUTER],
      spenders: [ROUTER],
    });
    expect(policy.allow).toEqual([lower(BOB), lower(ROUTER)]);
    expect(policy.spenders).toEqual([lower(ROUTER)]);
  });

  test("an empty allow or spenders list is refused, since outside strict it would read as no limit", () => {
    for (const field of ["allow", "spenders"]) {
      for (const start of ["standard", "strict"]) {
        const error = refusal(() => load({ extends: start, [field]: [] }));
        expect(error.detail).toContain(field);
        expect(error.detail).toContain("empty");
        expect(error.next).toContain(`remove "${field}"`);
      }
    }
  });

  test("caps read as exact decimal strings in 18-decimal units, under a symbol or a chain and address", () => {
    const policy = load({
      caps: {
        ETH: { perTx: "0.05", per24h: "0.2" },
        USDC: { perTx: "100", per24h: "500.5" },
        [`8453:${BOB}`]: { perTx: "0.000000000000000001", per24h: "1" },
      },
    });
    expect(policy.caps.ETH).toEqual({ perTx: scaled("0.05"), per24h: scaled("0.2") });
    expect(policy.caps.USDC).toEqual({ perTx: scaled("100"), per24h: scaled("500.5") });
    expect(policy.caps[`8453:${BOB.toLowerCase()}`]).toEqual({ perTx: 1n, per24h: scaled("1") });
  });

  test("confirm and flags override the preset", () => {
    const policy = load({ confirm: "never", flags: { "unlimited-approval": "warn", "hook-warning": "stop" } });
    expect(policy.confirm).toBe("never");
    expect(policy.flags["unlimited-approval"]).toBe("warn");
    expect(policy.flags["hook-warning"]).toBe("stop");
    expect(policy.flags.upgrade).toBe("stop");
  });

  test("a file that cannot be read is refused without the system's error text or the path", () => {
    const error = refusal(() =>
      loadPolicy({ EVM_SIGNING_POLICY: FILE }, () => {
        throw new Error(`ENOENT: no such file or directory, open '${FILE}' ${SECRET}`);
      }),
    );
    expect(error.detail).toContain("could not be read");
    expect(error.message).not.toContain("ENOENT");
    expect(error.message).not.toContain(FILE);
  });

  test("a file that is not JSON is refused without quoting any of it", () => {
    for (const contents of [`{"allow": "${SECRET}`, `not json ${SECRET}`, "", "[1,"]) {
      const error = refusal(() => load(contents));
      expect(error.detail).toContain("not valid JSON");
      expect(error.message).not.toContain("Unexpected");
    }
  });

  test("a file that is not one JSON object is refused", () => {
    for (const contents of [[], "text", 7, null, true]) {
      expect(refusal(() => load(JSON.stringify(contents))).detail).toContain("one JSON object");
    }
  });

  test("a file over 64 KiB is refused, counted in bytes and not in characters", () => {
    const error = refusal(() => load(`{"allow": [${'"0x0"'.repeat(20000)}]}`));
    expect(error.detail).toContain("too large");

    // 40,000 characters, but three bytes each in UTF-8, so 120,000 bytes.
    const multibyte = refusal(() => load(`{"extends": "${"€".repeat(40000)}"}`));
    expect(multibyte.detail).toContain("too large");

    // Just inside the limit still loads.
    const padding = " ".repeat(64 * 1024 - 2);
    expect(load(`{}${padding}`).mode).toBe("standard");
  });

  test("an unknown field is refused, named only when it looks like a plain word", () => {
    const named = refusal(() => load({ alow: [BOB] }));
    expect(named.detail).toContain('"alow"');
    expect(named.next).toContain("allow");

    for (const field of [SECRET, "a b c", "x".repeat(80), "é"]) {
      const error = refusal(() => load({ [field]: 1 }));
      expect(error.detail).toContain("an unknown field");
      expect(error.message).not.toContain(field);
    }
  });

  test("a bad extends is refused without echoing it", () => {
    for (const value of ["paranoid", SECRET, 3, null]) {
      const error = refusal(() => load({ extends: value }));
      expect(error.detail).toContain("extends");
      expect(error.next).toContain("strict, standard or off");
      expect(error.message).not.toContain("paranoid");
    }
  });
});

describe("addresses in a policy file", () => {
  test("anything that is not a hex address is refused, including ENS names and bad checksums", () => {
    const bad = ["vitalik.eth", "0x123", SECRET, "", 5, null, `${BOB.slice(0, 41)}G`, `0x${"g".repeat(40)}`];
    for (const entry of bad) {
      const error = refusal(() => load({ allow: [entry] }));
      expect(error.detail).toContain("allow");
      expect(error.message).not.toContain("vitalik");
    }
    expect(refusal(() => load({ allow: ["vitalik.eth"] })).next).toContain("0x address");
  });

  test("a wrongly checksummed address is refused, since a typo would list another account", () => {
    const wrong = BOB.replace(/[a-f]/i, (letter) => (letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase()));
    expect(wrong).not.toBe(BOB);
    expect(refusal(() => load({ allow: [wrong] })).detail).toContain("allow");
  });

  test("a list must be an array of at most 1000 addresses", () => {
    expect(refusal(() => load({ allow: BOB })).detail).toContain("list");
    expect(refusal(() => load({ spenders: { a: 1 } })).detail).toContain("list");
    const many = Array.from({ length: 1001 }, (_, index) => `0x${index.toString(16).padStart(40, "0")}`);
    expect(refusal(() => load({ allow: many })).detail).toContain("1000");
    const fine = many.slice(0, 1000);
    expect(load({ allow: fine }).allow).toHaveLength(1000);
  });
});

describe("caps in a policy file", () => {
  test("a bad key is refused: neither a plain symbol nor chain:address", () => {
    for (const key of ["", "ETH ", "e t h", "1:0x123", "1:vitalik.eth", ":0x" + "a".repeat(40), "0:" + BOB, "x".repeat(17), SECRET, "ETH/USD"]) {
      const error = refusal(() => load({ caps: { [key]: { perTx: "1", per24h: "1" } } }));
      expect(error.detail).toContain("cap");
    }
  });

  test("amounts must be positive decimal strings with at most 18 decimals", () => {
    for (const amount of [0.05, 5, "0", "0.0", "-1", "1e3", "1,5", " 1", "1 ", "0x10", ".5", "5.", "abc", "", "0.0000000000000000001", "1".repeat(31), null, [], {}]) {
      const error = refusal(() => load({ caps: { ETH: { perTx: amount, per24h: "10" } } }));
      expect(error.detail).toContain("ETH");
      expect(error.detail).toContain("perTx");
      expect(refusal(() => load({ caps: { ETH: { perTx: "1", per24h: amount } } })).detail).toContain("per24h");
    }
  });

  test("a number instead of a quoted string is refused with the reason, since JSON numbers round", () => {
    expect(refusal(() => load({ caps: { ETH: { perTx: 0.05, per24h: "1" } } })).next).toContain("quotes");
  });

  test("the per-transaction cap cannot exceed the 24-hour cap", () => {
    const error = refusal(() => load({ caps: { ETH: { perTx: "2", per24h: "1" } } }));
    expect(error.detail).toContain("ETH");
    expect(error.detail).toContain("per transaction");
  });

  test("a cap needs both numbers and nothing else", () => {
    expect(refusal(() => load({ caps: { ETH: { perTx: "1" } } })).detail).toContain("per24h");
    expect(refusal(() => load({ caps: { ETH: { per24h: "1" } } })).detail).toContain("perTx");
    expect(refusal(() => load({ caps: { ETH: { perTx: "1", per24h: "1", daily: "3" } } })).detail).toContain("daily");
    expect(refusal(() => load({ caps: { ETH: "1" } })).detail).toContain("ETH");
    expect(refusal(() => load({ caps: [] })).detail).toContain("caps");
  });

  test("keys that differ only in the letter case of the address are the same cap, so listing both is refused", () => {
    const error = refusal(() =>
      load({
        caps: {
          [`1:${BOB}`]: { perTx: "1", per24h: "1" },
          [`1:${BOB.toLowerCase()}`]: { perTx: "2", per24h: "2" },
        },
      }),
    );
    expect(error.detail).toContain("twice");
  });
});

describe("EVM_SIGNING_CAPS", () => {
  test("lists symbol caps as SYMBOL:perTx/per24h, with spaces allowed", () => {
    const policy = loadPolicy({ EVM_SIGNING_CAPS: "ETH:0.05/0.2, USDC:100/500" });
    expect(policy.caps).toEqual({
      ETH: { perTx: scaled("0.05"), per24h: scaled("0.2") },
      USDC: { perTx: scaled("100"), per24h: scaled("500") },
    });
  });

  test("blank means no caps", () => {
    for (const value of [undefined, "", "  "]) expect(loadPolicy({ EVM_SIGNING_CAPS: value }).caps).toEqual({});
  });

  test("malformed entries are refused with the shape to use", () => {
    for (const value of ["ETH", "ETH:0.05", "ETH:0.05/", "ETH:/1", "ETH:1/2/3", ":1/2", "ETH:1/2,", ",ETH:1/2", "ETH:1/2;USDC:1/2", "ETH=1/2", "ETH:abc/1", "ETH:2/1", "ETH:0/1", `ETH:1/2,${SECRET}:1/2`, "1:0xabc:1/2"]) {
      const error = refusal(() => loadPolicy({ EVM_SIGNING_CAPS: value }));
      expect(error.detail).toContain("EVM_SIGNING_CAPS");
      expect(error.next).toContain("ETH:0.05/0.2,USDC:100/500");
    }
  });

  test("the same symbol twice is refused rather than picking one", () => {
    const error = refusal(() => loadPolicy({ EVM_SIGNING_CAPS: "ETH:1/2,ETH:3/4" }));
    expect(error.detail).toContain("ETH");
    expect(error.detail).toContain("twice");
  });

  test("merges with a file's caps, and a key in both is refused as ambiguous", () => {
    const merged = load({ caps: { USDC: { perTx: "1", per24h: "2" } } }, { EVM_SIGNING_CAPS: "ETH:0.05/0.2" });
    expect(Object.keys(merged.caps).sort()).toEqual(["ETH", "USDC"]);

    const error = refusal(() => load({ caps: { ETH: { perTx: "1", per24h: "2" } } }, { EVM_SIGNING_CAPS: "ETH:0.05/0.2" }));
    expect(error.detail).toContain("ETH");
    expect(error.detail).toContain("both");
  });

  test("caps under the off preset are refused, since they would do nothing", () => {
    expect(refusal(() => loadPolicy({ EVM_SIGNING_POLICY: "off", EVM_SIGNING_CAPS: "ETH:1/2" })).detail).toContain("off");
    expect(refusal(() => load({ extends: "off", caps: { ETH: { perTx: "1", per24h: "2" } } })).detail).toContain("off");
  });
});

describe("confirmation setting", () => {
  test("EVM_SIGNING_CONFIRM=never turns it off for standard, and always keeps it on", () => {
    expect(loadPolicy({ EVM_SIGNING_CONFIRM: "never" }).confirm).toBe("never");
    expect(loadPolicy({ EVM_SIGNING_CONFIRM: "always" }).confirm).toBe("always");
    expect(loadPolicy({ EVM_SIGNING_CONFIRM: "  " }).confirm).toBe("always");
  });

  test("any other value is refused without echoing it", () => {
    for (const value of ["no", "NEVER", "false", "0", SECRET]) {
      const error = refusal(() => loadPolicy({ EVM_SIGNING_CONFIRM: value }));
      expect(error.detail).toContain("EVM_SIGNING_CONFIRM");
      expect(error.next).toContain("never or always");
    }
    expect(refusal(() => load({ confirm: "sometimes" })).detail).toContain("confirm");
  });

  test("the file and the environment must agree when both say something", () => {
    expect(load({ confirm: "never" }, { EVM_SIGNING_CONFIRM: "never" }).confirm).toBe("never");
    expect(load({ confirm: "always" }, { EVM_SIGNING_CONFIRM: "always" }).confirm).toBe("always");
    expect(load({}, { EVM_SIGNING_CONFIRM: "never" }).confirm).toBe("never");
    const error = refusal(() => load({ confirm: "always" }, { EVM_SIGNING_CONFIRM: "never" }));
    expect(error.detail).toContain("EVM_SIGNING_CONFIRM");
    expect(error.detail).toContain("confirm");
  });
});

describe("strict only tightens", () => {
  test("never turning confirmation off, in the file or the environment", () => {
    expect(refusal(() => load({ extends: "strict", confirm: "never" })).detail).toContain("strict");
    expect(refusal(() => loadPolicy({ EVM_SIGNING_POLICY: "strict", EVM_SIGNING_CONFIRM: "never" })).detail).toContain("strict");
    expect(load({ extends: "strict", confirm: "always" }).confirm).toBe("always");
    expect(loadPolicy({ EVM_SIGNING_POLICY: "strict", EVM_SIGNING_CONFIRM: "always" }).confirm).toBe("always");
  });

  test("never softening a flag to a warning", () => {
    const error = refusal(() => load({ extends: "strict", flags: { upgrade: "warn" } }));
    expect(error.detail).toContain("strict");
    expect(error.detail).toContain("upgrade");
    const stays = load({ extends: "strict", flags: { upgrade: "stop" } });
    expect(stays.flags.upgrade).toBe("stop");
  });

  test("a strict file can still list and cap", () => {
    const policy = load({ extends: "strict", allow: [BOB], caps: { ETH: { perTx: "1", per24h: "2" } } });
    expect(policy.mode).toBe("strict");
    expect(policy.allow).toEqual([lower(BOB)]);
  });
});

describe("flags in a policy file", () => {
  test("every named flag accepts stop and warn", () => {
    for (const flag of FLAGS) {
      expect(load({ flags: { [flag]: "warn" } }).flags[flag]).toBe("warn");
      expect(load({ flags: { [flag]: "stop" } }).flags[flag]).toBe("stop");
    }
  });

  test("an unknown flag or a value other than stop or warn is refused", () => {
    const unknown = refusal(() => load({ flags: { "unlimited-approvals": "warn" } }));
    expect(unknown.detail).toContain("unlimited-approvals");
    expect(unknown.next).toContain("unlimited-approval");
    expect(refusal(() => load({ flags: { [SECRET]: "warn" } })).detail).toContain("an unknown flag");
    expect(refusal(() => load({ flags: { upgrade: "allow" } })).detail).toContain("upgrade");
    expect(refusal(() => load({ flags: [] })).detail).toContain("flags");
  });
});

describe("preflight in a policy file", () => {
  const command = ["/usr/local/bin/check-transaction", "--strict"];
  const loadOn = (contents: unknown, platform: NodeJS.Platform) => {
    const { env, readFile } = file(contents);
    return loadPolicy(env, readFile, platform);
  };

  test("is absent unless the file sets it, under every preset and with any other field", () => {
    for (const preset of ["strict", "standard", "off"] as const) expect(loadPolicy({ EVM_SIGNING_POLICY: preset }).preflight).toBeUndefined();
    expect(load({}).preflight).toBeUndefined();
    expect(load({ extends: "strict", allow: [BOB], flags: { "hook-warning": "stop" } }).preflight).toBeUndefined();
    expect(load({})).toEqual(presetPolicy("standard"));
  });

  test("takes a command as a list and an onError of warn or block", () => {
    expect(load({ preflight: { command, onError: "block" } }).preflight).toEqual({ command, onError: "block" });
    expect(load({ extends: "strict", preflight: { command: ["check-transaction"], onError: "warn" } }).preflight).toEqual({ command: ["check-transaction"], onError: "warn" });
    // Arguments are kept as written, whatever a shell would make of them.
    const odd = ["/bin/check", "", "a b", "$(id)", "; rm -rf /", "&& x", "%PATH%", "../relative/argument"];
    expect(load({ preflight: { command: odd, onError: "block" } }).preflight?.command).toEqual(odd);
  });

  test("onError is required: there is no default for what a broken check means", () => {
    const error = refusal(() => load({ preflight: { command } }));
    expect(error.detail).toContain("onError");
    expect(error.next).toContain("block");
    expect(error.next).toContain("warn");
    for (const value of [null, "", "allow", "ignore", "BLOCK", true, 0, SECRET]) refusal(() => load({ preflight: { command, onError: value } }));
  });

  test("on_error is refused by name, never ignored, whether or not onError is there too", () => {
    for (const block of [{ command, on_error: "block" }, { command, onError: "block", on_error: "warn" }, { command, on_error: "warn", onError: "block" }]) {
      const error = refusal(() => load({ preflight: block }));
      expect(error.detail).toContain('"on_error"');
      expect(error.next).toContain('Rename "on_error" to "onError"');
    }
  });

  test("a command that is not a list of text is refused, and a command line is never accepted", () => {
    for (const value of [undefined, null, "/bin/check --strict", [], {}, [7], ["/bin/check", null], ["/bin/check", ["nested"]], [""], ["/bin/check", "a\u0000b"], ["/bin/check", "x".repeat(1025)], Array(33).fill("/bin/check")]) {
      refusal(() => load({ preflight: { command: value, onError: "block" } }));
    }
    const error = refusal(() => load({ preflight: { command: `/bin/check ${SECRET}`, onError: "block" } }));
    expect(error.next).toContain("no shell");
  });

  test("the program is a name or an absolute path, never a path relative to where the server started", () => {
    for (const program of ["./check", "bin/check", "../check", "bin\\check.exe"]) {
      const error = refusal(() => load({ preflight: { command: [program], onError: "block" } }));
      expect(error.next).toContain("absolute path");
    }
    expect(load({ preflight: { command: ["node", "./relative-argument.js"], onError: "block" } }).preflight?.command[0]).toBe("node");
  });

  test("on Windows a batch file is refused, since it would run through a shell", () => {
    for (const program of ["check.cmd", "check.BAT", "/tools/check.cmd"]) {
      refusal(() => loadOn({ preflight: { command: [program, "x"], onError: "block" } }, "win32"));
      expect(loadOn({ preflight: { command: [program, "x"], onError: "block" } }, "linux").preflight?.command[0]).toBe(program);
    }
    expect(loadOn({ preflight: { command: ["node.exe", "check.cmd"], onError: "block" } }, "win32").preflight?.command).toEqual(["node.exe", "check.cmd"]);
  });

  test("there is no url mode and no other field", () => {
    for (const extra of [{ url: "https://example.invalid/check" }, { shell: true }, { timeout: 60 }, { env: {} }, { [SECRET]: 1 }]) {
      const error = refusal(() => load({ preflight: { command, onError: "block", ...extra } }));
      expect(error.detail).toContain("preflight");
    }
    refusal(() => load({ preflight: { url: "https://example.invalid/check", onError: "block" } }));
    for (const value of [null, "node check.js", ["node"], true]) refusal(() => load({ preflight: value }));
  });

  test("a file that starts from off cannot set it, like every other check", () => {
    const error = refusal(() => load({ extends: "off", preflight: { command, onError: "block" } }));
    expect(error.detail).toContain("preflight");
  });

  test("setting it changes nothing else in the policy", () => {
    const { preflight, ...rest } = load({ preflight: { command, onError: "block" } });
    expect(preflight).toBeDefined();
    expect(rest).toEqual(presetPolicy("standard"));
  });
});

describe("a file that starts from off", () => {
  test("may set confirmation and nothing else, and still warns at startup", () => {
    const policy = load({ extends: "off", confirm: "always" });
    expect(policy.mode).toBe("off");
    expect(policy.confirm).toBe("always");
    expect(policy.notice).toContain("EVM_SIGNING_POLICY=off");
  });

  test("allow, spenders and flags are refused, since off checks none of them", () => {
    for (const field of [{ allow: [BOB] }, { spenders: [ROUTER] }, { flags: { upgrade: "stop" } }]) {
      const error = refusal(() => load({ extends: "off", ...field }));
      expect(error.detail).toContain("off");
      expect(error.detail).toContain(Object.keys(field)[0]!);
    }
  });
});

describe("the ledger location", () => {
  test("defaults to a private folder in the home directory", () => {
    expect(ledgerPath({}, "/home/val")).toBe("/home/val/.evm-mcp-server/ledger.jsonl");
    expect(ledgerPath({ EVM_SIGNING_LEDGER: "  " }, "/home/val")).toBe("/home/val/.evm-mcp-server/ledger.jsonl");
  });

  test("EVM_SIGNING_LEDGER names an absolute path", () => {
    expect(ledgerPath({ EVM_SIGNING_LEDGER: "/var/lib/evm/ledger.jsonl" }, "/home/val")).toBe("/var/lib/evm/ledger.jsonl");
  });

  test("a relative path is refused, since the server's working directory is not something a person chose", () => {
    for (const value of ["ledger.jsonl", "./ledger.jsonl", "~/ledger.jsonl", "../x"]) {
      const error = refusal(() => ledgerPath({ EVM_SIGNING_LEDGER: value }, "/home/val"));
      expect(error.detail).toContain("EVM_SIGNING_LEDGER");
      expect(error.next).toContain("absolute");
      expect(error.message).not.toContain(value);
    }
  });
});
