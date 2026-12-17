import { getAddress, isAddress, type Address } from 'viem';
import { EvmError } from './errors.js';
import { onchainText } from './output.js';

/**
 * A 0x address from input, checksummed. All-lowercase and all-uppercase hex are accepted as
 * unchecksummed; any mixed case must match its EIP-55 checksum, so a mistyped character is caught
 * rather than read as a different address. `role` names it in the error, such as 'a contract address'.
 */
export function checkedAddress(value: string, role = 'an address'): Address {
  const trimmed = value.trim();
  const shown = JSON.stringify(onchainText(trimmed.slice(0, 80)));
  // The length goes first, so an oversized input never reaches viem.
  if (trimmed.length !== 42 || !isAddress(trimmed, { strict: false })) {
    throw new EvmError('INVALID_INPUT', `${shown} is not ${role}`, 'Pass a 0x address of 40 hex characters');
  }
  const hex = trimmed.slice(2);
  const singleCase = hex === hex.toLowerCase() || hex === hex.toUpperCase();
  if (!singleCase && !isAddress(trimmed, { strict: true })) {
    throw new EvmError('INVALID_INPUT', `${shown} does not match its checksum`, 'Check the address for a typo, or pass it all in lowercase');
  }
  return getAddress(trimmed.toLowerCase());
}

/** True when the input is shaped like an address, whatever its checksum. */
export const looksLikeAddress = (value: string): boolean => isAddress(value.trim(), { strict: false });
