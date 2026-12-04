import {
  type Address,
  type Hash,
  type Hex,
  type ReadContractParameters,
  type GetLogsParameters,
  type Log
} from 'viem';
import { parseContractAddress } from './address.js';
import { getPublicClient, getWalletClient } from './clients.js';
import { resolveAddress } from './ens.js';

/**
 * Read from a contract for a specific network
 */
export async function readContract(params: ReadContractParameters, network = 'ethereum') {
  const client = getPublicClient(network);
  return await client.readContract(params);
}

/**
 * Write to a contract for a specific network
 */
export async function writeContract(
  privateKey: Hex, 
  params: Record<string, any>, 
  network = 'ethereum'
): Promise<Hash> {
  // Validate one copy and send that copy, so what is checked is what is signed.
  const request = { ...params };
  // An empty or malformed address would otherwise go out as a contract creation,
  // and viem lets a `to` in the request override `address`.
  if ('to' in request) {
    throw new Error('writeContract takes the destination as `address`, not `to`');
  }
  request.address = parseContractAddress(request.address);
  const { value } = request;
  if (value !== undefined && (typeof value !== 'bigint' || value < 0n || value >= 2n ** 256n)) {
    throw new Error('writeContract value must be a bigint in wei');
  }
  const client = getWalletClient(privateKey, network);
  return await client.writeContract(request as any);
}

/**
 * Get logs for a specific network
 */
export async function getLogs(params: GetLogsParameters, network = 'ethereum'): Promise<Log[]> {
  const client = getPublicClient(network);
  return await client.getLogs(params);
}

/**
 * Check if an address is a contract
 * @param addressOrEns Address or ENS name to check
 * @param network Network name or chain ID
 * @returns True if the address is a contract, false if it's an EOA
 */
export async function isContract(addressOrEns: string, network = 'ethereum'): Promise<boolean> {
  // Resolve ENS name to address if needed
  const address = await resolveAddress(addressOrEns, network);

  const client = getPublicClient(network);
  const code = await client.getBytecode({ address });
  return code !== undefined && code !== '0x';
}

/**
 * Batch multiple contract read calls into a single RPC request using Multicall3
 * @param contracts Array of contract calls to batch
 * @param allowFailure If true, returns partial results even if some calls fail
 * @param network Network name or chain ID
 * @returns Array of results with status
 */
export async function multicall(
  contracts: Array<{
    address: Address;
    abi: any[];
    functionName: string;
    args?: any[];
  }>,
  allowFailure = true,
  network = 'ethereum'
): Promise<any> {
  const client = getPublicClient(network);

  return await client.multicall({
    contracts: contracts as any,
    allowFailure
  });
} 