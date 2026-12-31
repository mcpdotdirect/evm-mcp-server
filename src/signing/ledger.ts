import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { formatScaled, type Debit } from "./policy.js";

/**
 * What this server has spent in the last 24 hours, kept in a file that every server on the
 * machine shares. A send reserves its amount here before anything is broadcast, so two servers
 * with one wallet cannot spend the same allowance twice. The file is JSON lines, one debit or
 * refund each; amounts are decimal strings of 18-decimal units, so nothing rounds.
 *
 * It protects against honest races and an agent that keeps asking, not against someone who can
 * edit the file: deleting it starts a fresh window. Keep it where an agent has no file access.
 */

export const WINDOW_MS = 24 * 3_600_000;

export interface LedgerOptions {
  path: string;
  /** The clock for entry times and lock expiry. */
  now?: () => number;
  pid?: number;
  isAlive?: (pid: number) => boolean;
  /** How long a lock is valid, and how old a half-written lock file must be before it is taken over. */
  lockTtlMs?: number;
  /** How long a reservation waits for another server's lock before refusing as busy. */
  lockWaitMs?: number;
  pollMs?: number;
  /** Runs between the window check and the write. Tests use it to put a second writer in that gap. */
  afterCheck?: () => void | Promise<void>;
}

export type Reservation =
  | { ok: true; id: string }
  | { ok: false; kind: "window" | "busy" | "unreadable"; reason: string; next: string };

export interface Ledger {
  /** Adds the debits if every asset still fits its 24-hour cap, all or none. */
  reserve(debits: readonly Debit[]): Promise<Reservation>;
  /** Cancels a reservation. True when it is cancelled or there was nothing to cancel, false when the ledger could not be locked or read. */
  refund(id: string): Promise<boolean>;
  /** What an asset has spent in the window. Throws when the ledger cannot be read. */
  used(key: string): Promise<bigint>;
}

type Entry = { t: "debit"; id: string; ts: number; key: string; amount: bigint } | { t: "refund"; id: string; ts: number };

/** The ledger file or its folder cannot be used. Sends stop until a person fixes it. */
class Unreadable extends Error {
  constructor(
    readonly reason: string,
    readonly next: string,
  ) {
    super(reason);
  }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function parseEntry(line: string): Entry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { t, id, ts } = record;
  if (typeof id !== "string" || !ID.test(id) || typeof ts !== "number" || !Number.isSafeInteger(ts) || ts < 0) return undefined;
  if (t === "refund") return { t, id, ts };
  const { key, amount } = record;
  if (t !== "debit" || typeof key !== "string" || key.length === 0 || key.length > 80) return undefined;
  if (typeof amount !== "string" || !/^\d{1,60}$/.test(amount)) return undefined;
  return { t, id, ts, key, amount: BigInt(amount) };
}

/** What each asset has spent in the window, ignoring refunded reservations. */
function windowSums(entries: readonly Entry[], now: number): Map<string, bigint> {
  const refunded = new Set(entries.filter((entry) => entry.t === "refund").map((entry) => entry.id));
  const sums = new Map<string, bigint>();
  for (const entry of entries) {
    if (entry.t !== "debit" || refunded.has(entry.id) || entry.ts <= now - WINDOW_MS) continue;
    sums.set(entry.key, (sums.get(entry.key) ?? 0n) + entry.amount);
  }
  return sums;
}

const label = (key: string): string => {
  const match = /^(\d+):(0x[0-9a-f]{40})$/.exec(key);
  return match ? `${match[1]}:${match[2]!.slice(0, 6)}…${match[2]!.slice(-4)}` : key;
};

/** An asset's spend across its canonical window and any legacy keys it used to be written under. */
const sumAcross = (sums: Map<string, bigint>, key: string, legacy: readonly string[]): bigint =>
  legacy.reduce((total, alias) => total + (sums.get(alias) ?? 0n), sums.get(key) ?? 0n);

function parseLock(text: string): { pid: number; token: string; expires: number } | undefined {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (Number.isInteger(value.pid) && (value.pid as number) > 0 && typeof value.token === "string" && typeof value.expires === "number") {
      return { pid: value.pid as number, token: value.token, expires: value.expires };
    }
  } catch {
    // fall through: not a lock this module wrote
  }
  return undefined;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function createLedger(options: LedgerOptions): Ledger {
  const { path } = options;
  const lockPath = `${path}.lock`;
  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? processIsAlive;
  const lockTtlMs = options.lockTtlMs ?? 10_000;
  const lockWaitMs = options.lockWaitMs ?? 5_000;
  const pollMs = options.pollMs ?? 20;

  const cannotUse = (): Unreadable =>
    new Unreadable("The spend ledger cannot be opened, so no send is allowed", "Ask the person who runs this server to check the spend ledger");
  const corrupt = (): Unreadable =>
    new Unreadable("The spend ledger cannot be read, so no send is allowed", "Ask the person who runs this server to check the spend ledger");

  function readEntries(): Entry[] {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw cannotUse();
    }
    const entries: Entry[] = [];
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const entry = parseEntry(line);
      if (!entry) throw corrupt();
      entries.push(entry);
    }
    return entries;
  }

  const gone = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

  /**
   * Removes a lock that is expired, held by a process that is gone, or half-written and old. True means the lock
   * is gone and the caller can try to take it now. A lock that cannot be read or removed (a folder, a file the
   * server may not touch) is not gone: it is waited on like a held one.
   */
  function clearStaleLock(): boolean {
    let raw: string;
    try {
      raw = readFileSync(lockPath, "utf8");
    } catch (error) {
      return gone(error);
    }
    const held = parseLock(raw);
    if (held) {
      // A lock never lasts longer than lockTtlMs, so one that claims to is not one this module wrote.
      if (held.expires > now() && held.expires <= now() + lockTtlMs && isAlive(held.pid)) return false;
    } else {
      // A lock being written is briefly empty: wait for it unless it has been that way for a while.
      try {
        if (Math.abs(Date.now() - statSync(lockPath).mtimeMs) <= lockTtlMs) return false;
      } catch (error) {
        return gone(error);
      }
    }
    try {
      // Re-read so a lock someone else took over a moment ago is not deleted.
      if (readFileSync(lockPath, "utf8") === raw) unlinkSync(lockPath);
    } catch (error) {
      return gone(error);
    }
    return true;
  }

  /** The lock, or undefined when another server held it for the whole wait. */
  async function acquire(): Promise<{ release(): void } | undefined> {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    } catch {
      throw cannotUse();
    }
    const deadline = Date.now() + lockWaitMs;
    let justCleared = false;
    for (;;) {
      const token = randomBytes(8).toString("hex");
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeSync(fd, JSON.stringify({ pid, token, expires: now() + lockTtlMs }));
        } catch {
          closeSync(fd);
          unlinkSync(lockPath);
          throw cannotUse();
        }
        closeSync(fd);
        return {
          release() {
            try {
              // Only a lock that is still ours: after a takeover the file belongs to the next holder.
              if (parseLock(readFileSync(lockPath, "utf8"))?.token === token) unlinkSync(lockPath);
            } catch {
              // already gone
            }
          },
        };
      } catch (error) {
        if (error instanceof Unreadable) throw error;
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw cannotUse();
      }
      if (Date.now() >= deadline) return undefined;
      // One immediate retry after clearing a stale lock. A lock that reads as stale but cannot be removed
      // (a dangling link, say) must not turn this loop into a spin that blocks the server until the deadline.
      if (clearStaleLock() && !justCleared) {
        justCleared = true;
        continue;
      }
      justCleared = false;
      await sleep(pollMs);
    }
  }

  function append(text: string): void {
    try {
      appendFileSync(path, text, { mode: 0o600 });
    } catch {
      throw cannotUse();
    }
  }

  const line = (entry: Record<string, unknown>): string => `${JSON.stringify(entry)}\n`;

  /** Runs `work` with the lock held, turning an unusable ledger or a busy lock into a refusal. */
  async function locked<T>(work: () => Promise<T>, onRefuse: (reservation: Extract<Reservation, { ok: false }>) => T): Promise<T> {
    let lock: { release(): void } | undefined;
    try {
      lock = await acquire();
    } catch (error) {
      if (error instanceof Unreadable) return onRefuse({ ok: false, kind: "unreadable", reason: error.reason, next: error.next });
      throw error;
    }
    if (!lock) {
      return onRefuse({ ok: false, kind: "busy", reason: "The spend ledger is in use by another running server", next: "Try again in a few seconds" });
    }
    try {
      return await work();
    } catch (error) {
      if (error instanceof Unreadable) return onRefuse({ ok: false, kind: "unreadable", reason: error.reason, next: error.next });
      throw error;
    } finally {
      lock.release();
    }
  }

  function windowRefusal(name: string, limit: bigint, spent: bigint, wanted: bigint): Reservation {
    return {
      ok: false,
      kind: "window",
      reason: `The limit is ${formatScaled(limit)} per 24 hours for ${name}, and ${formatScaled(spent)} is already spent, so ${formatScaled(wanted)} more does not fit`,
      next: "Wait until some of it leaves the 24-hour window, send less, or send it from your own wallet with prepare",
    };
  }

  return {
    async reserve(debits) {
      if (debits.length === 0) return { ok: true, id: randomUUID() };
      // What is written must be what parseEntry accepts, or one bad value would stop every later send.
      for (const { key, amount } of debits) {
        if (amount < 0n || amount.toString().length > 60) throw new RangeError("The ledger was given an amount it cannot store");
        if (key.length === 0 || key.length > 80) throw new RangeError("The ledger was given a key it cannot store");
      }
      // All of one asset's debits count together against its tightest cap. A debit's label names the
      // asset for a refusal; its legacy key, when set, is a symbol key the asset's spend may still sit
      // under: a symbol cap writes an address key now, but older entries used the symbol. We count those
      // older entries too, so an upgrade neither drops today's spend nor double-counts it.
      const wanted = new Map<string, { amount: bigint; limit: bigint; name: string; legacy: string[] }>();
      for (const debit of debits) {
        const alias = debit.legacyKey && debit.legacyKey !== debit.key ? debit.legacyKey : undefined;
        const entry = wanted.get(debit.key);
        if (entry) {
          entry.amount += debit.amount;
          if (debit.cap.per24h < entry.limit) entry.limit = debit.cap.per24h;
          if (alias && !entry.legacy.includes(alias)) entry.legacy.push(alias);
        } else {
          wanted.set(debit.key, { amount: debit.amount, limit: debit.cap.per24h, name: debit.label ?? label(debit.key), legacy: alias ? [alias] : [] });
        }
      }
      return locked<Reservation>(
        async () => {
          const spent = windowSums(readEntries(), now());
          for (const [key, { amount, limit, name, legacy }] of wanted) {
            const already = sumAcross(spent, key, legacy);
            if (already + amount > limit) return windowRefusal(name, limit, already, amount);
          }
          await options.afterCheck?.();
          const id = randomUUID();
          const ts = now();
          append([...wanted].map(([key, { amount }]) => line({ t: "debit", id, ts, key, amount: amount.toString() })).join(""));
          // If a second server held the lock too, its debit and ours can add up to more than the cap. Whoever sees it undoes their own.
          const after = windowSums(readEntries(), now());
          for (const [key, { amount, limit, name, legacy }] of wanted) {
            const total = sumAcross(after, key, legacy);
            if (total > limit) {
              append(line({ t: "refund", id, ts: now() }));
              return windowRefusal(name, limit, total - amount, amount);
            }
          }
          return { ok: true, id };
        },
        (refusal) => refusal,
      );
    },

    async refund(id) {
      return locked<boolean>(
        async () => {
          const entries = readEntries();
          const open = entries.some((entry) => entry.t === "debit" && entry.id === id) && !entries.some((entry) => entry.t === "refund" && entry.id === id);
          if (open) append(line({ t: "refund", id, ts: now() }));
          return true;
        },
        () => false,
      );
    },

    async used(key) {
      return windowSums(readEntries(), now()).get(key) ?? 0n;
    },
  };
}
