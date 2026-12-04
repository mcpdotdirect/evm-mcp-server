import type { Chain, PublicClient } from 'viem';
import { getChain } from '../chains.js';
import { toEvmError } from '../errors.js';
import type { Meta } from '../output.js';
import { getEndpointLabels } from '../rpc.js';
import { getPublicClient } from '../services/clients.js';
import { blockQuery } from './chains.js';

/** One chain at one block: every read a tool makes for one answer uses the same block. */
export interface Pinned {
  chain: Chain;
  client: PublicClient;
  blockNumber: bigint;
  /** "at block 1,234 on Base", for summaries. */
  at: string;
  meta(sources?: string[]): Meta;
}

/** Resolves the chain and fetches the block (latest by default) that the answer is read at. */
export async function pinBlock(chainInput: string, block = 'latest'): Promise<Pinned> {
  const chain = getChain(chainInput);
  const client = getPublicClient(String(chain.id));
  const header = await client.getBlock(blockQuery(block));
  const blockNumber = header.number!;
  return {
    chain,
    client,
    blockNumber,
    at: `at block ${blockNumber.toLocaleString('en-US')} on ${chain.name}`,
    meta: (sources = []) => ({
      chainId: chain.id,
      blockNumber: blockNumber.toString(),
      blockHash: String(header.hash),
      endpoints: getEndpointLabels(chain.id),
      ...(sources.length ? { sources } : {}),
    }),
  };
}

/**
 * A call that may fail because the contract is not of the kind being probed: a revert, no data,
 * or data that does not decode, which gives undefined. Anything else (the endpoint down or
 * refusing, an unexpected error) is not an answer about the contract and is thrown, so a flaky
 * endpoint never reads as "not a proxy" or "not a token".
 */
export async function maybe<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call();
  } catch (error) {
    const classified = toEvmError(error);
    if (classified.code === 'CONTRACT_REVERTED' || classified.code === 'INVALID_INPUT') return undefined;
    throw classified;
  }
}
