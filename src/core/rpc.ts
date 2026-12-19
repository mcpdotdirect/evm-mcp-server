/**
 * Which RPC endpoints a chain uses, how they are named in output, and how secrets are kept out
 * of anything returned to a caller.
 *
 * The operator owns the RPC: `EVM_RPC_<chainId>` (comma-separated, tried in order) wins, then the
 * chains file's URLs, then viem's public default. Output never contains an endpoint URL, only its
 * label, because keyed URLs carry API keys in the path or query.
 */
import { type Chain } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { CHAINS_FILE_ENV, getChain, getChainsFileUrls, isChainFromFile } from './chains.js';
import { EvmError } from './errors.js';

export const RPC_ENV_PREFIX = 'EVM_RPC_';

export type EndpointSource = 'env' | 'chains-file' | 'public';

export interface Endpoint {
  url: string;
  /** How the endpoint appears in output and errors: `EVM_RPC_8453#1`, `EVM_CHAINS_FILE#1` or `public`. */
  label: string;
  source: EndpointSource;
}

function parseOverride(chainId: number, value: string): Endpoint[] {
  const name = `${RPC_ENV_PREFIX}${chainId}`;
  const next = `Set ${name} to one or more comma-separated http(s) URLs`;
  return value.split(',').map((entry, index) => {
    const url = entry.trim();
    const label = `${name}#${index + 1}`;
    if (!url) throw new EvmError('RPC_CONFIG_INVALID', `${label} is empty`, next);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      // The value is a secret; name the variable and position, never the value.
      throw new EvmError('RPC_CONFIG_INVALID', `${label} is not a valid URL`, next);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new EvmError('RPC_CONFIG_INVALID', `${label} must be an http or https URL`, next);
    }
    return { url, label, source: 'env' as const };
  });
}

/**
 * Checks every `EVM_RPC_<chainId>` value, so a malformed override stops the server at startup
 * instead of failing the first call to that chain.
 */
export function validateRpcOverrides(env: NodeJS.ProcessEnv = process.env): void {
  for (const [name, value] of Object.entries(env)) {
    const id = name.startsWith(RPC_ENV_PREFIX) ? name.slice(RPC_ENV_PREFIX.length) : '';
    if (/^\d+$/.test(id) && value !== undefined && value.trim() !== '') parseOverride(Number(id), value);
  }
}

/** The endpoints for a chain, in the order they are tried. */
export function getEndpoints(chainIdentifier: number | string, env: NodeJS.ProcessEnv = process.env): Endpoint[] {
  const chain: Chain = getChain(chainIdentifier);
  const override = env[`${RPC_ENV_PREFIX}${chain.id}`];
  if (override !== undefined && override.trim() !== '') return parseOverride(chain.id, override);
  const fromFile = isChainFromFile(chain.id);
  return chain.rpcUrls.default.http.map((url, index) => ({
    url,
    label: fromFile ? `${CHAINS_FILE_ENV}#${index + 1}` : 'public',
    source: fromFile ? 'chains-file' as const : 'public' as const,
  }));
}

/** Labels for a chain's endpoints, safe to show a caller. */
export function getEndpointLabels(chainIdentifier: number | string, env: NodeJS.ProcessEnv = process.env): string[] {
  return getEndpoints(chainIdentifier, env).map(endpoint => endpoint.label);
}

const SECRET_ENV = ['EVM_PRIVATE_KEY', 'EVM_MNEMONIC', 'ETHERSCAN_API_KEY'];

/**
 * Whitespace, or its escaped form after one or more rounds of JSON encoding (`\n`, `\\n`, `\u000a`).
 */
const MNEMONIC_SEPARATOR = '(?:\\s|\\\\+(?:[nrt]|u00(?:0[9ad]|20)))+';

/** A URL password at least this long is redacted on its own, wherever it appears. */
const MIN_PASSWORD = 6;

interface Secret {
  pattern: RegExp;
  replacement: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether a host label, path segment, query key or query value looks like an API key rather than
 * a word: 8 or more characters mixing letters and digits with no `-` or `.`, an unbroken run of
 * 16 or more letters and digits, or anything of 32 characters or more. Route and network names
 * such as `v2`, `rpc`, `optimism-sepolia` or `ethereum-mainnet-v2` stay readable. A short key
 * made only of letters is caught in a query parameter named like a credential, and inside the
 * full URL, but not on its own in a path.
 */
function isKeyLike(part: string): boolean {
  return (part.length >= 8 && /\d/.test(part) && /[a-z]/i.test(part) && !/[-.]/.test(part))
    || (/^[a-z0-9]{16,}$/i.test(part) && /[a-z]/i.test(part))
    || part.length >= 32;
}

/** Query parameter names whose value is a credential whatever it looks like. */
const CREDENTIAL_PARAM = /key|token|secret|auth|sig|pass/i;

/** A part as configured, percent-decoded (with `+` as a space or not) and re-encoded both ways. */
function partForms(raw: string): string[] {
  const forms = [raw];
  for (const decode of [(text: string) => decodeURIComponent(text.replace(/\+/g, ' ')), decodeURIComponent]) {
    try {
      const decoded = decode(raw);
      forms.push(decoded, encodeURIComponent(decoded), new URLSearchParams([['k', decoded]]).toString().slice(2));
    } catch {
      // Not valid percent-encoding: the raw form still matches.
    }
  }
  return forms;
}

/** A string as it reads inside JSON (`\"`, `\/`, `&`) and inside an HTML error page (`&amp;`). */
function escapedForms(text: string): string[] {
  const json = JSON.stringify(text).slice(1, -1);
  return [text, json, json.replace(/\//g, '\\/'), json.replace(/&/g, '\\u0026'), text.replace(/&/g, '&amp;')];
}

/** The `Authorization: Basic` tokens viem derives from a URL's username and password. */
function basicTokens(username: string, password: string): string[] {
  const pairs = [`${username}:${password}`];
  try {
    pairs.push(`${decodeURIComponent(username)}:${decodeURIComponent(password)}`);
  } catch {
    // viem cannot decode it either.
  }
  return pairs.flatMap(pair => {
    const tokens = [Buffer.from(pair, 'latin1').toString('base64'), Buffer.from(pair, 'utf8').toString('base64')];
    return tokens.flatMap(token => [token, token.replace(/=+$/, '')]);
  });
}

/**
 * The forms a URL can take in error text: as configured, as `new URL()` normalizes it (default
 * port dropped, dot segments resolved, no fragment, with and without userinfo and the trailing
 * slash), and with or without the scheme. The password, the Basic token viem sends, any
 * key-like host label, path segment or query key or value, and the value of a query parameter
 * named like a credential map to the endpoint's label on their own too, so a server echoing only
 * `/v2/<key>` or a header leaks nothing.
 */
function urlSecrets(url: string, label: string): Secret[] {
  const forms = new Set<string>([url]);
  const parts = new Set<string>();
  const tokens = new Set<string>();
  try {
    const parsed = new URL(url);
    forms.add(parsed.href);
    parsed.hash = '';
    forms.add(parsed.href);
    const { username, password } = parsed;
    if (username || password) {
      for (const token of basicTokens(username, password)) tokens.add(token);
      if (password.length >= MIN_PASSWORD) partForms(password).forEach(form => parts.add(form));
      if (isKeyLike(username)) partForms(username).forEach(form => parts.add(form));
      parsed.username = '';
      parsed.password = '';
      forms.add(parsed.href);
    }
    const candidates = [...parsed.hostname.split('.'), ...parsed.pathname.split('/'), ...parsed.search.replace(/^\?/, '').split(/[&=]/)];
    for (const candidate of candidates) {
      const variants = partForms(candidate);
      if (variants.some(isKeyLike)) variants.forEach(form => parts.add(form));
    }
    for (const [name, value] of parsed.searchParams) {
      if (CREDENTIAL_PARAM.test(name) && value.length >= 4) {
        for (const form of [value, ...partForms(encodeURIComponent(value))]) parts.add(form);
      }
    }
  } catch {
    // Not a URL: only the literal form is matched.
  }
  for (const form of [...forms]) {
    const unslashed = form.replace(/\/$/, '');
    forms.add(unslashed);
    const bare = unslashed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    if (bare.length > 8) forms.add(bare);
  }
  const matchAnyCase = [...forms, ...parts].flatMap(escapedForms).filter(Boolean);
  return [
    ...[...new Set(matchAnyCase)].map(text => ({ pattern: new RegExp(escapeRegExp(text), 'gi'), replacement: label })),
    // base64 is case-sensitive.
    ...[...tokens].map(token => ({ pattern: new RegExp(escapeRegExp(token), 'g'), replacement: label })),
  ];
}

/** A mnemonic as BIP-39 reads it: NFKD, lowercase words, one space between them. */
export function normalizeMnemonic(text: string): string {
  return text.normalize('NFKD').trim().split(/\s+/).map(word => word.toLowerCase()).join(' ');
}

const derivedKeys = new Map<string, string | null>();

/** The private key derived from EVM_MNEMONIC, cached, or null when it cannot be derived. */
function mnemonicKey(mnemonic: string, accountIndex: string | undefined): string | null {
  const cacheKey = `${accountIndex ?? '0'} ${mnemonic}`;
  if (!derivedKeys.has(cacheKey)) {
    let key: string | null = null;
    try {
      const privateKey = mnemonicToAccount(mnemonic, { accountIndex: Number.parseInt(accountIndex?.trim() || '0', 10) }).getHdKey().privateKey;
      if (privateKey) key = Buffer.from(privateKey).toString('hex');
    } catch {
      // An invalid mnemonic has no key to leak.
    }
    derivedKeys.set(cacheKey, key);
  }
  return derivedKeys.get(cacheKey) ?? null;
}

/** A hex private key in any case, with or without 0x. */
function hexKeySecret(key: string): Secret {
  return { pattern: new RegExp(`(?:0x)?${escapeRegExp(key.replace(/^0x/i, ''))}`, 'gi'), replacement: '[redacted]' };
}

/** Every configured secret: RPC override URLs and chains-file URLs map to labels; keys and mnemonics to `[redacted]`. */
function secretsIn(env: NodeJS.ProcessEnv): Secret[] {
  const secrets: Secret[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (name.startsWith(RPC_ENV_PREFIX) && /^\d+$/.test(name.slice(RPC_ENV_PREFIX.length))) {
      value.split(',').forEach((url, index) => {
        if (url.trim()) secrets.push(...urlSecrets(url.trim(), `${name}#${index + 1}`));
      });
    } else if (name === 'EVM_SIGNER_URL') {
      if (value.trim()) secrets.push(...urlSecrets(value.trim(), 'EVM_SIGNER_URL'));
    } else if (SECRET_ENV.includes(name) && value.trim().length >= 8) {
      const secret = value.trim();
      if (name === 'EVM_MNEMONIC') {
        // Any run of whitespace between the words still matches, including escaped forms.
        const words = secret.split(/\s+/).map(escapeRegExp);
        secrets.push({ pattern: new RegExp(words.join(MNEMONIC_SEPARATOR), 'gi'), replacement: '[redacted]' });
        const derived = mnemonicKey(normalizeMnemonic(secret), env.EVM_ACCOUNT_INDEX);
        if (derived) secrets.push(hexKeySecret(derived));
      } else if (name === 'EVM_PRIVATE_KEY') {
        secrets.push(hexKeySecret(secret));
      } else {
        const forms = new Set(partForms(secret).flatMap(escapedForms));
        for (const form of forms) secrets.push({ pattern: new RegExp(escapeRegExp(form), 'gi'), replacement: '[redacted]' });
      }
    }
  }
  for (const { url, label } of chainsFileUrls()) secrets.push(...urlSecrets(url, label));
  // Longest pattern first, so a whole URL is replaced before a key inside it.
  return secrets.sort((a, b) => b.pattern.source.length - a.pattern.source.length);
}

/** An error's message with every configured secret removed, for a log line. */
export function redactedMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

/**
 * Removes configured RPC URLs (env and chains file, in any normalized form), private keys,
 * mnemonics and the Etherscan key from text bound for a caller.
 */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return secretRedactor(env)(text);
}

/**
 * Builds the patterns once and returns a function that applies them, for callers redacting many
 * strings from one result. Patterns are rebuilt per call so a changed environment takes effect.
 */
export function secretRedactor(env: NodeJS.ProcessEnv = process.env): (text: string) => string {
  const secrets = secretsIn(env);
  return text => {
    let out = text;
    for (const { pattern, replacement } of secrets) out = out.replace(pattern, replacement);
    return out;
  };
}

function chainsFileUrls(): Array<{ url: string; label: string }> {
  try {
    return getChainsFileUrls();
  } catch {
    // A broken chains file already stops the server at startup; redaction must never throw.
    return [];
  }
}
