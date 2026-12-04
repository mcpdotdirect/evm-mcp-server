/**
 * Refreshes the vendored Uniswap default token list in src/core/registry/token-list.json.
 *
 * This is a release-time script, never run by the server: the server imports the checked-in
 * snapshot and works offline. Run it before a release to pull the current list, keep only EVM
 * tokens, trim each to the fields the registry reads (chain id, address, symbol, name, decimals),
 * and write it back with its source, version and timestamp so a reader can see when and from what it
 * was taken.
 *
 *   bun scripts/refresh-token-list.ts
 *
 * To regenerate the snapshot from a local copy of the list instead of fetching (offline, or to
 * reformat the checked-in file), point TOKEN_LIST_FILE at a token-list JSON file:
 *
 *   TOKEN_LIST_FILE=src/core/registry/token-list.json bun scripts/refresh-token-list.ts
 *
 * It fails without writing when the fetch, the shape or the version looks wrong, so a bad answer
 * cannot quietly replace a good snapshot.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SOURCE = "https://tokens.uniswap.org";
const OUT = join(import.meta.dir, "..", "src", "core", "registry", "token-list.json");
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

interface RawToken {
  chainId: number;
  address: string;
  symbol: string;
  name: string;
  decimals: number;
}
interface RawList {
  name: string;
  timestamp: string;
  version: { major: number; minor: number; patch: number };
  tokens: RawToken[];
}

async function load(): Promise<RawList> {
  const local = process.env.TOKEN_LIST_FILE;
  if (local) return JSON.parse(readFileSync(local, "utf8")) as RawList;
  const res = await fetch(SOURCE, { headers: { accept: "application/json" } });
  if (!res.ok) {
    console.error(`${SOURCE} answered ${res.status}`);
    process.exit(1);
  }
  return (await res.json()) as RawList;
}

/** The snapshot serialized exactly as it is checked in: version inline, one compact token per line. */
function serialize(snapshot: { source: string; name: string; version: RawList["version"]; timestamp: string; tokens: RawToken[] }): string {
  const { major, minor, patch } = snapshot.version;
  const head = [
    "{",
    `  "source": ${JSON.stringify(snapshot.source)},`,
    `  "name": ${JSON.stringify(snapshot.name)},`,
    `  "version": {"major": ${major}, "minor": ${minor}, "patch": ${patch}},`,
    `  "timestamp": ${JSON.stringify(snapshot.timestamp)},`,
    `  "tokens": [`,
  ];
  const tokens = snapshot.tokens.map(
    (t) => `    ${JSON.stringify({ chainId: t.chainId, address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals })}`,
  );
  return `${head.join("\n")}\n${tokens.join(",\n")}\n  ]\n}\n`;
}

const list = await load();

if (!Array.isArray(list.tokens) || list.tokens.length === 0) {
  console.error("the token list had no tokens; refusing to overwrite the snapshot");
  process.exit(1);
}
if (!list.version || typeof list.version.major !== "number") {
  console.error("the token list had no version; refusing to overwrite the snapshot");
  process.exit(1);
}

const tokens = list.tokens
  .filter(
    (t) =>
      typeof t.chainId === "number" &&
      typeof t.address === "string" &&
      EVM_ADDRESS.test(t.address) &&
      typeof t.symbol === "string" &&
      typeof t.name === "string" &&
      Number.isInteger(t.decimals) &&
      t.decimals >= 0 &&
      t.decimals <= 255,
  )
  .map((t) => ({ chainId: t.chainId, address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals }))
  .sort((a, b) => a.chainId - b.chainId || a.address.toLowerCase().localeCompare(b.address.toLowerCase()));

if (tokens.length === 0) {
  console.error("no EVM token in the list passed validation; refusing to overwrite the snapshot");
  process.exit(1);
}

const snapshot = {
  source: SOURCE,
  name: list.name,
  version: { major: list.version.major, minor: list.version.minor, patch: list.version.patch },
  timestamp: list.timestamp,
  tokens,
};

writeFileSync(OUT, serialize(snapshot));
const v = `${snapshot.version.major}.${snapshot.version.minor}.${snapshot.version.patch}`;
console.log(`Wrote ${tokens.length} EVM tokens from ${list.name} v${v} (${list.timestamp}) to ${OUT}.`);
