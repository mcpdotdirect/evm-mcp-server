/**
 * ENS on Ethereum mainnet, where names are registered. Names are onchain text: a primary name is
 * shown only after it resolves back to the same address, and it is sanitized like any other.
 */
import { getAddress, isAddress, type Address, type PublicClient } from 'viem';
import { normalize, toCoinType } from 'viem/ens';
import { checkedAddress, looksLikeAddress } from './address.js';
import { EvmError } from './errors.js';
import { onchainText } from './output.js';
import { getPublicClient } from './services/clients.js';

export const ENS_CHAIN_ID = 1;

/** The two ENS reads used here; a mainnet client by default, a stub in tests. */
export type EnsClient = Pick<PublicClient, 'getEnsAddress' | 'getEnsName'>;
const mainnet = (): EnsClient => getPublicClient(String(ENS_CHAIN_ID));

/** What the caller passed: an address, or an ENS name still to resolve. */
export type Target = { address: Address; name?: undefined } | { address?: undefined; name: string };

/** Checks an address or ENS name without any network call, so bad input fails before any read. */
export function parseTarget(input: string): Target {
  const value = input.trim();
  if (looksLikeAddress(value)) return { address: checkedAddress(value) };
  const shown = JSON.stringify(onchainText(value.slice(0, 80)));
  if (!value.includes('.')) throw new EvmError('INVALID_INPUT', `${shown} is not an address or an ENS name`, "Pass a 0x address or a name such as 'vitalik.eth'");
  try {
    return { name: normalize(value) };
  } catch {
    throw new EvmError('INVALID_INPUT', `${shown} is not a valid ENS name`, "Pass a name such as 'vitalik.eth'");
  }
}

/** An address the caller gave directly, or by the ENS name it was resolved from. */
export interface Party {
  address: Address;
  ens?: string;
  /** Set when the name was resolved through its ENSIP-11 record for this chain rather than its Ethereum address. */
  chainRecord?: true;
}

/**
 * Resolves a parsed target on `chainId` at `blockNumber` (see resolveName for which block ENS is
 * read at). A read takes the name's Ethereum address on any chain, and says so. With `forChain`,
 * as for a recipient of funds, a chain other than mainnet uses the name's ENSIP-11 record for that
 * chain, and a name without one is refused: its owner may not control the same address there.
 * `client` replaces the mainnet client, for tests.
 */
export async function resolveParty(target: Target, chainId: number, blockNumber: bigint, options: { forChain?: boolean; client?: EnsClient } = {}): Promise<Party> {
  if (target.address) return { address: target.address };
  const client = options.client ?? mainnet();
  if (options.forChain && chainId !== ENS_CHAIN_ID) {
    let coinType: bigint;
    try {
      coinType = toCoinType(chainId);
    } catch {
      throw new EvmError('INVALID_INPUT', `ENS has no record type for chain ${chainId}`, 'Pass the 0x address instead of the name');
    }
    return { address: await resolveName(target.name, undefined, client, coinType), ens: target.name, chainRecord: true };
  }
  return { address: await resolveName(target.name, chainId === ENS_CHAIN_ID ? blockNumber : undefined, client), ens: target.name };
}

/** How a summary names a party: the ENS name it came from with its address, and where the name was read off mainnet. */
export function partyText(party: Party, chainId: number): string {
  if (!party.ens) return party.address;
  const when = chainId === ENS_CHAIN_ID ? '' : party.chainRecord ? ", the name's ENS record for this chain" : ', read on Ethereum mainnet at its latest block';
  return `"${onchainText(party.ens)}" (${party.address}${when})`;
}

/**
 * The address a normalized name resolves to, read on mainnet at `blockNumber` when the caller is
 * already on mainnet and at mainnet's latest block otherwise.
 */
export async function resolveName(name: string, blockNumber?: bigint, client: EnsClient = mainnet(), coinType?: bigint): Promise<Address> {
  const address = await client.getEnsAddress({ name, blockNumber, ...(coinType === undefined ? {} : { coinType }) });
  if (!address) {
    throw new EvmError('NOT_FOUND', `${JSON.stringify(onchainText(name))} has no address on ENS${coinType === undefined ? '' : ' for this chain'}`,
      coinType === undefined ? 'Check the spelling, or pass the 0x address' : "Pass the recipient's 0x address on this chain; the name sets no address for it");
  }
  // A chain record is raw bytes the resolver returns, so check it is an address before anyone pays it.
  if (!isAddress(address, { strict: false })) {
    throw new EvmError('NOT_FOUND', `${JSON.stringify(onchainText(name))} has an ENS record for this chain that is not an address`, "Pass the recipient's 0x address on this chain");
  }
  return getAddress(address);
}

/**
 * The address's primary ENS name, only if that name resolves back to the address; undefined when
 * it has none, or a name that is not valid ENS or points elsewhere. Network failures throw.
 */
export async function primaryName(address: Address, blockNumber?: bigint, client: EnsClient = mainnet()): Promise<string | undefined> {
  const name = await client.getEnsName({ address, blockNumber });
  if (!name) return undefined;
  let normalized: string;
  try {
    normalized = normalize(name);
  } catch {
    return undefined;
  }
  const forward = await client.getEnsAddress({ name: normalized, blockNumber });
  return forward && getAddress(forward) === getAddress(address) ? onchainText(name) : undefined;
}
