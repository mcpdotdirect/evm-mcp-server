import { z } from 'zod';
import { erc20Abi, maxUint256, parseAbi, type Address } from 'viem';
import { checkedAddress } from '../address.js';
import { parseTarget, partyText, resolveParty, type Party } from '../ens.js';
import { EvmError } from '../errors.js';
import { amount, grouped, onchainText, type Amount, type ToolResult } from '../output.js';
import { knownToken, tokenShortLabel } from '../registry.js';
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
  /** Whether chain and address match an entry on the vendored Uniswap default token list. */
  onTokenList?: boolean;
  balance?: Amount;
  /** Null when the spender's allowance did not answer. */
  allowance?: (Amount & { unlimited: boolean }) | null;
  error?: string;
}

async function holdings(pinned: Pinned, holder: Party, tokens: Address[], spender?: Address): Promise<ToolResult> {
  const { client, blockNumber, chain } = pinned;
  const owner = holder.address;
  const perToken = spender ? 4 : 3;
  const [native, answers] = await Promise.all([client.getBalance({ address: owner, blockNumber }), readEach(pinned, tokens.flatMap(token => [
    { address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] },
    { address: token, abi: erc20Abi, functionName: 'decimals' },
    { address: token, abi: erc20Abi, functionName: 'symbol' },
    ...(spender ? [{ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] }] : []),
  ]))]);
  // The label sanitizes the raw symbol once, at the symbol cap; the structuredContent symbol is
  // sanitized separately, so neither is escaped twice.
  const labels: string[] = [];
  const balances: TokenBalance[] = tokens.map((token, index) => {
    const [balance, decimals, symbol, allowance] = answers.slice(index * perToken, (index + 1) * perToken) as [bigint?, number?, string?, bigint?];
    labels[index] = tokenShortLabel(chain.id, token, symbol);
    if (balance === undefined || decimals === undefined || decimals > 255) return { address: token, error: 'does not answer as an ERC-20 token' };
    return {
      address: token,
      ...(symbol === undefined ? {} : { symbol: onchainText(symbol) }),
      decimals,
      onTokenList: knownToken(chain.id, token) !== undefined,
      balance: amount(balance, decimals),
      ...(spender === undefined ? {} : { allowance: allowance === undefined ? null : { ...amount(allowance, decimals), unlimited: allowance >= UNLIMITED } }),
    };
  });
  const nativeAmount = amount(native, chain.nativeCurrency.decimals);
  const lines = [`${partyText(holder, pinned.chain.id)} ${pinned.at} holds ${grouped(nativeAmount.formatted)} ${chain.nativeCurrency.symbol}.`];
  for (let index = 0; index < balances.length; index++) {
    const entry = balances[index];
    const label = labels[index];
    if (entry.error) {
      lines.push(`${label}: ${entry.error}.`);
      continue;
    }
    const allowance = entry.allowance === undefined ? ''
      : entry.allowance === null ? `; allowance() did not answer for ${spender}`
        : entry.allowance.unlimited ? `; warning: ${spender} may already spend an unlimited amount of this token, a standing permission worth reviewing`
          : `; ${spender} may spend ${grouped(entry.allowance.formatted)}`;
    lines.push(`${label}: ${grouped(entry.balance!.formatted)}${allowance}.`);
  }
  return {
    summary: lines.join('\n'),
    data: { owner, ...(holder.ens ? { ens: holder.ens } : {}), native: { symbol: chain.nativeCurrency.symbol, balance: nativeAmount }, tokens: balances, ...(spender ? { spender } : {}) },
    meta: pinned.meta(),
  };
}

async function nft(pinned: Pinned, contract: Address, tokenId: bigint, given?: Party): Promise<ToolResult> {
  const { client, blockNumber, chain } = pinned;
  const owner = given?.address;
  const call = <T>(functionName: 'supportsInterface' | 'ownerOf' | 'tokenURI' | 'uri' | 'balanceOf' | 'name', args: readonly unknown[] = []) =>
    maybe(() => client.readContract({ address: contract, abi: nftAbi, functionName, args, blockNumber } as never) as Promise<T>);
  const [is721, is1155, name] = await Promise.all([call<boolean>('supportsInterface', [ERC721]), call<boolean>('supportsInterface', [ERC1155]), call<string>('name')]);
  const label = `Token ${tokenId} of ${name ? `"${onchainText(name)}" (${contract})` : contract}`;
  if (is1155 && !is721) {
    const [uri, balance] = await Promise.all([call<string>('uri', [tokenId]), owner ? call<bigint>('balanceOf', [owner, tokenId]) : undefined]);
    const held = !given ? '' : balance === undefined
      ? ` balanceOf did not answer for ${partyText(given, pinned.chain.id)}.`
      : ` ${partyText(given, pinned.chain.id)} holds ${grouped(balance.toString())}.`;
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
    summary: `${label} is an ERC-721 token owned by ${holder}${owns === undefined ? '' : owns ? ', which is the given owner' : `, not ${partyText(given!, pinned.chain.id)}`}`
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
    const spenderAddress = spender === undefined ? undefined : checkedAddress(spender);
    const nftAddress = contract === undefined ? undefined : contractAddress(contract);
    const target = owner === undefined ? undefined : parseTarget(owner);
    const pinned = await pinBlock(chain, block);
    const ownerAddress = target === undefined ? undefined : await resolveParty(target, pinned.chain.id, pinned.blockNumber);
    return nftAddress ? nft(pinned, nftAddress, id!, ownerAddress) : holdings(pinned, ownerAddress!, tokenAddresses, spenderAddress);
  },
});
