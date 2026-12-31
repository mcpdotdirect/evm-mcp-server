import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUnits } from "viem";
import { createLedger, WINDOW_MS, type LedgerOptions } from "../src/signing/ledger.js";
import type { Cap, Debit } from "../src/signing/policy.js";

const T0 = 1_800_000_000_000;
const scaled = (text: string): bigint => parseUnits(text, 18);
const ETH_CAP: Cap = { perTx: scaled("0.1"), per24h: scaled("0.2") };
const USDC_CAP: Cap = { perTx: scaled("100"), per24h: scaled("500") };
const debit = (key: string, amount: string, cap: Cap = key === "ETH" ? ETH_CAP : USDC_CAP): Debit => ({ key, amount: scaled(amount), cap });

let dir: string;
let path: string;
let clock: { t: number };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "evm-ledger-"));
  path = join(dir, "ledger.jsonl");
  clock = { t: T0 };
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

function open(over: Partial<LedgerOptions> = {}) {
  return createLedger({ path, now: () => clock.t, lockWaitMs: 2000, pollMs: 2, ...over });
}

const lines = (): string[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);

describe("reserving", () => {
  test("records a debit that fits and reports it as used", async () => {
    const ledger = open();
    const result = await ledger.reserve([debit("ETH", "0.05")]);
    expect(result.ok).toBe(true);
    expect(await ledger.used("ETH")).toBe(scaled("0.05"));
    expect(await ledger.used("USDC")).toBe(0n);
    expect(lines()).toHaveLength(1);
    expect(JSON.parse(lines()[0]!)).toMatchObject({ t: "debit", key: "ETH", amount: scaled("0.05").toString(), ts: T0 });
  });

  test("sums what is already spent in the window, and refuses what would pass the 24-hour cap", async () => {
    const ledger = open();
    expect((await ledger.reserve([debit("ETH", "0.1")])).ok).toBe(true);
    expect((await ledger.reserve([debit("ETH", "0.09")])).ok).toBe(true);
    const before = readFileSync(path, "utf8");
    const result = await ledger.reserve([debit("ETH", "0.02")]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("window");
    expect(result.reason).toBe("The limit is 0.2 per 24 hours for ETH, and 0.19 is already spent, so 0.02 more does not fit");
    const unnamed = await ledger.reserve([{ ...debit("8453:0x3333333333333333333333333333333333333333", "501"), label: "an unnamed token (0x333333...3333)" }]);
    expect(unnamed).toMatchObject({ reason: "The limit is 500 per 24 hours for an unnamed token (0x333333...3333), and 0 is already spent, so 501 more does not fit" });
    expect(result.next.length).toBeGreaterThan(0);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("the 24-hour cap is inclusive", async () => {
    const ledger = open();
    expect((await ledger.reserve([debit("ETH", "0.1")])).ok).toBe(true);
    expect((await ledger.reserve([debit("ETH", "0.1")])).ok).toBe(true);
    expect((await ledger.reserve([debit("ETH", "0.000000000000000001")])).ok).toBe(false);
  });

  test("a reservation with several assets takes all of them or none", async () => {
    const ledger = open();
    expect((await ledger.reserve([debit("USDC", "450")])).ok).toBe(true);
    const before = readFileSync(path, "utf8");
    const result = await ledger.reserve([debit("ETH", "0.05"), debit("USDC", "60")]);
    expect(result.ok).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(await ledger.used("ETH")).toBe(0n);
    const fits = await ledger.reserve([debit("ETH", "0.05"), debit("USDC", "50")]);
    expect(fits.ok).toBe(true);
    expect(await ledger.used("ETH")).toBe(scaled("0.05"));
    expect(await ledger.used("USDC")).toBe(scaled("500"));
  });

  test("several debits for one key in one reservation are added before comparing", async () => {
    const ledger = open();
    const result = await ledger.reserve([debit("ETH", "0.15"), debit("ETH", "0.1")]);
    expect(result.ok).toBe(false);
  });

  test("amounts keep every digit", async () => {
    const ledger = open();
    const huge = 2n ** 80n + 1n;
    const cap: Cap = { perTx: huge, per24h: huge };
    expect((await ledger.reserve([{ key: "BIG", amount: huge, cap }])).ok).toBe(true);
    expect(await ledger.used("BIG")).toBe(huge);
    expect((await ledger.reserve([{ key: "BIG", amount: 1n, cap }])).ok).toBe(false);
  });

  test("an amount the file could not read back is refused before anything is written", async () => {
    const ledger = open();
    await expect(ledger.reserve([{ key: "ETH", amount: -1n, cap: ETH_CAP }])).rejects.toThrow("amount");
    await expect(ledger.reserve([{ key: "ETH", amount: 10n ** 60n, cap: ETH_CAP }])).rejects.toThrow("amount");
    await expect(ledger.reserve([{ key: "", amount: 1n, cap: ETH_CAP }])).rejects.toThrow("key");
    await expect(ledger.reserve([{ key: "x".repeat(81), amount: 1n, cap: ETH_CAP }])).rejects.toThrow("key");
    expect(existsSync(path)).toBe(false);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  test("an empty reservation writes nothing", async () => {
    const ledger = open();
    expect((await ledger.reserve([])).ok).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  test("two ledgers on one file share what is spent", async () => {
    const first = open();
    const second = open();
    expect((await first.reserve([debit("ETH", "0.15")])).ok).toBe(true);
    expect((await second.reserve([debit("ETH", "0.06")])).ok).toBe(false);
    expect((await second.reserve([debit("ETH", "0.05")])).ok).toBe(true);
    expect(await first.used("ETH")).toBe(scaled("0.2"));
  });

  test("parallel reservations never pass the cap, within one ledger or across several", async () => {
    const ledgers = [open(), open(), open()];
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => ledgers[index % 3]!.reserve([debit("ETH", "0.05")])));
    expect(results.filter((result) => result.ok)).toHaveLength(4);
    expect(await ledgers[0]!.used("ETH")).toBe(scaled("0.2"));
    expect(existsSync(`${path}.lock`)).toBe(false);
  });
});

describe("the rolling window", () => {
  test("a debit stops counting 24 hours after it was made", async () => {
    const ledger = open();
    expect((await ledger.reserve([debit("ETH", "0.2")])).ok).toBe(true);
    clock.t = T0 + WINDOW_MS - 1;
    expect(await ledger.used("ETH")).toBe(scaled("0.2"));
    expect((await ledger.reserve([debit("ETH", "0.01")])).ok).toBe(false);
    clock.t = T0 + WINDOW_MS;
    expect(await ledger.used("ETH")).toBe(0n);
    expect((await ledger.reserve([debit("ETH", "0.2")])).ok).toBe(true);
  });

  test("it slides: only what is still inside the last 24 hours counts", async () => {
    const ledger = open();
    expect((await ledger.reserve([debit("ETH", "0.1")])).ok).toBe(true);
    clock.t = T0 + 12 * 3_600_000;
    expect((await ledger.reserve([debit("ETH", "0.1")])).ok).toBe(true);
    clock.t = T0 + 13 * 3_600_000;
    expect((await ledger.reserve([debit("ETH", "0.01")])).ok).toBe(false);
    clock.t = T0 + WINDOW_MS + 1000;
    expect(await ledger.used("ETH")).toBe(scaled("0.1"));
    expect((await ledger.reserve([debit("ETH", "0.1")])).ok).toBe(true);
  });
});

describe("refunds", () => {
  test("a refund gives back exactly that reservation, for every asset in it", async () => {
    const ledger = open();
    const kept = await ledger.reserve([debit("ETH", "0.05")]);
    const sent = await ledger.reserve([debit("ETH", "0.1"), debit("USDC", "100")]);
    expect(kept.ok && sent.ok).toBe(true);
    if (!kept.ok || !sent.ok) return;
    expect(await ledger.refund(sent.id)).toBe(true);
    expect(await ledger.used("ETH")).toBe(scaled("0.05"));
    expect(await ledger.used("USDC")).toBe(0n);
  });

  test("refunding twice, or an id that never existed, changes nothing", async () => {
    const ledger = open();
    const result = await ledger.reserve([debit("ETH", "0.05")]);
    if (!result.ok) throw new Error("expected a reservation");
    expect(await ledger.refund(result.id)).toBe(true);
    const afterFirst = readFileSync(path, "utf8");
    expect(await ledger.refund(result.id)).toBe(true);
    expect(await ledger.refund("nope")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(afterFirst);
    expect(await ledger.used("ETH")).toBe(0n);
  });

  test("a refunded reservation is the same ledger entry list plus one line, so history stays", async () => {
    const ledger = open();
    const result = await ledger.reserve([debit("ETH", "0.05")]);
    if (!result.ok) throw new Error("expected a reservation");
    await ledger.refund(result.id);
    expect(lines().map((line) => JSON.parse(line).t)).toEqual(["debit", "refund"]);
  });

  test("a refund needs the lock too, and says so when it cannot get it", async () => {
    const ledger = open();
    const result = await ledger.reserve([debit("ETH", "0.05")]);
    if (!result.ok) throw new Error("expected a reservation");
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: 4242, token: "other", expires: T0 + 5_000 }));
    const busy = open({ lockWaitMs: 30, isAlive: () => true });
    expect(await busy.refund(result.id)).toBe(false);
    expect(await busy.used("ETH")).toBe(scaled("0.05"));
  });
});

describe("the lock", () => {
  const lockPath = (): string => `${path}.lock`;

  test("is gone after a reservation, whether it was allowed, refused or threw", async () => {
    const ledger = open();
    await ledger.reserve([debit("ETH", "0.1")]);
    expect(existsSync(lockPath())).toBe(false);
    await ledger.reserve([debit("ETH", "0.5")]);
    expect(existsSync(lockPath())).toBe(false);
    const failing = open({
      afterCheck: () => {
        throw new Error("boom");
      },
    });
    await expect(failing.reserve([debit("ETH", "0.01")])).rejects.toThrow("boom");
    expect(existsSync(lockPath())).toBe(false);
    expect(await ledger.used("ETH")).toBe(scaled("0.1"));
  });

  test("is private to the user: the file 0600 and a folder the ledger makes 0700", async () => {
    const nested = join(dir, "a", "b", "ledger.jsonl");
    const ledger = open({ path: nested });
    expect((await ledger.reserve([debit("ETH", "0.01")])).ok).toBe(true);
    expect(statSync(nested).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "a", "b")).mode & 0o777).toBe(0o700);
  });

  test("a held lock makes a reservation wait, then refuse as busy without touching the ledger or the lock", async () => {
    const held = JSON.stringify({ pid: 4242, token: "other", expires: T0 + 5_000 });
    writeFileSync(lockPath(), held);
    const ledger = open({ lockWaitMs: 40, isAlive: () => true });
    const result = await ledger.reserve([debit("ETH", "0.01")]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("busy");
    expect(result.reason).toContain("another");
    expect(result.next).toContain("Try again");
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(lockPath(), "utf8")).toBe(held);
  });

  test("a lock that is released while waiting lets the reservation through", async () => {
    writeFileSync(lockPath(), JSON.stringify({ pid: 4242, token: "other", expires: T0 + 5_000 }));
    setTimeout(() => rmSync(lockPath()), 30);
    const ledger = open({ isAlive: () => true });
    expect((await ledger.reserve([debit("ETH", "0.01")])).ok).toBe(true);
  });

  test("an expired lock is taken over", async () => {
    writeFileSync(lockPath(), JSON.stringify({ pid: 4242, token: "old", expires: T0 - 1 }));
    const ledger = open({ isAlive: () => true });
    expect((await ledger.reserve([debit("ETH", "0.01")])).ok).toBe(true);
    expect(existsSync(lockPath())).toBe(false);
  });

  test("a lock whose process is gone is taken over before it expires", async () => {
    writeFileSync(lockPath(), JSON.stringify({ pid: 4242, token: "dead", expires: T0 + 5_000 }));
    const asked: number[] = [];
    const ledger = open({
      isAlive: (pid) => {
        asked.push(pid);
        return false;
      },
    });
    expect((await ledger.reserve([debit("ETH", "0.01")])).ok).toBe(true);
    expect(asked).toEqual([4242]);
  });

  test("this process's own default liveness check sees a real pid and a dead one", async () => {
    writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, token: "me", expires: T0 + 5_000 }));
    const alive = open({ lockWaitMs: 30 });
    expect((await alive.reserve([debit("ETH", "0.01")])).ok).toBe(false);
    writeFileSync(lockPath(), JSON.stringify({ pid: 2 ** 22 + 12345, token: "gone", expires: T0 + 5_000 }));
    expect((await open().reserve([debit("ETH", "0.01")])).ok).toBe(true);
  });

  test("a half-written lock is waited for, and taken over only once it is old", async () => {
    writeFileSync(lockPath(), "");
    const waiting = open({ lockWaitMs: 30 });
    expect((await waiting.reserve([debit("ETH", "0.01")])).ok).toBe(false);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath(), old, old);
    expect((await open().reserve([debit("ETH", "0.01")])).ok).toBe(true);
  });

  test("a lock path that cannot be read or removed refuses as busy within the wait, and never hangs the server", async () => {
    const ledger = open({ lockWaitMs: 60 });
    const started = Date.now();
    mkdirSync(lockPath());
    const first = await ledger.reserve([debit("ETH", "0.01")]);
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.kind).toBe("busy");
    rmSync(lockPath(), { recursive: true });

    writeFileSync(lockPath(), JSON.stringify({ pid: 4242, token: "x", expires: T0 + 5_000 }));
    chmodSync(lockPath(), 0o000);
    const second = await ledger.reserve([debit("ETH", "0.01")]);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.kind).toBe("busy");
    chmodSync(lockPath(), 0o600);
    rmSync(lockPath());

    writeFileSync(lockPath(), JSON.stringify({ pid: 4242, token: "dead", expires: T0 + 5_000 }));
    chmodSync(dir, 0o500);
    const third = await open({ lockWaitMs: 60, isAlive: () => false }).reserve([debit("ETH", "0.01")]);
    chmodSync(dir, 0o700);
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.kind).toBe("busy");
    expect(existsSync(path)).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a lock path that is a dangling link waits between tries instead of spinning the server", async () => {
    symlinkSync(join(dir, "nowhere"), lockPath());
    const ledger = open({ lockWaitMs: 600, pollMs: 20 });
    let timerFiredAt = 0;
    const started = Date.now();
    setTimeout(() => {
      timerFiredAt = Date.now();
    }, 100);
    const result = await ledger.reserve([debit("ETH", "0.01")]);
    const finishedAt = Date.now();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe("busy");
    // A loop that never sleeps blocks the timer until the wait is over.
    expect(timerFiredAt).toBeGreaterThan(0);
    expect(timerFiredAt - started).toBeLessThan(400);
    expect(finishedAt - started).toBeGreaterThanOrEqual(500);
  });

  test("a lock that claims to last far longer than a lock can is taken over", async () => {
    writeFileSync(lockPath(), JSON.stringify({ pid: 4242, token: "forever", expires: T0 + 10 ** 15 }));
    const ledger = open({ isAlive: () => true });
    expect((await ledger.reserve([debit("ETH", "0.01")])).ok).toBe(true);
  });

  test("a half-written lock dated in the future is taken over like an old one", async () => {
    writeFileSync(lockPath(), "");
    const future = new Date(Date.now() + 3_600_000);
    utimesSync(lockPath(), future, future);
    expect((await open().reserve([debit("ETH", "0.01")])).ok).toBe(true);
  });

  test("a lock that is not ours is never removed on release", async () => {
    const ledger = open({
      afterCheck: () => {
        // another process took the lock over after ours went stale
        writeFileSync(lockPath(), JSON.stringify({ pid: 4242, token: "successor", expires: T0 + 5_000 }));
      },
    });
    expect((await ledger.reserve([debit("ETH", "0.01")])).ok).toBe(true);
    expect(JSON.parse(readFileSync(lockPath(), "utf8")).token).toBe("successor");
  });
});

describe("a second holder", () => {
  test("if two processes both held the lock, the later check refunds its own debit and refuses", async () => {
    const ledger = open({
      afterCheck: () => {
        // the other holder appends its debit between this holder's check and its append
        appendFileSync(path, `${JSON.stringify({ t: "debit", id: "intruder", ts: T0, key: "ETH", amount: scaled("0.15").toString() })}\n`);
      },
    });
    const result = await ledger.reserve([debit("ETH", "0.1")]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("window");
    expect(result.reason).toContain("ETH");
    expect(await open().used("ETH")).toBe(scaled("0.15"));
    expect(lines().map((line) => JSON.parse(line).t)).toEqual(["debit", "debit", "refund"]);
  });
});

describe("an unreadable ledger", () => {
  const broken = [
    ["text that is not JSON", "not json"],
    ["a line that is not an object", "[1,2]"],
    ["an unknown entry type", JSON.stringify({ t: "other", id: "a", ts: T0 })],
    ["a missing key", JSON.stringify({ t: "debit", id: "a", ts: T0, amount: "1" })],
    ["a negative amount", JSON.stringify({ t: "debit", id: "a", ts: T0, key: "ETH", amount: "-1" })],
    ["a fractional amount", JSON.stringify({ t: "debit", id: "a", ts: T0, key: "ETH", amount: "1.5" })],
    ["a numeric amount", JSON.stringify({ t: "debit", id: "a", ts: T0, key: "ETH", amount: 1 })],
    ["a bad time", JSON.stringify({ t: "debit", id: "a", ts: "yesterday", key: "ETH", amount: "1" })],
    ["a refund with no id", JSON.stringify({ t: "refund", ts: T0 })],
  ] as const;

  for (const [label, line] of broken) {
    test(`${label} stops every send and sends the person to the ledger, not the agent to its path`, async () => {
      writeFileSync(path, `${line}\n`);
      const ledger = open();
      const result = await ledger.reserve([debit("ETH", "0.01")]);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.kind).toBe("unreadable");
      expect(result.reason).toContain("ledger");
      expect(result.next).toContain("Ask the person who runs this server");
      expect(`${result.reason} ${result.next}`).not.toContain(path);
      expect(`${result.reason} ${result.next}`).not.toMatch(/move|clear|delete|reset/i);
      expect(readFileSync(path, "utf8")).toBe(`${line}\n`);
      expect(existsSync(`${path}.lock`)).toBe(false);
      await expect(ledger.used("ETH")).rejects.toThrow("ledger");
      expect(await ledger.refund("a")).toBe(false);
    });
  }

  test("a ledger that cannot be opened sends the person to the server's owner too, and offers the agent no other path", async () => {
    const blocker = join(dir, "not-a-folder");
    writeFileSync(blocker, "x");
    const stuck = open({ path: join(blocker, "ledger.jsonl") });
    const result = await stuck.reserve([debit("ETH", "0.01")]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("unreadable");
    expect(result.next).toContain("Ask the person who runs this server");
    expect(`${result.reason} ${result.next}`).not.toContain(dir);
    expect(`${result.reason} ${result.next}`).not.toMatch(/EVM_SIGNING_LEDGER|another path|move|clear|delete|reset/i);
  });

  test("blank lines are ignored, and a missing file is an empty ledger", async () => {
    const ledger = open();
    expect(await ledger.used("ETH")).toBe(0n);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, `\n${JSON.stringify({ t: "debit", id: "a", ts: T0, key: "ETH", amount: "5" })}\n\n`);
    expect(await ledger.used("ETH")).toBe(5n);
  });

  test("deleting the file starts a fresh window", async () => {
    const ledger = open();
    expect((await ledger.reserve([debit("ETH", "0.2")])).ok).toBe(true);
    rmSync(path);
    expect((await ledger.reserve([debit("ETH", "0.2")])).ok).toBe(true);
  });
});
