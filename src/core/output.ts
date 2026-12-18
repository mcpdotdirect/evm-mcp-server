/**
 * How every tool result reads. A tool returns a short plain-language `summary` for the text
 * content, and `data` plus `meta` for structuredContent. Amounts go out as `{raw, decimals,
 * formatted}` and come in as decimal strings. Onchain text (token names, ENS records, revert
 * strings) is written by whoever deployed the contract, so it passes through `onchainText`
 * before it reaches either.
 */
import { formatUnits, maxUint256, parseUnits } from 'viem';
import { EvmError } from './errors.js';

/** Where an answer came from: the chain, the block it was read at, the endpoints and any other source. */
export interface Meta {
  chainId?: number;
  blockNumber?: string;
  blockHash?: string;
  /** Endpoint labels (`EVM_RPC_8453#1`, `public`), never URLs. */
  endpoints?: string[];
  /** Non-RPC sources, such as `etherscan` or `sourcify`. */
  sources?: string[];
}

export interface ToolResult<Data extends object = Record<string, unknown>> {
  summary: string;
  data: Data;
  meta: Meta;
  /** Set when a list was cut to `limit`; call again with `offset` for the rest. */
  truncated?: boolean;
}

export interface Amount {
  /** The integer amount in the token's smallest unit, as a decimal string. */
  raw: string;
  decimals: number;
  /** The amount in whole units, as a decimal string. */
  formatted: string;
}

export function amount(raw: bigint, decimals: number): Amount {
  return { raw: raw.toString(), decimals, formatted: formatUnits(raw, decimals) };
}

/** A decimal string with its whole part grouped by thousands ("1234567.5" gives "1,234,567.5"), exactly. */
export function grouped(decimal: string): string {
  const [whole, fraction] = decimal.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${fraction ? `.${fraction}` : ''}`;
}

const DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const MAX_UINT256_DIGITS = 78;

/**
 * Parses a decimal string ("1.5") into the smallest unit. Numbers, exponents, signs and more
 * fractional digits than the token has are refused rather than rounded.
 */
export function parseAmount(value: string, decimals: number): bigint {
  const trimmed = value.trim();
  const [whole, fraction = ''] = trimmed.split('.');
  // Trailing zeros round nothing away, so "1.50" fits a token with one decimal. They are trimmed by
  // index, not by a pattern, so a very long run of zeros costs one pass.
  let end = fraction.length;
  while (end > 0 && fraction.charCodeAt(end - 1) === 48) end--;
  const digits = fraction.slice(0, end);
  if (!DECIMAL.test(trimmed) || digits.length > decimals) {
    throw new EvmError(
      'INVALID_INPUT',
      `Amount ${JSON.stringify(value.slice(0, 64))} is not a decimal string with at most ${decimals} decimals`,
      'Pass the amount as a string of digits with an optional fraction, such as "1.5"'
    );
  }
  // A uint256 has 78 digits, so a longer whole part is refused before it is converted.
  const raw = whole.length > MAX_UINT256_DIGITS ? undefined : parseUnits(digits ? `${whole}.${digits}` : whole, decimals);
  if (raw === undefined || raw > maxUint256) {
    throw new EvmError('INVALID_INPUT', `Amount ${JSON.stringify(value.slice(0, 64))} is more than a transaction can carry`, 'Pass a smaller amount');
  }
  return raw;
}

export const MAX_ONCHAIN_TEXT = 256;

/**
 * A token symbol shown inline in a summary is capped much shorter than a general string: a real
 * symbol is a handful of characters, so a long one is a lookalike or an injection payload and is
 * truncated before it reaches the person. The full value stays in structuredContent.
 */
export const MAX_SYMBOL = 24;

// Controls, format characters (bidi overrides and isolates, zero-width, soft hyphen, tag
// characters), line and paragraph separators, and lone surrogates.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;

/**
 * Makes onchain text safe to show: invisible and control characters are removed, whitespace
 * runs become one space, quotes and backslashes are escaped, and the result is at most `max`
 * characters (256 by default), cut with an explicit marker and never inside an escape.
 */
export function onchainText(value: unknown, max = MAX_ONCHAIN_TEXT): string {
  if (value === null || value === undefined) return '';
  const visible = String(value).replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  const tokens = [...visible].map(char => (char === '\\' || char === '"' ? `\\${char}` : char));
  const length = (parts: string[]) => parts.reduce((sum, part) => sum + [...part].length, 0);
  if (length(tokens) <= max) return tokens.join('');
  const marker = ' [truncated]';
  const kept: string[] = [];
  let used = 0;
  for (const token of tokens) {
    const size = [...token].length;
    if (used + size > max - marker.length) break;
    kept.push(token);
    used += size;
  }
  return `${kept.join('')}${marker}`;
}

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 500;

/** One page of a list, and whether more remain. */
export function paginate<T>(items: readonly T[], limit = DEFAULT_LIMIT, offset = 0): { items: T[]; total: number; truncated: boolean } {
  const size = Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
  const start = Math.max(0, Math.floor(offset));
  const page = items.slice(start, start + size);
  return { items: page, total: items.length, truncated: start + page.length < items.length };
}
