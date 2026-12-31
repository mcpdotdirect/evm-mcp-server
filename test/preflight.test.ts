/**
 * The preflight command, run for real: a small script stands in for it, started by the same
 * runtime that runs the tests, so every case here crosses a process boundary on any platform.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { preflight, runCommand, setPreflight, type PreflightConfig, type PreflightTransaction } from "../src/signing/preflight.js";

const SCRIPT = resolve(import.meta.dir, "support", "preflight-command.mjs");
const TX: PreflightTransaction = { chain_id: 8453, to: "0x2222222222222222222222222222222222222222", value: "100000000000000000", data: "0x" };
const SECRET = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

let dir: string;
let record: string;
let logged: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "evm-preflight-"));
  record = join(dir, "record.json");
  logged = [];
});
afterEach(() => {
  setPreflight();
  rmSync(dir, { recursive: true, force: true });
});

const command = (mode: string, ...rest: string[]): string[] => [process.execPath, SCRIPT, mode, record, ...rest];
const config = (mode: string, onError: PreflightConfig["onError"] = "block", ...rest: string[]): PreflightConfig => ({ command: command(mode, ...rest), onError });
const run = (settings: PreflightConfig, limits: Parameters<typeof runCommand>[2] = {}) => runCommand(settings, TX, { log: (line) => logged.push(line), ...limits });
const recorded = () => JSON.parse(readFileSync(record, "utf8")) as { pid: number; childPid?: number; args: string[]; env: string[]; input?: string };
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("what the command is given", () => {
  test("one JSON object on stdin with the chain, the destination, the value and the data, and nothing else", async () => {
    // A caller's object with more on it still sends only the four fields.
    const extra = { ...TX, from: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", key: SECRET } as PreflightTransaction;
    expect(await runCommand(config("allow"), extra)).toEqual({ decision: "allow" });
    const { input } = recorded();
    expect(input).toBe('{"chain_id":8453,"to":"0x2222222222222222222222222222222222222222","value":"100000000000000000","data":"0x"}');
    expect(input).not.toContain(SECRET);
  });

  test("its arguments as written, with no shell in between", async () => {
    const marker = join(dir, "made-by-a-shell");
    const args = [`; echo x > "${marker}"`, `$(echo x > "${marker}")`, `& echo x > "${marker}"`, `| echo x > "${marker}"`, "`id`", "%PATH% $HOME", 'two words and a "quote"', "*", ""];
    expect(await run(config("allow", "block", ...args))).toEqual({ decision: "allow" });
    expect(recorded().args).toEqual(args);
    expect(existsSync(marker)).toBe(false);
  });

  test("a command written as one line is not split or run by a shell: it does not start", async () => {
    const marker = join(dir, "made-by-a-shell");
    const line = `"${process.execPath}" "${SCRIPT}" allow "${record}" && echo x > "${marker}"`;
    expect((await run({ command: [line], onError: "block" })).decision).toBe("block");
    expect(existsSync(record)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test("none of the server's secrets: only a short list of environment variables is passed on", async () => {
    const env = { ...process.env, EVM_PRIVATE_KEY: SECRET, EVM_MNEMONIC: "test test test", EVM_RPC_8453: "https://rpc.invalid/key", ETHERSCAN_API_KEY: "k", EVM_SIGNING_POLICY: "/p.json" };
    expect(await run(config("allow"), { env })).toEqual({ decision: "allow" });
    const names = recorded().env.map((name) => name.toUpperCase());
    expect(names).toContain("PATH");
    for (const name of ["EVM_PRIVATE_KEY", "EVM_MNEMONIC", "EVM_RPC_8453", "ETHERSCAN_API_KEY", "EVM_SIGNING_POLICY"]) expect(names).not.toContain(name);
  });
});

describe("what the command may answer", () => {
  test("allow", async () => {
    expect(await run(config("allow"))).toEqual({ decision: "allow" });
    expect(logged).toEqual([]);
  });

  test("warn and block carry the command's reason", async () => {
    expect(await run(config("warn"))).toEqual({ decision: "warn", reason: "The preflight command warns: the destination changed recently" });
    expect(await run(config("block"))).toEqual({ decision: "block", reason: "The preflight command blocked this transaction: the destination is on a deny list" });
  });

  test("the reason is cleaned and cut before it is shown", async () => {
    const result = await run(config("warn", "block", `line one\nline two \u202Ereversed\u0007 ${"a".repeat(500)}`));
    if (result.decision !== "warn") throw new Error("expected a warning");
    expect(result.reason).toStartWith("The preflight command warns: line one line two reversed aaaa");
    expect(result.reason).toEndWith("[truncated]");
    expect(result.reason.length).toBeLessThan(260);
    expect(await run(config("block", "block", " "))).toEqual({ decision: "block", reason: "The preflight command blocked this transaction: it gave no reason" });
  });

  test("an answer may carry more fields; only decision and reason are read", async () => {
    expect(await run(config("raw", "block", '{"decision":"allow","reason":"","allow":true,"score":1}'))).toEqual({ decision: "allow" });
  });
});

describe("a command that fails counts as onError", () => {
  // Each case is built when its test runs, once the record file of that test has a name.
  const failures: [string, () => PreflightConfig, RegExp][] = [
    ["a non-zero exit, whatever it printed", () => config("exit"), /exited with an error/],
    ["an exit before reading its input", () => config("deaf"), /exited with an error/],
    ["output that is not JSON", () => config("raw", "block", "allow"), /did not print a decision/],
    ["no output", () => config("raw", "block", ""), /did not print a decision/],
    ["JSON that is not an object", () => config("raw", "block", '["allow"]'), /did not print a decision/],
    ["a decision the server does not know", () => config("raw", "block", '{"decision":"maybe","reason":"x"}'), /did not print a decision/],
    ["a decision in another case", () => config("raw", "block", '{"decision":"ALLOW","reason":"x"}'), /did not print a decision/],
    ["a missing reason", () => config("raw", "block", '{"decision":"allow"}'), /did not print a decision/],
    ["a reason that is not text", () => config("raw", "block", '{"decision":"block","reason":7}'), /did not print a decision/],
    ["two answers", () => config("raw", "block", '{"decision":"allow","reason":""}{"decision":"allow","reason":""}'), /did not print a decision/],
    ["more output than an answer needs", () => config("flood"), /printed more than an answer needs/],
    ["a program that does not exist", () => ({ command: [join(tmpdir(), "no-such-preflight-program"), "x"], onError: "block" }), /could not be started/],
  ];
  for (const [name, build, why] of failures) {
    test(name, async () => {
      const settings = build();
      const blocked = await run(settings);
      expect(blocked.decision).toBe("block");
      if (blocked.decision === "allow") throw new Error("expected a failure");
      expect(blocked.reason).toMatch(why);
      const warned = await run({ ...settings, onError: "warn" });
      expect(warned.decision).toBe("warn");
      expect(logged).toHaveLength(2);
      expect(logged[0]).toMatch(/^Preflight: the command .*; treated as block$/);
      expect(logged[1]).toMatch(/; treated as warn$/);
    });
  }

  test("nothing the command printed is quoted in the failure", async () => {
    const result = await run(config("raw", "block", `{"decision":"maybe","reason":"${SECRET}"}`));
    expect(JSON.stringify([result, logged])).not.toContain(SECRET);
  });

  test("output just over the limit fails and output at the limit is read", async () => {
    const padded = (size: number) => { const head = '{"decision":"allow","reason":"'; return `${head}${"a".repeat(size - head.length - 2)}"}`; };
    expect(await run(config("raw", "block", padded(1024)), { maxOutputBytes: 1024 })).toEqual({ decision: "allow" });
    expect((await run(config("raw", "block", padded(1025)), { maxOutputBytes: 1024 })).decision).toBe("block");
  });

  test("a command that runs out of time is stopped, and no process is left behind", async () => {
    const started = Date.now();
    const result = await run(config("hang", "warn"), { timeoutMs: 3000 });
    expect(result).toEqual({ decision: "warn", reason: "The preflight command did not answer within 3 seconds, so the transaction could not be checked" });
    expect(Date.now() - started).toBeLessThan(8000);
    const { pid } = recorded();
    for (let waited = 0; alive(pid) && waited < 5000; waited += 50) await new Promise((done) => setTimeout(done, 50));
    expect(alive(pid)).toBe(false);
  }, 20_000);

  test.skipIf(process.platform === "win32")("a process the command started is stopped with it", async () => {
    expect((await run(config("hang-with-child"), { timeoutMs: 3000 })).decision).toBe("block");
    const child = Number(recorded().childPid);
    expect(child).toBeGreaterThan(0);
    for (let waited = 0; alive(child) && waited < 5000; waited += 50) await new Promise((done) => setTimeout(done, 50));
    expect(alive(child)).toBe(false);
  }, 20_000);

  test("a command that may not be killed still gives one answer", async () => {
    const refused = () => Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    const group = spyOn(process, "kill").mockImplementation(() => { throw refused(); });
    let kills = 0;
    const direct = spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess) {
      // As node does when the system refuses the signal. The bound keeps a loop from hiding as a stack overflow.
      if (++kills < 5) this.emit("error", refused());
      return false;
    });
    try {
      expect((await run(config("hang"), { timeoutMs: 1500 })).decision).toBe("block");
      expect(kills).toBe(1);
      expect(logged).toHaveLength(1);
    } finally {
      group.mockRestore();
      direct.mockRestore();
      if (existsSync(record)) process.kill(recorded().pid, "SIGKILL");
    }
  }, 20_000);
});

describe("with nothing configured", () => {
  test("no command is started and every transaction is allowed", async () => {
    expect(await preflight(undefined, TX)).toEqual({ decision: "allow" });
  });
});
