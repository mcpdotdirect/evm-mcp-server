import { z } from 'zod';
import {
  decodeEventLog, decodeFunctionData, erc20Abi, getAddress, parseAbi, toFunctionSelector,
  type Abi, type AbiFunction, type Address, type Hex, type Log, type Transaction, type TransactionReceipt,
} from 'viem';
import { formatAbiItem } from 'viem/utils';
import { unnamed } from '../abi.js';
import { getChain } from '../chains.js';
import { verifiedFunctions, type SourceProvider } from '../explorers.js';
import { getPublicClient } from '../services/clients.js';
import { decodedRevert, EvmError, toEvmError } from '../errors.js';
import { amount, grouped, MAX_SYMBOL, onchainText, type Amount, type ToolResult } from '../output.js';
import { shortAddress, tokenShortLabel } from '../registry.js';
import { defineTool, READ_ONLY } from '../tool.js';
import { pinBlock, readEach, type Pinned } from './pinned.js';
import { fields, jsonValue, type Cut } from './read.js';

/** Token movements and approvals shown; the rest are counted and `truncated` is set. */
export const MAX_EVENTS = 50;
/** Distinct ERC-20 tokens whose symbol and decimals are read to format amounts. */
const MAX_TOKEN_LOOKUPS = 20;

const input = z.object({
  chain: z.string().describe("Chain id or name, such as 'base' or '8453'."),
  hash: z.string().describe('The transaction hash (0x and 64 hex characters).'),
});

/** One token movement or approval read from the receipt's logs. */
export type TokenEvent =
  | { kind: 'transfer'; standard: 'ERC-20'; token: Address; from: Address; to: Address; amount: Amount | { raw: string } }
  | { kind: 'transfer'; standard: 'ERC-721'; token: Address; from: Address; to: Address; tokenId: string }
  | { kind: 'transfer'; standard: 'ERC-1155'; token: Address; from: Address; to: Address; tokenId: string; value: string }
  | { kind: 'approval'; standard: 'ERC-20'; token: Address; owner: Address; spender: Address; amount: Amount | { raw: string }; unlimited: boolean }
  | { kind: 'approval'; standard: 'ERC-721'; token: Address; owner: Address; approved: Address; tokenId: string }
  | { kind: 'approval for all'; token: Address; owner: Address; operator: Address; approved: boolean };

/** An ERC-20 approval at or above 2^255 is the "unlimited" approval wallets set. */
const UNLIMITED = 2n ** 255n;

/** A token event as decoded, with an ERC-20 amount still unformatted. */
interface RawEvent {
  event: TokenEvent;
  rawAmount?: bigint;
}

type Args = Record<string, unknown>;

/**
 * The standard events, each with the number of topics it has. ERC-20 and ERC-721 `Transfer` and
 * `Approval` share a signature and differ only in whether the last argument is indexed.
 */
const DECODERS: Array<{ abi: Abi; topics: number; build: (token: Address, args: Args) => RawEvent[] }> = [
  {
    abi: parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)']),
    topics: 3,
    build: (token, { from, to, value }) => [{
      event: { kind: 'transfer', standard: 'ERC-20', token, from: from as Address, to: to as Address, amount: { raw: String(value) } },
      rawAmount: value as bigint,
    }],
  },
  {
    abi: parseAbi(['event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)']),
    topics: 4,
    build: (token, { from, to, tokenId }) => [{ event: { kind: 'transfer', standard: 'ERC-721', token, from: from as Address, to: to as Address, tokenId: String(tokenId) } }],
  },
  {
    abi: parseAbi(['event Approval(address indexed owner, address indexed spender, uint256 value)']),
    topics: 3,
    build: (token, { owner, spender, value }) => [{
      event: { kind: 'approval', standard: 'ERC-20', token, owner: owner as Address, spender: spender as Address, amount: { raw: String(value) }, unlimited: (value as bigint) >= UNLIMITED },
      rawAmount: value as bigint,
    }],
  },
  {
    abi: parseAbi(['event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId)']),
    topics: 4,
    build: (token, { owner, approved, tokenId }) => [{ event: { kind: 'approval', standard: 'ERC-721', token, owner: owner as Address, approved: approved as Address, tokenId: String(tokenId) } }],
  },
  {
    abi: parseAbi(['event ApprovalForAll(address indexed owner, address indexed operator, bool approved)']),
    topics: 3,
    build: (token, { owner, operator, approved }) => [{ event: { kind: 'approval for all', token, owner: owner as Address, operator: operator as Address, approved: approved as boolean } }],
  },
  {
    abi: parseAbi(['event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)']),
    topics: 4,
    build: (token, { from, to, id, value }) => [{ event: { kind: 'transfer', standard: 'ERC-1155', token, from: from as Address, to: to as Address, tokenId: String(id), value: String(value) } }],
  },
  {
    abi: parseAbi(['event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)']),
    topics: 4,
    build: (token, { from, to, ids, values }) => (ids as bigint[]).map((id, index) => ({
      event: { kind: 'transfer', standard: 'ERC-1155', token, from: from as Address, to: to as Address, tokenId: String(id), value: String((values as bigint[])[index] ?? 0n) },
    })),
  },
];

/** The token events in the logs. A log that matches no standard event, or does not decode as one, is skipped. */
function tokenEvents(logs: readonly Log[]): RawEvent[] {
  return logs.flatMap(log => {
    for (const { abi, topics, build } of DECODERS) {
      if (log.topics.length !== topics) continue;
      try {
        const { args } = decodeEventLog({ abi, data: log.data, topics: log.topics, strict: true });
        return build(getAddress(log.address), args as unknown as Args);
      } catch {
        // Another event, or malformed data: try the next shape.
      }
    }
    return [];
  });
}

interface TokenInfo {
  symbol?: string;
  decimals?: number;
}

/** Symbol and decimals of the ERC-20 tokens that moved, read at the transaction's block. */
async function tokenInfo(pinned: Pinned, tokens: Address[]): Promise<Map<string, TokenInfo>> {
  const answers = await readEach(pinned, tokens.flatMap(address => [
    { address, abi: erc20Abi, functionName: 'symbol' },
    { address, abi: erc20Abi, functionName: 'decimals' },
  ]));
  return new Map(tokens.map((address, index) => {
    const [symbol, decimals] = answers.slice(index * 2, index * 2 + 2) as [string?, number?];
    // The raw symbol; eventText sanitizes it once, at the symbol cap, when it names the token.
    return [address.toLowerCase(), {
      ...(typeof symbol === 'string' ? { symbol } : {}),
      ...(typeof decimals === 'number' && decimals <= 255 ? { decimals } : {}),
    }];
  }));
}

function eventText(event: TokenEvent, info: Map<string, TokenInfo>, chainId: number): string {
  const symbol = info.get(event.token.toLowerCase())?.symbol;
  // ERC-20 identity comes from the token list; an NFT is named by its own symbol and short address,
  // since the list does not cover NFTs and the "not on the list" flag would be meaningless there.
  const isErc20 = 'standard' in event && event.standard === 'ERC-20';
  const label = isErc20
    ? tokenShortLabel(chainId, event.token, symbol)
    : symbol ? `"${onchainText(symbol, MAX_SYMBOL)}" (${shortAddress(event.token)})` : `an unnamed token (${shortAddress(event.token)})`;
  const value = (money: Amount | { raw: string }) => ('formatted' in money ? grouped(money.formatted) : `${money.raw} base units of`);
  if (event.kind === 'approval for all') {
    return `${event.owner} ${event.approved ? 'approved' : 'revoked'} ${event.operator} for all of ${label}`
      + (event.approved ? ' (a standing permission over every one of these the owner holds)' : '');
  }
  if (event.kind === 'approval') {
    if (event.standard === 'ERC-721') return `${event.owner} approved ${event.approved} for ${label} #${event.tokenId}`;
    return `${event.owner} approved ${event.spender} to spend ${event.unlimited ? 'an unlimited amount of' : value(event.amount)} ${label}`
      + (event.unlimited ? ' (a standing permission that can drain this token until it is removed)' : '');
  }
  if (event.standard === 'ERC-20') return `${value(event.amount)} ${label} from ${event.from} to ${event.to}`;
  if (event.standard === 'ERC-721') return `${label} #${event.tokenId} from ${event.from} to ${event.to}`;
  return `${grouped(event.value)} of ${label} #${event.tokenId} from ${event.from} to ${event.to}`;
}

interface Called {
  /** The function signature from the verified ABI, or the bare selector when it is not known. */
  function: string;
  selector: Hex;
  args?: unknown;
  /** The verified ABI the call was decoded with, for decoding the revert too. */
  abi?: Abi;
  source?: SourceProvider;
  /** An explorer did not answer, so the function may be unknown only for now. */
  explorerUnavailable?: boolean;
}

/** The function a transaction called, decoded with the verified ABI of the target or its implementations. */
async function calledFunction(chainId: number, to: Address, data: Hex, cut: Cut): Promise<Called> {
  const selector = data.slice(0, 10) as Hex;
  const { matches, explorerUnavailable } = await verifiedFunctions(chainId, to, selector);
  for (const { item, abi, provider } of matches) {
    try {
      // Decoded by position: viem would drop an argument or tuple component named __proto__.
      const { args = [] } = decodeFunctionData({ abi: [{ ...item, inputs: unnamed(item.inputs) }], data });
      return { function: onchainText(formatAbiItem(item)), selector, args: fields(item.inputs, args, cut), abi, source: provider };
    } catch {
      // The calldata does not decode against the verified inputs; try the next ABI.
    }
  }
  return { function: selector, selector, ...(explorerUnavailable ? { explorerUnavailable } : {}) };
}

/**
 * Why a reverted transaction reverted, by replaying it as a call at the end of the block before
 * it. The replay does not include transactions earlier in the same block, and runs with the
 * previous block's number and timestamp, so its answer can differ from the original's.
 */
async function revertReason(pinned: Pinned, tx: Transaction, abi?: Abi): Promise<string> {
  try {
    await pinned.client.call({
      account: tx.from, to: tx.to, data: tx.input, value: tx.value, gas: tx.gas, blockNumber: pinned.blockNumber - 1n,
    });
    return 'Replayed at the end of the previous block, the call succeeds, so the revert depended on a transaction earlier in its block '
      + 'or on the block itself (its number or timestamp)';
  } catch (error) {
    const decoded = decodedRevert(error, abi);
    if (decoded) return `It reverted with ${decoded}`;
    const evmError = toEvmError(error);
    if (evmError.code === 'CONTRACT_REVERTED') return 'It reverted without a reason';
    // An unreachable endpoint fails the whole answer, as any other read would.
    if (evmError.code === 'RPC_UNAVAILABLE') throw evmError;
    // The node refused the replay itself (insufficient funds before an earlier transaction in the
    // block funded the sender, pruned state, an out-of-gas replay): no reason, and no guess at one.
    return `The replay at the previous block that would give the reason failed: ${evmError.detail}`;
  }
}

/** What the sender paid: execution gas, plus the L1 data fee on OP-stack chains and the blob fee for EIP-4844 transactions. */
export function feeOf(receipt: TransactionReceipt): bigint {
  const { l1Fee, blobGasUsed, blobGasPrice } = receipt as TransactionReceipt & { l1Fee?: bigint | null };
  return receipt.gasUsed * receipt.effectiveGasPrice + (l1Fee ?? 0n) + (blobGasUsed ?? 0n) * (blobGasPrice ?? 0n);
}

async function pending(chainInput: string, tx: Transaction): Promise<ToolResult> {
  const pinned = await pinBlock(chainInput);
  const value = amount(tx.value, pinned.chain.nativeCurrency.decimals);
  return {
    summary: `Transaction ${tx.hash} on ${pinned.chain.name} is pending: it is known to the node but not yet in a block (checked ${pinned.at}). `
      + `${tx.from} sends ${grouped(value.formatted)} ${pinned.chain.nativeCurrency.symbol} to ${tx.to ?? 'a new contract'} with nonce ${tx.nonce}. Call explain_tx again shortly.`,
    data: { hash: tx.hash, status: 'pending', from: tx.from, to: tx.to, value, nonce: tx.nonce },
    meta: pinned.meta(),
  };
}

async function mined(chainInput: string, tx: Transaction & { blockNumber: bigint }, receipt: TransactionReceipt): Promise<ToolResult> {
  const pinned = await pinBlock(chainInput, tx.blockNumber.toString());
  const { chain } = pinned;
  const native = chain.nativeCurrency;
  const value = amount(tx.value, native.decimals);
  const fee = amount(feeOf(receipt), native.decimals);
  const cut: Cut = { truncated: false };
  const call = tx.to && tx.input !== '0x' ? await calledFunction(chain.id, tx.to, tx.input, cut) : undefined;
  const raw = tokenEvents(receipt.logs);
  const shown = raw.slice(0, MAX_EVENTS);
  const erc20 = [...new Set(shown.filter(({ rawAmount }) => rawAmount !== undefined).map(({ event }) => event.token))];
  const info = await tokenInfo(pinned, erc20.slice(0, MAX_TOKEN_LOOKUPS));
  const events = shown.map(({ event, rawAmount }): TokenEvent => {
    const decimals = info.get(event.token.toLowerCase())?.decimals;
    if (rawAmount === undefined || decimals === undefined || !('amount' in event)) return event;
    return { ...event, amount: amount(rawAmount, decimals) };
  });
  const reverted = receipt.status === 'reverted';
  const usedAllGas = reverted && receipt.gasUsed === tx.gas;
  // A revert that used its whole limit most likely ran out of gas, and a replay with the same limit would only fail.
  const reason = !reverted ? undefined
    : usedAllGas ? 'It used all of its gas limit, so it most likely ran out of gas'
      : await revertReason(pinned, tx, call?.abi);
  const truncated = raw.length > shown.length || cut.truncated;

  // Plain meaning first: the outcome, then what it did in words, then the movements, then the fee.
  // The hash, the block it was read at, the gas used and the selector are the developer's view and
  // stay in structuredContent, so the person is not handed internals to read.
  const explorerNote = call?.explorerUnavailable ? ' (an explorer did not answer, so the function may be named on a later call)' : '';
  // When the call is straight to a token contract that logged the movements below, the movements
  // already say what happened, so the function signature would only add jargon; otherwise (a swap,
  // a vault, any contract that emitted token events) the call is the action and the movements are
  // its effects, so it is named.
  const directToken = call !== undefined && events.some(event => 'token' in event && event.token.toLowerCase() === tx.to?.toLowerCase());
  const did = !tx.to ? ` It deployed ${receipt.contractAddress ?? 'a new contract'}.`
    : !call ? ` It sent ${grouped(value.formatted)} ${native.symbol} to ${tx.to}.`
      : directToken ? (tx.value ? ` It also sent ${grouped(value.formatted)} ${native.symbol}.` : '')
        : ` ${tx.from} called ${call.function} on ${tx.to}${tx.value ? `, sending ${grouped(value.formatted)} ${native.symbol}` : ''}${explorerNote}.`;
  const lines = [
    (reverted
      ? `This transaction failed on ${chain.name}, so what it was meant to do did not happen, but the network fee was still charged.`
      : `This transaction went through on ${chain.name}.`) + did,
  ];
  if (reason) lines.push(`${reason}.`);
  if (events.length) {
    lines.push(`Token movements${reverted ? ' (none took effect, because the transaction failed)' : ''}:`);
    for (const event of events) lines.push(`- ${eventText(event, info, chain.id)}`);
    if (raw.length > shown.length) lines.push(`- and ${raw.length - shown.length} more`);
    if (erc20.length > MAX_TOKEN_LOOKUPS) lines.push(`Decimals were read for the first ${MAX_TOKEN_LOOKUPS} ERC-20 tokens only; the others show base units.`);
    lines.push('These are the token movements the transaction logged; it may also do things it does not log, so this is what it reported, not a full audit.');
  } else if (!reverted) {
    lines.push('No token transfers or approvals were logged. Native transfers made inside contract calls are not shown.');
  }
  lines.push(`The network fee was about ${grouped(fee.formatted)} ${native.symbol}.`);
  const { abi: _abi, source, ...callData } = call ?? {};
  return {
    summary: lines.join('\n'),
    data: {
      hash: tx.hash, status: reverted ? 'reverted' : 'success', from: tx.from, to: tx.to,
      ...(tx.to ? {} : { contractCreated: receipt.contractAddress ?? null }),
      value, nonce: tx.nonce,
      ...(call ? { call: callData } : {}),
      fee, gasUsed: receipt.gasUsed.toString(), gasLimit: tx.gas.toString(),
      events,
      ...(reason ? { revertReason: reason } : {}),
    },
    meta: pinned.meta(source ? [source] : []),
    ...(truncated ? { truncated: true } : {}),
  };
}

export const explainTxTool = defineTool({
  name: 'explain_tx',
  title: 'Explain transaction',
  description: 'What a transaction did: who called which function (named from the verified ABI when there is one), the ERC-20, ERC-721 and ERC-1155 '
    + 'transfers and approvals it logged, its fee, and, if it reverted, why (replayed at the previous block). A transaction not yet in a block is '
    + 'reported as pending, so ask again later. Native transfers made inside contract calls are not shown. Token events are reported by the contract that '
    + 'emitted them, so a malicious contract can log transfers that did not happen. Names and reasons are onchain text, sanitized.',
  input,
  hints: READ_ONLY,
  async run({ chain, hash }) {
    const trimmed = hash.trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
      throw new EvmError('INVALID_INPUT', `${JSON.stringify(onchainText(trimmed.slice(0, 80)))} is not a transaction hash`, 'Pass 0x followed by 64 hex characters');
    }
    const chainInfo = getChain(chain);
    const client = getPublicClient(String(chainInfo.id));
    const notFound = (what: string, next: string) => (error: unknown): never => {
      const evmError = toEvmError(error);
      throw evmError.code === 'NOT_FOUND' ? new EvmError('NOT_FOUND', what, next, true) : evmError;
    };
    const tx = await client.getTransaction({ hash: trimmed as Hex }).catch(notFound(`Transaction ${trimmed} was not found on ${chainInfo.name}`,
      'Check the hash and the chain; a transaction sent moments ago may not have reached this node yet, so ask again shortly'));
    // viem leaves transaction and receipt addresses in the node's casing; answers use checksummed ones.
    const checksummed = { ...tx, from: getAddress(tx.from), to: tx.to ? getAddress(tx.to) : null } as Transaction;
    if (tx.blockNumber === null) return pending(chain, checksummed);
    const receipt = await client.getTransactionReceipt({ hash: tx.hash }).catch(notFound(`The receipt of transaction ${trimmed} is not available yet on this node`,
      'Ask again shortly; the transaction is in a block, but the node has not indexed its receipt or the block was reorganized'));
    const created = receipt.contractAddress ? getAddress(receipt.contractAddress) : receipt.contractAddress;
    return mined(chain, checksummed as Transaction & { blockNumber: bigint }, { ...receipt, contractAddress: created });
  },
});
