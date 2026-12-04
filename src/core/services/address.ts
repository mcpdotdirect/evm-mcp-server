import { getAddress, isAddress, type Address } from 'viem';

/**
 * Validate a contract address and return it in checksum form.
 *
 * All-lowercase and all-uppercase hex are accepted as unchecksummed addresses (EIP-55);
 * mixed case must carry a valid checksum. Anything else throws, including the empty
 * string, which viem would otherwise send as a contract creation.
 */
export function parseContractAddress(value: string): Address {
  // Check the length first: viem caches every string it validates, rejected ones included.
  if (typeof value !== 'string' || value.length !== 42 || !isAddress(value, { strict: false })) {
    throw new Error(`Invalid contract address: ${JSON.stringify(String(value).slice(0, 64))}`);
  }
  const hex = value.slice(2);
  const singleCase = hex === hex.toLowerCase() || hex === hex.toUpperCase();
  if (!singleCase && !isAddress(value)) {
    throw new Error(`Invalid contract address checksum: ${value}`);
  }
  return getAddress(value.toLowerCase());
}
