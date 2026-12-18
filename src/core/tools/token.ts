import { z } from 'zod';
import { erc20Abi, hexToString, parseAbi, type Address } from 'viem';
import { EvmError } from '../errors.js';
import { findVerifiedContract, verificationState } from '../explorers.js';
import { amount, grouped, onchainText, type Amount, type ToolResult } from '../output.js';
import { knownToken, tokenName } from '../registry.js';
import { defineTool, READ_ONLY } from '../tool.js';
import { maybe, pinBlock, type Pinned } from './pinned.js';
import { contractAddress } from './source.js';

const input = z.object({
  chain: z.string().describe("Chain id or name, such as 'base' or '8453'."),
  address: z.string().describe('The token contract (0x...).'),
  block: z.string().optional().describe("A block number, hash or 'latest' (default)."),
});

/** Early tokens (MKR, SAI) return name and symbol as bytes32. */
const bytes32Abi = parseAbi(['function name() view returns (bytes32)', 'function symbol() view returns (bytes32)']);

// The raw onchain value; the caller sanitizes it once, with the cap its use needs.
async function text({ client, blockNumber }: Pinned, address: Address, functionName: 'name' | 'symbol'): Promise<string | undefined> {
  const asString = await maybe(() => client.readContract({ address, abi: erc20Abi, functionName, blockNumber }));
  if (asString !== undefined) return asString;
  const asBytes = await maybe(() => client.readContract({ address, abi: bytes32Abi, functionName, blockNumber }));
  return asBytes === undefined ? undefined : hexToString(asBytes, { size: 32 }).replace(/\0+$/, '');
}

interface TokenData {
  address: Address;
  name?: string;
  symbol?: string;
  decimals: number;
  /** Whether chain and address match an entry on the vendored Uniswap default token list. */
  onTokenList: boolean;
  totalSupply?: Amount;
  /** null when an explorer did not answer, so verification is unknown. */
  verified: boolean | null;
  contractName?: string;
  provider?: string;
  proxy?: { kind: string; implementations: Address[] };
}

export const tokenTool = defineTool({
  name: 'token',
  title: 'Token',
  description: "What an ERC-20 token is at one block: whether it is on the known-token list or only wears a symbol, whether its code is published, and its name, decimals and total supply. A name alone proves nothing; see the server instructions for how to present this.",
  input,
  hints: READ_ONLY,
  async run({ chain, address, block }) {
    const token = contractAddress(address);
    const pinned = await pinBlock(chain, block);
    const { client, blockNumber } = pinned;
    const code = await client.getCode({ address: token, blockNumber });
    if (!code || code === '0x') {
      throw new EvmError('INVALID_INPUT', `${token} has no code on ${pinned.chain.name}`, 'Check the address and the chain; inspect says what the address is');
    }
    const [name, symbol, decimals, supply, lookup] = await Promise.all([
      text(pinned, token, 'name'),
      text(pinned, token, 'symbol'),
      maybe(() => client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals', blockNumber })),
      maybe(() => client.readContract({ address: token, abi: erc20Abi, functionName: 'totalSupply', blockNumber })),
      findVerifiedContract(pinned.chain.id, token),
    ]);
    if (decimals !== undefined && decimals > 255) {
      throw new EvmError('INVALID_INPUT', `${token} on ${pinned.chain.name} answers decimals() with ${decimals}, which is not a uint8, so it is not an ERC-20 token`,
        'inspect says what the address is, and read calls its functions');
    }
    if (decimals === undefined) {
      throw new EvmError('INVALID_INPUT', `${token} on ${pinned.chain.name} does not answer decimals(), so it is not an ERC-20 token`,
        'inspect says what the address is, and read calls its functions');
    }
    const { contract, attempts } = lookup;
    const onTokenList = knownToken(pinned.chain.id, token) !== undefined;
    // Sanitize the name and symbol once, for both structuredContent and the summary; the identity
    // line passes the raw symbol to tokenName, which sanitizes it at the shorter symbol cap.
    const safeName = name === undefined ? undefined : onchainText(name);
    const safeSymbol = symbol === undefined ? undefined : onchainText(symbol);
    const data: TokenData = {
      address: token,
      ...(safeName ? { name: safeName } : {}),
      ...(safeSymbol ? { symbol: safeSymbol } : {}),
      decimals,
      onTokenList,
      ...(supply === undefined ? {} : { totalSupply: amount(supply, decimals) }),
      verified: verificationState(lookup),
      ...(contract ? { contractName: onchainText(contract.name), provider: contract.provider } : {}),
      ...(contract?.proxyKind ? { proxy: { kind: onchainText(contract.proxyKind), implementations: contract.implementations } } : {}),
    };
    // Identity first: the list says whether this is the real token or one that only wears its name.
    const identity = tokenName(pinned.chain.id, token, symbol);
    const named = safeName && safeName !== safeSymbol ? ` It reports the name "${safeName}".` : '';
    const codeText = contract
      ? ` Its code is published, verified on ${contract.provider} as "${data.contractName}"${data.proxy ? `, a "${data.proxy.kind}" proxy${data.proxy.implementations[0] ? ` for ${data.proxy.implementations[0]}` : ''}` : ''}.`
      : data.verified === false ? ' Its code is not published, so no one can read what it really does.' : ' Whether its code is published could not be checked just now.';
    const supplyText = data.totalSupply ? ` It has ${decimals} decimals and a total supply of ${grouped(data.totalSupply.formatted)}.` : ` It has ${decimals} decimals; totalSupply() did not answer.`;
    const result: ToolResult = {
      summary: `${identity.charAt(0).toUpperCase()}${identity.slice(1)} on ${pinned.chain.name}.${named}${codeText}${supplyText} Read ${pinned.at}. A name alone proves nothing about what a token is or does.`,
      data: { ...data },
      meta: pinned.meta([...new Set(attempts.filter(attempt => attempt.outcome !== 'skipped').map(attempt => attempt.provider))]),
    };
    return result;
  },
});
