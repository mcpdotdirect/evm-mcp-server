import { readFileSync } from 'node:fs';
import { defineChain, type Chain } from 'viem';
import * as viemChains from 'viem/chains';
import { z } from 'zod';
import { EvmError } from './errors.js';

/** The chain tools use when the caller gives no network. Omitting it is a documented default, not a fallback. */
export const DEFAULT_CHAIN_ID = 1;

/** Path to a JSON file of extra chains, for chains viem does not ship or to replace one it does. */
export const CHAINS_FILE_ENV = 'EVM_CHAINS_FILE';

/**
 * Names accepted for a chain, kept from v2 so existing calls still resolve. Any viem export name
 * (`arbitrumSepolia`, `hyperEvm`, case-insensitive) and any chain id in viem or the chains file
 * also resolve.
 */
export const networkNameMap: Readonly<Record<string, number>> = {
  // Mainnets
  'ethereum': 1,
  'mainnet': 1,
  'eth': 1,
  'optimism': 10,
  'op': 10,
  'arbitrum': 42161,
  'arb': 42161,
  'arbitrum-nova': 42170,
  'arbitrumnova': 42170,
  'base': 8453,
  'polygon': 137,
  'matic': 137,
  'polygon-zkevm': 1101,
  'polygonzkevm': 1101,
  'avalanche': 43114,
  'avax': 43114,
  'binance': 56,
  'bsc': 56,
  'zksync': 324,
  'linea': 59144,
  'celo': 42220,
  'gnosis': 100,
  'xdai': 100,
  'fantom': 250,
  'ftm': 250,
  'filecoin': 314,
  'fil': 314,
  'moonbeam': 1284,
  'moonriver': 1285,
  'cronos': 25,
  'scroll': 534352,
  'mantle': 5000,
  'manta': 169,
  'lumia': 994873017,
  'blast': 81457,
  'fraxtal': 252,
  'mode': 34443,
  'metis': 1088,
  'kroma': 255,
  'zora': 7777777,
  'aurora': 1313161554,
  'canto': 7700,
  'flow': 747,
  
  // Testnets
  'sepolia': 11155111,
  'optimism-sepolia': 11155420,
  'optimismsepolia': 11155420,
  'arbitrum-sepolia': 421614,
  'arbitrumsepolia': 421614,
  'base-sepolia': 84532,
  'basesepolia': 84532,
  'polygon-amoy': 80002,
  'polygonamoy': 80002,
  'avalanche-fuji': 43113,
  'avalanchefuji': 43113,
  'fuji': 43113,
  'bsc-testnet': 97,
  'bsctestnet': 97,
  'zksync-sepolia': 300,
  'zksyncsepolia': 300,
  'linea-sepolia': 59141,
  'lineasepolia': 59141,
  'lumia-testnet': 1952959480,
  'scroll-sepolia': 534351,
  'scrollsepolia': 534351,
  'mantle-sepolia': 5003,
  'mantlesepolia': 5003,
  'manta-sepolia': 3441006,
  'mantasepolia': 3441006,
  'blast-sepolia': 168587773,
  'blastsepolia': 168587773,
  'fraxtal-testnet': 2522,
  'fraxtaltestnet': 2522,
  'mode-testnet': 919,
  'modetestnet': 919,
  'metis-sepolia': 59902,
  'metissepolia': 59902,
  'kroma-sepolia': 2358,
  'kromasepolia': 2358,
  'zora-sepolia': 999999999,
  'zorasepolia': 999999999,
  'celo-alfajores': 44787,
  'celoalfajores': 44787,
  'alfajores': 44787,
  'flow-testnet': 545,
  'filecoin-calibration': 314159,
  // Added in v3 (#41, #42 and #29 asked for these; viem now ships them)
  'megaeth': 4326,
  'megaeth-testnet': 6343,
  'plasma': 9745,
  'plasma-testnet': 9746,
  'xlayer': 196,
  'xlayer-testnet': 1952,
  // viem export names of networks that renamed their token, so they lose their id to the new
  // export; same network, same id, kept so the old names still resolve
  'klaytn': 8217, // Kaia
  'klaytnbaobab': 1001, // Kairos
  'omni': 166, // Nomina
  'weavevmalphanet': 9496, // Load Alphanet
};

const ChainsFileSchema = z.object({
  chains: z.array(z.object({
    id: z.number().int().positive(),
    name: z.string().min(1),
    aliases: z.array(z.string().min(1)).default([]),
    nativeCurrency: z.object({
      name: z.string().min(1),
      symbol: z.string().min(1),
      decimals: z.number().int().min(0).max(36),
    }),
    rpcUrls: z.array(z.string().url().refine(url => /^https?:$/.test(new URL(url).protocol), 'must be an http or https URL')).min(1),
    blockExplorer: z.string().url().optional(),
    testnet: z.boolean().optional(),
  })),
});

interface Registry {
  byId: Map<number, Chain>;
  byName: Map<string, number>;
  /** Ids whose chain came from the chains file, so its URLs are the operator's and may be keyed. */
  fromFile: Set<number>;
}

let registry: Registry | undefined;

function isChain(value: unknown): value is Chain {
  return typeof value === 'object' && value !== null && 'id' in value && 'rpcUrls' in value && 'nativeCurrency' in value;
}

function loadChainsFile(path: string): z.infer<typeof ChainsFileSchema>['chains'] {
  const next = `Fix the file named by ${CHAINS_FILE_ENV}, or unset it`;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new EvmError('CHAIN_CONFIG_INVALID', `Cannot read chains file ${path}: ${error instanceof Error ? error.message : String(error)}`, next);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes the file, whose RPC URLs may carry keys that redaction cannot
    // know yet, because the registry it learns them from failed to load.
    throw new EvmError('CHAIN_CONFIG_INVALID', `Cannot read chains file ${path}: it is not valid JSON`, next);
  }
  const parsed = ChainsFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new EvmError('CHAIN_CONFIG_INVALID', `Invalid chains file ${path}: ${issue.path.join('.')}: ${issue.message}`, next);
  }
  return parsed.data.chains;
}

/**
 * Where viem exports several chains under one id, the export to use. Other collisions resolve
 * to the export name that sorts first (`base` before `basePreconf`).
 */
const PREFERRED_EXPORTS: Readonly<Record<number, string>> = {
  999: 'hyperEvm', // not wanchainTestnet or zoraTestnet
  1952: 'xLayerTestnet', // not the retired x1Testnet
};

/**
 * Chains viem still exports whose networks are shut down: Goerli, Holesky, and the rollup
 * testnets that settled on them (Optimism, Base, Arbitrum, Linea and Metis Goerli, Morph
 * Holesky) plus Polygon Mumbai.
 */
const RETIRED_CHAIN_IDS: ReadonlySet<number> = new Set([5, 17000, 420, 84531, 421613, 59140, 599, 2810, 80001]);

/**
 * True when two viem exports sharing an id describe one network (a rename, or a preconf
 * endpoint): both testnets or both not, with the same native currency. Under id 999 viem also
 * exports Zora's and Wanchain's old testnets; their names must not reach HyperEVM mainnet.
 */
function sameNetwork(a: Chain, b: Chain): boolean {
  return a === b || (Boolean(a.testnet) === Boolean(b.testnet) && a.nativeCurrency.symbol === b.nativeCurrency.symbol);
}

/**
 * True when a URL is a public https endpoint. viem also ships dev chains (anvil, hardhat,
 * localhost) whose RPC is http://127.0.0.1:8545; registering those would let any caller point the
 * server at a loopback or private address, so they resolve only when the chains file adds them.
 */
export function isPublicHttpsUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
  }
  if (host.includes(':')) {
    return !(host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80') || host.startsWith('::ffff:'));
  }
  return true;
}

/** Builds the registry: every viem chain with a public https RPC, then the chains file on top. */
function buildRegistry(env: NodeJS.ProcessEnv): Registry {
  const byId = new Map<number, Chain>();
  const byName = new Map<string, number>();
  const fromFile = new Set<number>();

  const exports = (Object.entries(viemChains) as Array<[string, unknown]>)
    .filter((entry): entry is [string, Chain] => isChain(entry[1]))
    .filter(([, chain]) => chain.rpcUrls.default.http.every(isPublicHttpsUrl) && !RETIRED_CHAIN_IDS.has(chain.id))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, chain] of exports) {
    const preferred = PREFERRED_EXPORTS[chain.id];
    if (preferred ? key === preferred : !byId.has(chain.id)) byId.set(chain.id, chain);
  }
  // An export name resolves only to its own network; a name whose chain lost its id is unknown.
  for (const [key, chain] of exports) {
    const kept = byId.get(chain.id);
    if (kept && sameNetwork(chain, kept) && !byName.has(key.toLowerCase())) byName.set(key.toLowerCase(), chain.id);
  }
  for (const [name, id] of Object.entries(networkNameMap)) byName.set(name, id);

  const file = env[CHAINS_FILE_ENV]?.trim();
  if (file) {
    const entries = loadChainsFile(file);
    assertNoDuplicates(file, entries);
    for (const entry of entries) {
      fromFile.add(entry.id);
      byId.set(entry.id, defineChain({
        id: entry.id,
        name: entry.name,
        nativeCurrency: entry.nativeCurrency,
        rpcUrls: { default: { http: entry.rpcUrls } },
        ...(entry.blockExplorer ? { blockExplorers: { default: { name: 'Explorer', url: entry.blockExplorer } } } : {}),
        ...(entry.testnet !== undefined ? { testnet: entry.testnet } : {}),
      }));
      // A file name or alias may deliberately shadow a v2 name or viem export name.
      for (const name of [entry.name, ...entry.aliases]) byName.set(name.toLowerCase(), entry.id);
    }
  }
  return { byId, byName, fromFile };
}

function assertNoDuplicates(path: string, entries: z.infer<typeof ChainsFileSchema>['chains']): void {
  const next = `Fix the file named by ${CHAINS_FILE_ENV}, or unset it`;
  const ids = new Set<number>();
  const names = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) {
      throw new EvmError('CHAIN_CONFIG_INVALID', `Invalid chains file ${path}: duplicate chain id ${entry.id}`, next);
    }
    ids.add(entry.id);
    for (const name of [entry.name, ...entry.aliases].map(n => n.toLowerCase())) {
      if (names.has(name)) {
        throw new EvmError('CHAIN_CONFIG_INVALID', `Invalid chains file ${path}: duplicate name "${name}"`, next);
      }
      names.add(name);
    }
  }
}

function getRegistry(): Registry {
  registry ??= buildRegistry(process.env);
  return registry;
}

/**
 * Builds the registry now, so a broken chains file fails at startup with its code and next step
 * rather than inside the first tool call. Later lookups reuse it.
 */
export function loadChainRegistry(): void {
  getRegistry();
}

/** Rebuilds the registry from the given environment. For tests and config reloads. */
export function resetChainRegistry(env: NodeJS.ProcessEnv = process.env): void {
  registry = buildRegistry(env);
}

function unknownChain(chainIdentifier: number | string): EvmError {
  return new EvmError(
    'CHAIN_UNKNOWN',
    `Unsupported network: ${chainIdentifier}`,
    `Use a chain id or a name that the chains tool lists, or add the chain to the JSON file named by ${CHAINS_FILE_ENV}`
  );
}

function assertValidChainId(chainId: number, chainIdentifier: number | string): number {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw unknownChain(chainIdentifier);
  }
  return chainId;
}

/**
 * Resolves a chain identifier (number or string) to a chain ID.
 * A well-formed numeric id passes through even when no chain is registered for it, because
 * Etherscan V2 covers chains the registry does not; getChain and getRpcUrl still reject it.
 * @throws EvmError CHAIN_UNKNOWN for an unrecognised name (never mainnet) or an invalid id
 */
export function resolveChainId(chainIdentifier: number | string): number {
  if (typeof chainIdentifier === 'number') {
    return assertValidChainId(chainIdentifier, chainIdentifier);
  }

  const networkName = chainIdentifier.trim().toLowerCase();
  const chainId = getRegistry().byName.get(networkName);
  if (chainId !== undefined) {
    return chainId;
  }

  if (/^\d+$/.test(networkName)) {
    return assertValidChainId(Number(networkName), chainIdentifier);
  }

  throw unknownChain(chainIdentifier);
}

/**
 * Returns the chain for a chain ID, network name, or chain ID as a string ("10").
 * @throws EvmError CHAIN_UNKNOWN if no chain is registered for it
 */
export function getChain(chainIdentifier: number | string = DEFAULT_CHAIN_ID): Chain {
  const chain = getRegistry().byId.get(resolveChainId(chainIdentifier));
  if (!chain) {
    throw unknownChain(chainIdentifier);
  }
  return chain;
}

/** True when the chain was added or replaced by the chains file. */
export function isChainFromFile(chainId: number): boolean {
  return getRegistry().fromFile.has(chainId);
}

/** Every chains-file RPC URL with its label (`EVM_CHAINS_FILE#1`), for redaction. */
export function getChainsFileUrls(): Array<{ url: string; label: string }> {
  const { byId, fromFile } = getRegistry();
  return [...fromFile].flatMap(id => (byId.get(id)?.rpcUrls.default.http ?? []).map((url, index) => ({ url, label: `${CHAINS_FILE_ENV}#${index + 1}` })));
}

/**
 * Returns the chain's default RPC URL: the chains file's first URL, or viem's public default.
 * @throws EvmError CHAIN_UNKNOWN if no chain is registered for it
 */
export function getRpcUrl(chainIdentifier: number | string = DEFAULT_CHAIN_ID): string {
  const rpcUrl = getChain(chainIdentifier).rpcUrls.default.http[0];
  if (!rpcUrl) {
    throw unknownChain(chainIdentifier);
  }
  return rpcUrl;
}

const viemExportNames = new Set(Object.keys(viemChains).map(key => key.toLowerCase()));

function isViemExportName(name: string): boolean {
  return viemExportNames.has(name);
}

/**
 * The curated network names (the v2 names plus chains-file aliases), without short aliases.
 * Every viem chain also resolves by id or export name; listing all of them would cost an agent
 * hundreds of lines of context.
 */
export function getSupportedNetworks(): string[] {
  const names = new Set(Object.keys(networkNameMap));
  const { byName } = getRegistry();
  for (const [name] of byName) {
    if (!Object.hasOwn(networkNameMap, name) && !isViemExportName(name)) names.add(name);
  }
  return [...names].filter(name => name.length > 2).sort();
}

/** The number of distinct chains that resolve, viem's and the chains file's. */
export function getSupportedChainCount(): number {
  return getRegistry().byId.size;
}


export interface ChainEntry {
  id: number;
  name: string;
  /** Every name and alias that resolves to the chain, lowercase. */
  names: string[];
  nativeSymbol: string;
  testnet: boolean;
  /** Added or replaced by the chains file. */
  fromFile: boolean;
}

/** Every chain that resolves, by id, with the names it answers to. */
export function listChains(): ChainEntry[] {
  const { byId, byName, fromFile } = getRegistry();
  const namesById = new Map<number, string[]>();
  for (const [name, id] of byName) {
    const names = namesById.get(id) ?? [];
    names.push(name);
    namesById.set(id, names);
  }
  return [...byId.values()]
    .sort((a, b) => a.id - b.id)
    .map(chain => ({
      id: chain.id,
      name: chain.name,
      names: (namesById.get(chain.id) ?? []).sort(),
      nativeSymbol: chain.nativeCurrency.symbol,
      testnet: Boolean(chain.testnet),
      fromFile: fromFile.has(chain.id),
    }));
}
