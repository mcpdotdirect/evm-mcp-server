import { 
  createPublicClient, 
  createWalletClient, 
  fallback,
  http, 
  shouldThrow as defaultShouldThrow,
  type PublicClient,
  type Transport,
  type WalletClient,
  type Hex,
  type Address
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getChain } from '../chains.js';
import { getEndpoints, type Endpoint } from '../rpc.js';
import { assertSigningEnabled } from '../signing.js';

// Cache for clients to avoid recreating them for each request
const clientCache = new Map<string, PublicClient>();

/**
 * Builds the viem transport for a chain's endpoints. The test suite swaps it for a fixture replay
 * and scripts/record-fixture.ts for a recorder.
 */
export type TransportProvider = (endpoints: Endpoint[], chainId: number) => Transport;

/**
 * A node that answers with a revert has answered: moving to the next endpoint would repeat the
 * call for nothing. viem's default only recognises a few revert messages, so any code 3 reply or
 * revert wording also stops the failover.
 */
export function isAnswerNotFailure(error: Error): boolean {
  const seen = new Set<Error>();
  for (let current: unknown = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (defaultShouldThrow(current) || (current as { code?: unknown }).code === 3) return true;
    // Transport errors quote the URL and request body, which may say "revert" for other reasons.
    if (TRANSPORT_ERRORS.has(current.name)) continue;
    const { details, shortMessage } = current as { details?: string; shortMessage?: string };
    if (/revert/i.test(details ?? shortMessage ?? current.message)) return true;
  }
  return false;
}

const TRANSPORT_ERRORS = new Set(['HttpRequestError', 'TimeoutError', 'WebSocketRequestError', 'SocketClosedError']);

/** One endpoint is plain HTTP; several fail over in order, each retried before moving on. */
const httpTransport: TransportProvider = (endpoints) =>
  endpoints.length === 1
    ? http(endpoints[0].url)
    : fallback(endpoints.map(endpoint => http(endpoint.url)), { rank: false, shouldThrow: isAnswerNotFailure });
let transportProvider: TransportProvider = httpTransport;

/** Replaces the transport for every client created after this call; no argument restores HTTP. */
export function setTransportProvider(provider?: TransportProvider): void {
  transportProvider = provider ?? httpTransport;
  clientCache.clear();
}

/**
 * Get a public client for a specific network
 */
export function getPublicClient(network = 'ethereum'): PublicClient {
  const chain = getChain(network);
  const endpoints = getEndpoints(chain.id);
  // Keyed by chain and endpoints, so "base" and "8453" share a client and a changed override does not reuse a stale one.
  const cacheKey = `${chain.id} ${endpoints.map(endpoint => endpoint.url).join(' ')}`;

  const cached = clientCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const client = createPublicClient({
    chain,
    transport: transportProvider(endpoints, chain.id)
  });
  
  // Cache the client
  clientCache.set(cacheKey, client);
  
  return client;
}

/**
 * Create a wallet client for a specific network and private key
 */
export function getWalletClient(privateKey: Hex, network = 'ethereum'): WalletClient {
  assertSigningEnabled();
  const chain = getChain(network);
  const account = privateKeyToAccount(privateKey);
  
  return createWalletClient({
    account,
    chain,
    transport: transportProvider(getEndpoints(chain.id), chain.id)
  });
}

/**
 * Get an Ethereum address from a private key
 * @param privateKey The private key in hex format (with or without 0x prefix)
 * @returns The Ethereum address derived from the private key
 */
export function getAddressFromPrivateKey(privateKey: Hex): Address {
  const account = privateKeyToAccount(privateKey);
  return account.address;
} 