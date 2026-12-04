import type { Abi, Address, Chain, PublicClient } from 'viem';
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
  /** The block's timestamp, in seconds. */
  timestamp: bigint;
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
    timestamp: header.timestamp,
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

export interface ViewCall {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}

/**
 * Several view calls at the pinned block, each giving its value or undefined when it reverts or
 * does not decode. One Multicall3 call where the chain has it at that block. Multicall3 reports
 * only success or failure per call, so a refused batch and a batch of calls that all revert look
 * the same; when every call fails, or the chain has no Multicall3, each call goes alone, where a
 * node failure throws instead of reading as "no answer". All-revert batches pay for that check
 * with one extra call each.
 */
export async function readEach(pinned: Pinned, calls: ViewCall[]): Promise<unknown[]> {
  const { client, chain, blockNumber } = pinned;
  if (!calls.length) return [];
  const multicall3 = chain.contracts?.multicall3 as { blockCreated?: number } | undefined;
  if (calls.length > 1 && multicall3 && (multicall3.blockCreated === undefined || blockNumber >= BigInt(multicall3.blockCreated))) {
    const answers = (await client.multicall({ contracts: calls as never, allowFailure: true, blockNumber, batchSize: 0 })) as { status: 'success' | 'failure'; result?: unknown }[];
    if (answers.some(answer => answer.status === 'success')) return answers.map(answer => (answer.status === 'success' ? answer.result : undefined));
  }
  return Promise.all(calls.map(call => maybe(() => client.readContract({ ...call, blockNumber } as never))));
}
