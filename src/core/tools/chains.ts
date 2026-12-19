import { z } from 'zod';
import type { Block, Chain } from 'viem';
import { getChain, listChains, type ChainEntry } from '../chains.js';
import { EvmError } from '../errors.js';
import { amount, DEFAULT_LIMIT, MAX_LIMIT, paginate, type Amount, type Meta, type ToolResult } from '../output.js';
import { getEndpointLabels } from '../rpc.js';
import { getSigningInfo, type SigningInfo } from '../signing-info.js';
import { getPublicClient } from '../services/clients.js';
import { defineTool, READ_ONLY } from '../tool.js';

const input = z.object({
  chain: z.string().optional().describe("Chain id or name, such as 'base' or '8453'. Omit to list the supported chains."),
  block: z.string().optional().describe("With chain: a block number, a block hash, or 'latest', 'safe' or 'finalized'. Omit for the chain's head block and gas price."),
  query: z.string().optional().describe('When listing: only chains whose id, name or alias contains this text.'),
  limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`When listing: how many chains to return (default ${DEFAULT_LIMIT}).`),
  offset: z.number().int().min(0).optional().describe('When listing: how many chains to skip.'),
});

interface ChainInfo {
  id: number;
  name: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  testnet: boolean;
}

interface BlockInfo {
  number: string;
  hash: string;
  parentHash: string;
  timestamp: string;
  transactions: number;
  gasUsed: string;
  gasLimit: string;
  /** In wei; formatted in gwei. Absent before EIP-1559. */
  baseFeePerGas?: Amount;
  miner: string;
}

type ChainsData =
  | { chains: ChainEntry[]; total: number; limit: number; offset: number }
  | { chain: ChainInfo; head: BlockInfo; gas: Gas; signing?: SigningInfo }
  | { chain: ChainInfo; block: BlockInfo };

interface Gas {
  /** In wei; formatted in gwei. */
  gasPrice: Amount;
  /** In wei; formatted in gwei. Absent when the endpoint cannot estimate it, as on chains without EIP-1559. */
  maxPriorityFeePerGas?: Amount;
  /** 21,000 gas at the gas price, in the native currency. On an L2 the L1 data fee comes on top. */
  transferCost: Amount;
}

const TAGS = new Set(['latest', 'safe', 'finalized', 'earliest']);

/** viem's getBlock arguments for a block number, hash or tag. */
export function blockQuery(block: string) {
  const value = block.trim();
  if (/^\d{1,20}$/.test(value)) return { blockNumber: BigInt(value) };
  if (/^0x[0-9a-fA-F]{64}$/.test(value)) return { blockHash: value as `0x${string}` };
  if (TAGS.has(value.toLowerCase())) return { blockTag: value.toLowerCase() as 'latest' };
  throw new EvmError('INVALID_INPUT', `Block ${JSON.stringify(value.slice(0, 80))} is not a number, a block hash or a tag`, "Pass a decimal block number, a 32-byte 0x hash, or 'latest'");
}

function chainInfo(chain: Chain): ChainInfo {
  return { id: chain.id, name: chain.name, nativeCurrency: { ...chain.nativeCurrency }, testnet: Boolean(chain.testnet) };
}

function blockInfo(block: Block): BlockInfo {
  return {
    number: String(block.number),
    hash: String(block.hash),
    parentHash: block.parentHash,
    timestamp: new Date(Number(block.timestamp) * 1000).toISOString(),
    transactions: block.transactions.length,
    gasUsed: block.gasUsed.toString(),
    gasLimit: block.gasLimit.toString(),
    ...(block.baseFeePerGas == null ? {} : { baseFeePerGas: amount(block.baseFeePerGas, 9) }),
    miner: block.miner,
  };
}

function blockMeta(chain: Chain, block: BlockInfo, endpoints: string[]): Meta {
  return { chainId: chain.id, blockNumber: block.number, blockHash: block.hash, endpoints };
}

const count = (value: string | number) => Number(value).toLocaleString('en-US');
const when = (iso: string) => iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC');

function list(query: string | undefined, limit: number, offset: number): ToolResult<ChainsData> {
  const needle = query?.trim().toLowerCase();
  const matching = listChains().filter(chain => !needle
    || String(chain.id) === needle
    || chain.name.toLowerCase().includes(needle)
    || chain.names.some(name => name.includes(needle)));
  const page = paginate(matching, limit, offset);
  const shown = page.items.map(chain => `${chain.name} (${chain.id})`).join(', ');
  const scope = needle ? `${page.total} chains match "${needle.slice(0, 40)}"` : `${page.total} chains are supported`;
  const range = page.items.length ? `; ${offset + 1} to ${offset + page.items.length}: ${shown}` : '';
  const more = page.truncated ? `. Call again with offset ${offset + page.items.length} for more` : '';
  return {
    summary: `${scope}${range}${more}.`,
    data: { chains: page.items, total: page.total, limit, offset },
    meta: {},
    truncated: page.truncated || undefined,
  };
}

async function status(chain: Chain, endpoints: string[]): Promise<ToolResult<ChainsData>> {
  const client = getPublicClient(String(chain.id));
  const [block, gasPrice, priority] = await Promise.all([
    client.getBlock(),
    client.getGasPrice(),
    client.estimateMaxPriorityFeePerGas().catch(() => undefined),
  ]);
  const head = blockInfo(block);
  const decimals = chain.nativeCurrency.decimals;
  const transferCost = amount(21_000n * gasPrice, decimals);
  const gas = {
    gasPrice: amount(gasPrice, 9),
    ...(priority === undefined ? {} : { maxPriorityFeePerGas: amount(priority, 9) }),
    transferCost,
  };
  const signing = getSigningInfo();
  return {
    summary: `${chain.name} (${chain.id}) is at block ${count(head.number)}, mined ${when(head.timestamp)}. `
      + `Gas price is ${gas.gasPrice.formatted} gwei, so 21,000 gas costs about ${transferCost.formatted} ${chain.nativeCurrency.symbol} before any L1 data fee. `
      + `Endpoints: ${endpoints.join(', ')}.`
      + (signing ? ` This server can sign as ${signing.address} (${signing.signer}, policy ${signing.policy}) with the submit tool.` : ''),
    data: { chain: chainInfo(chain), head, gas, ...(signing ? { signing } : {}) },
    meta: blockMeta(chain, head, endpoints),
  };
}

async function oneBlock(chain: Chain, endpoints: string[], block: string): Promise<ToolResult<ChainsData>> {
  const found = blockInfo(await getPublicClient(String(chain.id)).getBlock(blockQuery(block)));
  const plural = found.transactions === 1 ? 'transaction' : 'transactions';
  return {
    summary: `Block ${count(found.number)} on ${chain.name} was mined ${when(found.timestamp)} with ${count(found.transactions)} ${plural}, `
      + `using ${count(found.gasUsed)} of ${count(found.gasLimit)} gas.`,
    data: { chain: chainInfo(chain), block: found },
    meta: blockMeta(chain, found, endpoints),
  };
}

export const chainsTool = defineTool({
  name: 'chains',
  title: 'Chains',
  description: 'Lists the supported EVM chains, or for one chain shows its head block, gas price and RPC endpoint labels, or a block by number or hash. '
    + 'Endpoints appear only by label (EVM_RPC_8453#1, public), never by URL.',
  input,
  hints: READ_ONLY,
  async run({ chain, block, query, limit = DEFAULT_LIMIT, offset = 0 }) {
    if (!chain) {
      if (block) throw new EvmError('INVALID_INPUT', 'A block needs a chain', "Pass chain as well, such as 'base'");
      return list(query, limit, offset);
    }
    const resolved = getChain(chain);
    const endpoints = getEndpointLabels(resolved.id);
    return block ? oneBlock(resolved, endpoints, block) : status(resolved, endpoints);
  },
});
