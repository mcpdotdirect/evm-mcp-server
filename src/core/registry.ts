/**
 * Known tokens and spenders, so a summary can name a trusted counterparty instead of leaving the
 * person a bare address to judge. Both lists are vendored snapshots, checked into the repo and
 * imported at build time: the server never fetches them at runtime and works offline. A match only
 * labels something; it never relaxes a warning or changes what is signed.
 *
 * Tokens come from Uniswap's default list (tokens.uniswap.org), refreshed by
 * scripts/refresh-token-list.ts. Spenders are a small curated file built from official deployment
 * docs, each entry citing its source.
 */
import type { Address } from 'viem';
import { MAX_SYMBOL, onchainText } from './output.js';
import tokenListJson from './registry/token-list.json' with { type: 'json' };
import spenderListJson from './registry/spenders.json' with { type: 'json' };

interface TokenEntry {
  chainId: number;
  address: string;
  symbol: string;
  name: string;
  decimals: number;
}
interface TokenList {
  source: string;
  name: string;
  version: { major: number; minor: number; patch: number };
  timestamp: string;
  tokens: TokenEntry[];
}
interface SpenderEntry {
  name: string;
  address: string;
  chainId?: number;
  allChains?: boolean;
  exceptChains?: number[];
  source: string;
}
interface SpenderList {
  note: string;
  spenders: SpenderEntry[];
}

const tokenList = tokenListJson as TokenList;
const spenderList = spenderListJson as SpenderList;

const key = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`;

const tokenIndex = new Map<string, TokenEntry>(tokenList.tokens.map(entry => [key(entry.chainId, entry.address), entry]));
const spenderExact = new Map<string, SpenderEntry>();
const spenderAnyChain: SpenderEntry[] = [];
for (const entry of spenderList.spenders) {
  if (entry.allChains) spenderAnyChain.push(entry);
  else if (entry.chainId !== undefined) spenderExact.set(key(entry.chainId, entry.address), entry);
}

export interface KnownToken {
  symbol: string;
  name: string;
  decimals: number;
}

/** The list entry for a token on a chain, or undefined when it is not on the list. */
export function knownToken(chainId: number, address: Address): KnownToken | undefined {
  const entry = tokenIndex.get(key(chainId, address));
  return entry ? { symbol: entry.symbol, name: entry.name, decimals: entry.decimals } : undefined;
}

export interface KnownSpender {
  name: string;
  source: string;
}

/** The curated entry for a spender on a chain, or undefined when it is not curated. */
export function knownSpender(chainId: number, address: Address): KnownSpender | undefined {
  const exact = spenderExact.get(key(chainId, address));
  if (exact) return { name: exact.name, source: exact.source };
  const lower = address.toLowerCase();
  for (const entry of spenderAnyChain) {
    if (entry.address.toLowerCase() === lower && !(entry.exceptChains ?? []).includes(chainId)) {
      return { name: entry.name, source: entry.source };
    }
  }
  return undefined;
}

/** An address as the first six and last four hex characters, the form the verify card uses. */
export function shortAddress(address: Address): string {
  return `${address.slice(0, 8)}...${address.slice(-4)}`;
}

/**
 * How a token is named to the person. A token on Uniswap's list is named by the list's symbol; one
 * that is not is named by its own symbol, flagged as unverified and shown with a short address, so a
 * token that only calls itself USDC cannot pass for the real one. The symbol a token reports is
 * onchain text and is sanitized before it is shown.
 */
export function tokenName(chainId: number, address: Address, onchainSymbol?: string): string {
  const known = knownToken(chainId, address);
  if (known) return `${known.symbol} (on Uniswap's token list)`;
  const symbol = onchainText(onchainSymbol, MAX_SYMBOL);
  return symbol
    ? `a token calling itself "${symbol}" at ${shortAddress(address)} (not on Uniswap's token list)`
    : `an unnamed token at ${shortAddress(address)} (not on Uniswap's token list)`;
}

/**
 * A compact token label for a list, such as balances: a token on the list is named by its symbol
 * alone; one that is not is shown with its own symbol marked unverified and a short address, so a
 * lookalike is flagged without the full "(not on Uniswap's token list)" sentence on every line.
 */
export function tokenShortLabel(chainId: number, address: Address, onchainSymbol?: string): string {
  const known = knownToken(chainId, address);
  if (known) return known.symbol;
  const symbol = onchainText(onchainSymbol, MAX_SYMBOL);
  return symbol
    ? `"${symbol}" (unverified, ${shortAddress(address)})`
    : `an unnamed token (${shortAddress(address)})`;
}

/** How a spender is named to the person: the curated name when known, else a short address. */
export function spenderName(chainId: number, address: Address): string {
  const known = knownSpender(chainId, address);
  return known ? `${known.name} (${shortAddress(address)})` : shortAddress(address);
}
