/**
 * Verified source and ABIs from block explorers: Etherscan V2 when ETHERSCAN_API_KEY is set,
 * Sourcify's v2 API (keyless), and the chain's Blockscout instance where viem lists one. Answers
 * are untrusted text from a third party; callers sanitize names before showing them.
 */
import { getAddress, toFunctionSelector, type Abi, type AbiFunction, type Address, type Hex } from 'viem';
import { getChain } from './chains.js';
import { onchainText } from './output.js';
import { redactSecrets } from './rpc.js';

export type SourceProvider = 'etherscan' | 'sourcify' | 'blockscout';

export interface SourceFile {
  path: string;
  content: string;
}

export interface VerifiedContract {
  address: Address;
  chainId: number;
  name: string;
  compiler?: string;
  abi: Abi;
  files: SourceFile[];
  provider: SourceProvider;
  /** Sourcify's match level; `exact` means the metadata hash matches too. */
  match?: 'exact' | 'partial';
  /** Implementation addresses when the explorer recognised a proxy. */
  implementations: Address[];
  proxyKind?: string;
}

export interface LookupAttempt {
  provider: SourceProvider;
  outcome: 'verified' | 'not verified' | 'unavailable' | 'skipped';
  /** Why an explorer was skipped or unavailable; sanitized, and never contains a key. */
  reason?: string;
}

export interface LookupResult {
  contract?: VerifiedContract;
  attempts: LookupAttempt[];
}

const TIMEOUT_MS = 10_000;
/** Larger answers are refused rather than held in memory; real verified sources are far smaller. */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/**
 * How long an answer that can change is trusted: "not verified" (the contract may be verified
 * later) and a proxy's implementation (it may be upgraded). Other verified answers are kept.
 */
const CHANGEABLE_TTL_MS = 10 * 60_000;
const MAX_CACHED = 256;
const SOURCIFY = 'https://sourcify.dev/server/v2';
const ETHERSCAN = 'https://api.etherscan.io/v2/api';

export type ExplorerFetch = (url: string, init: RequestInit) => Promise<Response>;

const globalFetch: ExplorerFetch = (url, init) => fetch(url, init);
let explorerFetch: ExplorerFetch = globalFetch;

/** Replaces the fetch explorers use; no argument restores the global fetch. For tests. */
export function setExplorerFetch(fetcher?: ExplorerFetch): void {
  explorerFetch = fetcher ?? globalFetch;
  cache.clear();
}

class NotVerified extends Error {}

/** The body as text, read a chunk at a time and abandoned once it passes MAX_RESPONSE_BYTES. */
async function readCapped(response: Response): Promise<string> {
  const tooLarge = () => new Error('the answer is too large');
  if (Number(response.headers.get('content-length') ?? 0) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function getJson(url: string | URL): Promise<{ status: number; body: unknown }> {
  const response = await explorerFetch(String(url), { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
  const text = await readCapped(response);
  let body: unknown = undefined;
  try {
    body = JSON.parse(text);
  } catch {
    // A non-JSON body (an HTML error page) counts as unavailable below.
  }
  return { status: response.status, body };
}

function asAbi(value: unknown): Abi {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) throw new Error('the ABI is not an array');
  return parsed as Abi;
}

function addresses(values: unknown): Address[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap(value => {
    const raw = typeof value === 'string' ? value : (value as { address?: unknown; address_hash?: unknown })?.address ?? (value as { address_hash?: unknown })?.address_hash;
    return typeof raw === 'string' && /^0x[0-9a-fA-F]{40}$/.test(raw) ? [getAddress(raw)] : [];
  });
}

function filesFrom(sources: unknown): SourceFile[] {
  if (!sources || typeof sources !== 'object') return [];
  return Object.entries(sources as Record<string, { content?: unknown }>)
    .filter(([, file]) => typeof file?.content === 'string')
    .map(([path, file]) => ({ path, content: file.content as string }));
}

async function fromEtherscan(chainId: number, address: Address, apiKey: string): Promise<VerifiedContract> {
  const url = new URL(ETHERSCAN);
  for (const [key, value] of Object.entries({ chainid: String(chainId), module: 'contract', action: 'getsourcecode', address, apikey: apiKey })) {
    url.searchParams.set(key, value);
  }
  const { body } = await getJson(url);
  const reply = body as { status?: string; result?: unknown } | undefined;
  const entry = Array.isArray(reply?.result) ? (reply.result[0] as Record<string, string>) : undefined;
  if (reply?.status !== '1' || !entry) throw new Error(typeof reply?.result === 'string' ? reply.result : 'unexpected reply');
  if (!entry.ABI || /not verified/i.test(entry.ABI) || !entry.SourceCode) throw new NotVerified();
  let files: SourceFile[];
  const source = entry.SourceCode.trim();
  if (source.startsWith('{')) {
    const json = JSON.parse(source.startsWith('{{') ? source.slice(1, -1) : source) as { sources?: unknown };
    files = filesFrom(json.sources ?? json);
  } else {
    files = [{ path: `${entry.ContractName || 'Contract'}.sol`, content: source }];
  }
  return {
    address, chainId, provider: 'etherscan',
    name: entry.ContractName ?? '',
    compiler: entry.CompilerVersion || undefined,
    abi: asAbi(entry.ABI),
    files,
    implementations: entry.Proxy === '1' ? addresses([entry.Implementation]) : [],
    proxyKind: entry.Proxy === '1' ? 'proxy' : undefined,
  };
}

async function fromSourcify(chainId: number, address: Address): Promise<VerifiedContract> {
  const { status, body } = await getJson(`${SOURCIFY}/contract/${chainId}/${address}?fields=abi,sources,compilation,proxyResolution`);
  if (status === 404) throw new NotVerified();
  const reply = body as {
    match?: string; abi?: unknown; sources?: unknown;
    compilation?: { name?: string; compilerVersion?: string };
    proxyResolution?: { isProxy?: boolean; proxyType?: string; implementations?: unknown };
  } | undefined;
  if (status !== 200) throw new Error(`status ${status}`);
  if (!reply?.abi) throw new Error('the answer has no ABI');
  const proxy = reply.proxyResolution;
  return {
    address, chainId, provider: 'sourcify',
    name: reply.compilation?.name ?? '',
    compiler: reply.compilation?.compilerVersion,
    abi: asAbi(reply.abi),
    files: filesFrom(reply.sources),
    match: reply.match === 'exact_match' ? 'exact' : 'partial',
    implementations: proxy?.isProxy ? addresses(proxy.implementations) : [],
    proxyKind: proxy?.isProxy ? proxy.proxyType ?? 'proxy' : undefined,
  };
}

/** The Blockscout instance viem lists for a chain, if any. */
export function blockscoutUrl(chainId: number): string | undefined {
  let explorers: Record<string, { name: string; url: string }> | undefined;
  try {
    explorers = getChain(chainId).blockExplorers as typeof explorers;
  } catch {
    return undefined;
  }
  const found = Object.values(explorers ?? {}).find(explorer => /blockscout/i.test(`${explorer.name} ${explorer.url}`));
  return found?.url.replace(/\/+$/, '');
}

async function fromBlockscout(chainId: number, address: Address, base: string): Promise<VerifiedContract> {
  const { status, body } = await getJson(`${base}/api/v2/smart-contracts/${address}`);
  if (status === 404) throw new NotVerified();
  const reply = body as {
    name?: string; compiler_version?: string; abi?: unknown; source_code?: string; file_path?: string;
    is_verified?: boolean; is_fully_verified?: boolean; is_partially_verified?: boolean; proxy_type?: string | null;
    additional_sources?: Array<{ file_path?: string; source_code?: string }>; implementations?: unknown;
  } | undefined;
  if (status !== 200 || !reply) throw new Error(`status ${status}`);
  if (reply.is_verified === false || !reply.abi || !reply.source_code) throw new NotVerified();
  const files: SourceFile[] = [{ path: reply.file_path || `${reply.name || 'Contract'}.sol`, content: reply.source_code }];
  for (const extra of reply.additional_sources ?? []) {
    if (extra.file_path && typeof extra.source_code === 'string') files.push({ path: extra.file_path, content: extra.source_code });
  }
  const implementations = addresses(reply.implementations);
  return {
    address, chainId, provider: 'blockscout',
    name: reply.name ?? '',
    compiler: reply.compiler_version,
    abi: asAbi(reply.abi),
    files,
    match: reply.is_fully_verified ? 'exact' : reply.is_partially_verified ? 'partial' : undefined,
    implementations,
    proxyKind: implementations.length ? reply.proxy_type || 'proxy' : undefined,
  };
}

/** Whether a lookup found verified source: null when it found none but an explorer did not answer. */
export function verificationState({ contract, attempts }: LookupResult): boolean | null {
  if (contract) return true;
  return attempts.some(attempt => attempt.outcome === 'unavailable') ? null : false;
}

const cache = new Map<string, { result: Promise<LookupResult>; expires: number }>();

/**
 * Finds verified source for a contract, trying Etherscan (with a key), then Sourcify, then
 * Blockscout. Every attempt is reported, so a caller can say where it looked. A verified answer
 * is kept for the process, since it does not change for a deployed address, except a proxy's,
 * whose implementation can be upgraded; that and "not verified" are kept for ten minutes, and an
 * answer where an explorer was unavailable is not kept. The cache holds at most 256 contracts,
 * dropping the oldest.
 */
export function findVerifiedContract(chainId: number, address: Address): Promise<LookupResult> {
  const key = `${chainId}:${address.toLowerCase()}`;
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = lookup(chainId, getAddress(address));
  cache.delete(key);
  cache.set(key, { result, expires: Number.POSITIVE_INFINITY });
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  result.then(
    ({ contract, attempts }) => {
      const entry = cache.get(key);
      if (entry?.result !== result) return;
      if (contract) {
        if (contract.proxyKind) entry.expires = Date.now() + CHANGEABLE_TTL_MS;
      } else if (attempts.some(attempt => attempt.outcome === 'unavailable')) cache.delete(key);
      else entry.expires = Date.now() + CHANGEABLE_TTL_MS;
    },
    () => {
      if (cache.get(key)?.result === result) cache.delete(key);
    },
  );
  return result;
}

async function lookup(chainId: number, address: Address): Promise<LookupResult> {
  const attempts: LookupAttempt[] = [];
  const apiKey = process.env.ETHERSCAN_API_KEY?.trim();
  const blockscout = blockscoutUrl(chainId);
  const providers: Array<[SourceProvider, (() => Promise<VerifiedContract>) | string]> = [
    ['etherscan', apiKey ? () => fromEtherscan(chainId, address, apiKey) : 'no ETHERSCAN_API_KEY'],
    ['sourcify', () => fromSourcify(chainId, address)],
    ['blockscout', blockscout ? () => fromBlockscout(chainId, address, blockscout) : 'no Blockscout instance for this chain'],
  ];
  for (const [provider, attempt] of providers) {
    if (typeof attempt === 'string') {
      attempts.push({ provider, outcome: 'skipped', reason: attempt });
      continue;
    }
    try {
      const contract = await attempt();
      attempts.push({ provider, outcome: 'verified' });
      return { contract, attempts };
    } catch (error) {
      if (error instanceof NotVerified) attempts.push({ provider, outcome: 'not verified' });
      else attempts.push({ provider, outcome: 'unavailable', reason: error instanceof Error ? onchainText(redactSecrets(error.message).slice(0, 120)) : 'error' });
    }
  }
  return { attempts };
}

/** A function a verified ABI declares for a selector, with the contract that declares it. */
export interface VerifiedFunction {
  item: AbiFunction;
  abi: Abi;
  provider: SourceProvider;
  address: Address;
}

/** The selector of a verified ABI entry, or undefined when the entry's types do not parse. */
function selectorOf(item: AbiFunction): Hex | undefined {
  try {
    return toFunctionSelector(item);
  } catch {
    return undefined;
  }
}

/**
 * The functions with `selector` in the verified ABI of a contract and of up to three
 * implementations an explorer reports for it, in that order. `verified` says whether any of them
 * has verified source, and `explorerUnavailable` whether an explorer failed to answer, in which
 * case a later call may find more.
 */
export async function verifiedFunctions(chainId: number, address: Address, selector: Hex): Promise<{ matches: VerifiedFunction[]; verified: boolean; explorerUnavailable: boolean }> {
  const target = await findVerifiedContract(chainId, address);
  const lookups = [target, ...await Promise.all((target.contract?.implementations ?? []).slice(0, 3).map(implementation => findVerifiedContract(chainId, implementation)))];
  const matches = lookups.flatMap(({ contract }) => (contract?.abi ?? [])
    .filter((entry): entry is AbiFunction => entry.type === 'function' && selectorOf(entry) === selector)
    .map(item => ({ item, abi: contract!.abi, provider: contract!.provider, address: contract!.address })));
  return {
    matches,
    verified: lookups.some(({ contract }) => contract),
    explorerUnavailable: lookups.some(({ attempts }) => attempts.some(attempt => attempt.outcome === 'unavailable')),
  };
}
