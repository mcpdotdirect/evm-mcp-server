import { z } from 'zod';
import { erc20Abi, getAddress, isAddress, maxUint256, parseAbi, type Address } from 'viem';
import { ENS_CHAIN_ID, parseTarget, resolveName, type Target } from '../ens.js';
import { EvmError } from '../errors.js';
import { amount, grouped, onchainText, tokenLabel, type Amount, type ToolResult } from '../output.js';
import { defineTool, READ_ONLY } from '../tool.js';
import { maybe, pinBlock, readEach, type Pinned } from './pinned.js';
import { contractAddress } from './source.js';

export const MAX_TOKENS = 50;
/** An allowance at or above 2^255 is the "unlimited" approval wallets set. */
const UNLIMITED = 2n ** 255n;

const input = z.object({
  chain: z.string().describe("Chain id or name, such as 'base' or '8453'."),
  owner: z.string().optional().describe("The holder: a 0x address or an ENS name. Required unless reading an NFT's owner with contract and tokenId."),
  tokens: z.array(z.string()).max(MAX_TOKENS).optional().describe(`ERC-20 contracts (0x...) to read the owner's balance of, up to ${MAX_TOKENS}. The native balance is always included.`),
  spender: z.string().optional().describe("With tokens: also read how much of each token this address may spend for the owner."),
  contract: z.string().optional().describe('With tokenId: an ERC-721 or ERC-1155 contract (0x...).'),
  tokenId: z.string().regex(/^\d{1,78}$/).optional().describe("With contract: the token id, as a decimal string. Gives the NFT's owner and URI, or the owner's ERC-1155 balance."),
  block: z.string().optional().describe("A block number, hash or 'latest' (default)."),
});

const nftAbi = parseAbi([
  'function supportsInterface(bytes4) view returns (bool)',
  'function ownerOf(uint256) view returns (address)',
  'function tokenURI(uint256) view returns (string)',
  'function uri(uint256) view returns (string)',
  'function balanceOf(address, uint256) view returns (uint256)',
  'function name() view returns (string)',
]);
const ERC721 = '0x80ac58cd';
const ERC1155 = '0xd9b67a26';

interface TokenBalance {
  address: Address;
  symbol?: string;
  /** Absent with balance when the contract did not answer as an ERC-20. */
  decimals?: number;
  balance?: Amount;
  /** Null when the spender's allowance did not answer. */
  allowance?: (Amount & { unlimited: boolean }) | null;
  error?: string;
}

interface Owner {
  address: Address;
  /** The ENS name the address was resolved from. */
  ens?: string;
}

async function owned(pinned: Pinned, target: Target): Promise<Owner> {
  if (target.address) return { address: target.address };
  return { address: await resolveName(target.name, pinned.chain.id === ENS_CHAIN_ID ? pinned.blockNumber : undefined), ens: target.name };
}

/** How the summary names the owner: the ENS name it came from, and where that name was read. */
function ownerText(pinned: Pinned, owner: Owner): string {
  if (!owner.ens) return owner.address;
  const when = pinned.chain.id === ENS_CHAIN_ID ? '' : ', read on Ethereum mainnet at its latest block';
  return `"${onchainText(owner.ens)}" (${owner.address}${when})`;
}

function spenderOf(value: string): Address {
  const trimmed = value.trim();
  if (!isAddress(trimmed, { strict: false })) {
    throw new EvmError('INVALID_INPUT', `${JSON.stringify(onchainText(trimmed.slice(0, 80)))} is not an address`, 'Pass the spender as a 0x address of 40 hex characters');
  }
  return getAddress(trimmed);
}

async function holdings(pinned: Pinned, holder: Owner, tokens: Address[], spender?: Address): Promise<ToolResult> {
  const { client, blockNumber, chain } = pinned;
  const owner = holder.address;
  const perToken = spender ? 4 : 3;
  const [native, answers] = await Promise.all([client.getBalance({ address: owner, blockNumber }), readEach(pinned, tokens.flatMap(token => [
    { address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] },
    { address: token, abi: erc20Abi, functionName: 'decimals' },
    { address: token, abi: erc20Abi, functionName: 'symbol' },
    ...(spender ? [{ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] }] : []),
  ]))]);
  const balances: TokenBalance[] = tokens.map((token, index) => {
    const [balance, decimals, symbol, allowance] = answers.slice(index * perToken, (index + 1) * perToken) as [bigint?, number?, string?, bigint?];
    if (balance === undefined || decimals === undefined || decimals > 255) return { address: token, error: 'does not answer as an ERC-20 token' };
    return {
      address: token,
      ...(symbol === undefined ? {} : { symbol: onchainText(symbol) }),
      decimals,
      balance: amount(balance, decimals),
      ...(spender === undefined ? {} : { allowance: allowance === undefined ? null : { ...amount(allowance, decimals), unlimited: allowance >= UNLIMITED } }),
    };
  });
  const nativeAmount = amount(native, chain.nativeCurrency.decimals);
  const lines = [`${ownerText(pinned, holder)} ${pinned.at} holds ${grouped(nativeAmount.formatted)} ${chain.nativeCurrency.symbol}.`];
  for (const entry of balances) {
    const label = tokenLabel(entry.symbol, entry.address);
    if (entry.error) {
      lines.push(`${label}: ${entry.error}.`);
      continue;
    }
    const allowance = entry.allowance === undefined ? ''
      : entry.allowance === null ? `; allowance() did not answer for ${spender}`
        : `; ${spender} may spend ${entry.allowance.unlimited ? 'an unlimited amount' : grouped(entry.allowance.formatted)}`;
    lines.push(`${label}: ${grouped(entry.balance!.formatted)}${allowance}.`);
  }
  return {
    summary: lines.join('\n'),
    data: { owner, ...(holder.ens ? { ens: holder.ens } : {}), native: { symbol: chain.nativeCurrency.symbol, balance: nativeAmount }, tokens: balances, ...(spender ? { spender } : {}) },
    meta: pinned.meta(),
  };
}

async function nft(pinned: Pinned, contract: Address, tokenId: bigint, given?: Owner): Promise<ToolResult> {
  const { client, blockNumber, chain } = pinned;
  const owner = given?.address;
  const call = <T>(functionName: 'supportsInterface' | 'ownerOf' | 'tokenURI' | 'uri' | 'balanceOf' | 'name', args: readonly unknown[] = []) =>
    maybe(() => client.readContract({ address: contract, abi: nftAbi, functionName, args, blockNumber } as never) as Promise<T>);
  const [is721, is1155, name] = await Promise.all([call<boolean>('supportsInterface', [ERC721]), call<boolean>('supportsInterface', [ERC1155]), call<string>('name')]);
  const label = `Token ${tokenId} of ${name ? `"${onchainText(name)}" (${contract})` : contract}`;
  if (is1155 && !is721) {
    const [uri, balance] = await Promise.all([call<string>('uri', [tokenId]), owner ? call<bigint>('balanceOf', [owner, tokenId]) : undefined]);
    const held = !given ? '' : balance === undefined
      ? ` balanceOf did not answer for ${ownerText(pinned, given)}.`
      : ` ${ownerText(pinned, given)} holds ${grouped(balance.toString())}.`;
    return {
      summary: `${label} is an ERC-1155 token${uri ? ` with URI "${onchainText(uri)}"` : ''}.${held} Read ${pinned.at}.`,
      data: { contract, tokenId: tokenId.toString(), standard: 'ERC-1155', ...(name ? { name: onchainText(name) } : {}), ...(uri ? { uri: onchainText(uri) } : {}), ...(owner ? { owner, balance: balance?.toString() ?? null } : {}) },
      meta: pinned.meta(),
    };
  }
  const holder = await call<Address>('ownerOf', [tokenId]);
  if (!holder) {
    const why = is721 ? 'has no owner for this id (not minted, or burned)' : 'does not answer as an ERC-721 or ERC-1155 contract';
    const next = is721 ? 'Check the token id' : 'Check the contract and the token id; an ERC-1155 contract must report its interface through ERC-165, and inspect says what the address is';
    throw new EvmError(is721 ? 'NOT_FOUND' : 'INVALID_INPUT', `${label} on ${chain.name} ${why}`, next);
  }
  const uri = await call<string>('tokenURI', [tokenId]);
  const owns = owner === undefined ? undefined : holder.toLowerCase() === owner.toLowerCase();
  return {
    summary: `${label} is an ERC-721 token owned by ${holder}${owns === undefined ? '' : owns ? ', which is the given owner' : `, not ${ownerText(pinned, given!)}`}`
      + `${uri ? `, with token URI "${onchainText(uri)}"` : ''}. Read ${pinned.at}.`,
    data: { contract, tokenId: tokenId.toString(), standard: 'ERC-721', ...(name ? { name: onchainText(name) } : {}), holder, ...(uri ? { tokenURI: onchainText(uri) } : {}), ...(owns === undefined ? {} : { ownedByOwner: owns }) },
    meta: pinned.meta(),
  };
}

export const balancesTool = defineTool({
  name: 'balances',
  title: 'Balances',
  description: "An owner's native balance and ERC-20 balances on one chain at one block, with allowances for a spender; "
    + "or, for an NFT contract and token id, the ERC-721 owner and token URI, or the owner's ERC-1155 balance. "
    + 'Names and URIs are onchain text, sanitized and cut at 256 characters.',
  input,
  hints: READ_ONLY,
  async run({ chain, owner, tokens = [], spender, contract, tokenId, block }) {
    if ((contract === undefined) !== (tokenId === undefined)) {
      throw new EvmError('INVALID_INPUT', 'contract and tokenId go together', 'Pass both for an NFT, or neither for balances');
    }
    if (tokenId !== undefined && (tokens.length || spender)) {
      throw new EvmError('INVALID_INPUT', 'tokens and spender do not apply to an NFT read', 'Call balances separately for ERC-20 balances');
    }
    if (tokenId === undefined && owner === undefined) throw new EvmError('INVALID_INPUT', 'An owner is required', 'Pass owner, as a 0x address or an ENS name');
    if (spender !== undefined && !tokens.length) throw new EvmError('INVALID_INPUT', 'spender needs tokens', 'List the ERC-20 tokens to read allowances for');
    const id = tokenId === undefined ? undefined : BigInt(tokenId);
    if (id !== undefined && id > maxUint256) throw new EvmError('INVALID_INPUT', `Token id ${tokenId} is larger than a uint256`, 'Pass the token id as a decimal string below 2^256');
    const tokenAddresses = tokens.map(contractAddress);
    const spenderAddress = spender === undefined ? undefined : spenderOf(spender);
    const nftAddress = contract === undefined ? undefined : contractAddress(contract);
    const target = owner === undefined ? undefined : parseTarget(owner);
    const pinned = await pinBlock(chain, block);
    const ownerAddress = target === undefined ? undefined : await owned(pinned, target);
    return nftAddress ? nft(pinned, nftAddress, id!, ownerAddress) : holdings(pinned, ownerAddress!, tokenAddresses, spenderAddress);
  },
});
