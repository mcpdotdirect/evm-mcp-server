/**
 * Which RPC endpoints a chain uses, how they are named in output, and how secrets are kept out
 * of anything returned to a caller.
 *
 * The operator owns the RPC: `EVM_RPC_<chainId>` (comma-separated, tried in order) wins, then the
 * chains file's URLs, then viem's public default. Output never contains an endpoint URL, only its
 * label, because keyed URLs carry API keys in the path or query.
 */
import { type Chain } from 'viem';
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
  const urls = value.split(',').map(url => url.trim()).filter(Boolean);
  return urls.map((url, index) => {
    const label = `${name}#${index + 1}`;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      // The value is a secret; name the variable and position, never the value.
      throw new EvmError('RPC_CONFIG_INVALID', `${label} is not a valid URL`, `Set ${name} to one or more comma-separated http(s) URLs`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new EvmError('RPC_CONFIG_INVALID', `${label} must be an http or https URL`, `Set ${name} to one or more comma-separated http(s) URLs`);
    }
    return { url, label, source: 'env' as const };
  });
}

/** The endpoints for a chain, in the order they are tried. */
export function getEndpoints(chainIdentifier: number | string, env: NodeJS.ProcessEnv = process.env): Endpoint[] {
  const chain: Chain = getChain(chainIdentifier);
  const override = env[`${RPC_ENV_PREFIX}${chain.id}`]?.trim();
  if (override) {
    const endpoints = parseOverride(chain.id, override);
    if (endpoints.length) return endpoints;
  }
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

/** A path segment, query value or password this long is treated as a key wherever it appears. */
const MIN_SECRET_PART = 16;

interface Secret {
  pattern: RegExp;
  replacement: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A part in its raw, decoded and re-encoded forms; a malformed escape keeps the raw form. */
function partForms(raw: string): string[] {
  const forms = [raw];
  try {
    const decoded = decodeURIComponent(raw.replace(/\+/g, ' '));
    forms.push(decoded, decodeURIComponent(raw), encodeURIComponent(decoded));
  } catch {
    // Not valid percent-encoding: the raw form still matches.
  }
  return forms;
}

/**
 * The forms a URL can take in error text: as configured, as `new URL()` normalizes it (lowercase
 * host, resolved dot segments, no userinfo, trailing slash), with or without the scheme. Each
 * matches case-insensitively and maps to the endpoint's label. Path segments, query values and a
 * password of at least MIN_SECRET_PART characters map to the label on their own too, raw, decoded
 * or re-encoded; a shorter key is caught only inside the URL.
 */
function urlSecrets(url: string, label: string): Secret[] {
  const forms = new Set<string>([url]);
  const parts: string[] = [];
  try {
    const parsed = new URL(url);
    if (parsed.username) parts.push(...partForms(parsed.username));
    if (parsed.password) parts.push(...partForms(parsed.password));
    parsed.username = '';
    parsed.password = '';
    forms.add(parsed.href);
    forms.add(parsed.href.replace(/\/$/, ''));
    for (const segment of parsed.pathname.split('/')) if (segment) parts.push(...partForms(segment));
    for (const pair of parsed.search.replace(/^\?/, '').split('&')) {
      const value = pair.slice(pair.indexOf('=') + 1);
      if (value) parts.push(...partForms(value));
    }
  } catch {
    // Not a URL: only the literal form is matched.
  }
  for (const form of [...forms]) {
    const bare = form.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    if (bare.length > 8) forms.add(bare);
  }
  const longParts = new Set(parts.filter(part => part.length >= MIN_SECRET_PART));
  return [
    ...[...forms].map(form => ({ pattern: new RegExp(escapeRegExp(form), 'gi'), replacement: label })),
    ...[...longParts].map(part => ({ pattern: new RegExp(escapeRegExp(part), 'g'), replacement: label })),
  ];
}

/** Every configured secret: RPC override URLs and chains-file URLs map to labels; keys and mnemonics to `[redacted]`. */
function secretsIn(env: NodeJS.ProcessEnv): Secret[] {
  const secrets: Secret[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (name.startsWith(RPC_ENV_PREFIX) && /^\d+$/.test(name.slice(RPC_ENV_PREFIX.length))) {
      value.split(',').map(url => url.trim()).filter(Boolean).forEach((url, index) => {
        secrets.push(...urlSecrets(url, `${name}#${index + 1}`));
      });
    } else if (SECRET_ENV.includes(name) && value.trim().length >= 8) {
      const secret = value.trim();
      if (name === 'EVM_MNEMONIC') {
        // Any run of whitespace between the words still matches, including escaped forms.
        const words = secret.split(/\s+/).map(escapeRegExp);
        secrets.push({ pattern: new RegExp(words.join(MNEMONIC_SEPARATOR), 'gi'), replacement: '[redacted]' });
      } else {
        // Hex keys match in any case and with or without 0x.
        const core = name === 'EVM_PRIVATE_KEY' ? secret.replace(/^0x/i, '') : secret;
        secrets.push({ pattern: new RegExp(`(0x)?${escapeRegExp(core)}`, 'gi'), replacement: '[redacted]' });
      }
    }
  }
  for (const { url, label } of chainsFileUrls()) secrets.push(...urlSecrets(url, label));
  // Longest pattern first, so a whole URL is replaced before a key inside it.
  return secrets.sort((a, b) => b.pattern.source.length - a.pattern.source.length);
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
