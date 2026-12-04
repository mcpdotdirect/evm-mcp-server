import { z } from 'zod';
import {
  decodeFunctionData, encodeFunctionData, erc20Abi, maxUint256, toFunctionSelector, zeroAddress,
  type Abi, type AbiFunction, type AbiParameter, type Address, type Hex,
} from 'viem';
import { formatAbiItem } from 'viem/utils';
import { checkedAddress } from '../address.js';
import { parseTarget, partyText, resolveParty, type Party } from '../ens.js';
import { decodedRevert, EvmError, toEvmError } from '../errors.js';
import { amount, grouped, onchainText, parseAmount, tokenLabel, type ToolResult } from '../output.js';
import { defineTool, READ_ONLY } from '../tool.js';
import { pinBlock, readEach, type Pinned } from './pinned.js';
import { coerce, jsonValue, parseFunction, type Cut, type TextView } from './read.js';
import { contractAddress, visibleText } from './source.js';

const input = z.object({
  chain: z.string().describe("Chain id or name, such as 'base' or '8453'."),
  from: z.string().describe('The account that will sign and send: a 0x address or an ENS name. Nothing is signed here.'),
  kind: z.enum(['transfer', 'approve', 'call']).describe(
    "'transfer' sends native currency, or an ERC-20 with token; 'approve' lets spender move an ERC-20; 'call' calls any other contract function."),
  to: z.string().optional().describe('transfer: the recipient (0x address or ENS name). call: the contract (0x address).'),
  token: z.string().optional().describe('transfer: an ERC-20 contract to send instead of native currency. approve: the ERC-20 contract.'),
  spender: z.string().optional().describe('approve: the 0x address allowed to spend.'),
  amount: z.string().optional().describe("transfer and approve: a decimal amount in the token's units, such as '1.5'. approve also takes 'unlimited'."),
  function: z.string().optional().describe(
    "call: the function with its parameter types, such as 'deposit(uint256,address)'; add 'payable' to send value, as in 'deposit(uint256) payable'."),
  args: z.array(z.unknown()).optional().describe('call: the arguments, with integers as decimal strings.'),
  value: z.string().optional().describe("call: native currency to send with a payable function, as a decimal amount such as '0.1'."),
});
type Input = z.infer<typeof input>;

/** An approval at or above 2^255 is the "unlimited" approval wallets set. */
const UNLIMITED = 2n ** 255n;

/** What the transaction does, as the summary and the handoffs describe it. */
interface Plan {
  to: Address;
  data: Hex;
  value: bigint;
  /** One sentence, without the trailing period. */
  effect: string;
  /** Risks the summary states before anything else. */
  warnings: string[];
  /** The EIP-681 link, for the actions it can express. */
  eip681?: string;
  /** The ABI to decode a revert with. */
  abi: Abi;
  details: Record<string, unknown>;
  /** Whether an argument was cut in the summary and details; the calldata is always whole. */
  truncated?: boolean;
}

/**
 * Functions that move or approve tokens, which `call` refuses or flags. Transfers and ERC-20
 * approvals have their own kinds, which name the token and amount in the summary.
 */
const OWN_KIND_SIGNATURES: Record<string, Input['kind']> = {
  'transfer(address,uint256)': 'transfer',
  'approve(address,uint256)': 'approve',
};
const FLAGGED_SIGNATURES: Record<string, (args: readonly unknown[]) => string | undefined> = {
  'setApprovalForAll(address,bool)': ([operator, approved]) => (approved
    ? `This call approves ${operator} for every token of this contract the sender holds, now and later, until it is revoked.` : undefined),
  'increaseAllowance(address,uint256)': ([spender, added]) => (
    `This call raises the allowance of ${spender}${(added as bigint) >= UNLIMITED ? ' by an unlimited amount' : ''}, letting it move more of the sender's tokens.`),
  'transferFrom(address,address,uint256)': ([from, to]) => `This call moves tokens from ${from} to ${to}.`,
  'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)': ([, spender]) => `This call submits a signed permit that lets ${spender} spend the owner's tokens.`,
  'permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)': ([, spender, , , allowed]) => (allowed
    ? `This call submits a signed permit that lets ${spender} spend all of the holder's tokens.` : undefined),
  // Permit2: allowances it holds, signed permits for them, and transfers it makes against them.
  'approve(address,address,uint160,uint48)': ([token, spender]) => `This call sets a Permit2 allowance letting ${spender} move the sender's ${token}.`,
  'permit(address,((address,uint160,uint48,uint48),address,uint256),bytes)': () => "This call submits a signed Permit2 allowance, letting a spender move the owner's tokens.",
  'permit(address,((address,uint160,uint48,uint48)[],address,uint256),bytes)': () => "This call submits a signed Permit2 allowance, letting a spender move several of the owner's tokens.",
  'transferFrom(address,address,uint160,address)': ([from, to, , token]) => `This call moves ${token} from ${from} to ${to} through Permit2.`,
  'transferFrom((address,address,uint160,address)[])': () => 'This call moves a batch of tokens through Permit2.',
  // NFTs: ERC-721 and ERC-1155 transfers.
  'safeTransferFrom(address,address,uint256)': ([from, to, id]) => `This call moves NFT ${id} from ${from} to ${to}.`,
  'safeTransferFrom(address,address,uint256,bytes)': ([from, to, id]) => `This call moves NFT ${id} from ${from} to ${to}.`,
  'safeTransferFrom(address,address,uint256,uint256,bytes)': ([from, to, id]) => `This call moves token ${id} from ${from} to ${to}.`,
  'safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)': ([from, to]) => `This call moves a batch of tokens from ${from} to ${to}.`,
};
const bySelector = <T>(table: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(table).map(([signature, entry]) => [toFunctionSelector(signature), entry]));
const OWN_KIND = bySelector(OWN_KIND_SIGNATURES);
const FLAGGED = bySelector(FLAGGED_SIGNATURES);
/** Every function above by selector, to name one found inside a call's bytes arguments. */
const MOVES_TOKENS = bySelector(Object.fromEntries([...Object.keys(OWN_KIND_SIGNATURES), ...Object.keys(FLAGGED_SIGNATURES)].map(signature => [signature, signature])));

/**
 * Functions above whose selector appears anywhere in a `bytes` argument, at any depth and any byte
 * offset: a multicall's entries, a Safe's execTransaction, a packed MultiSend, a wrapper inside a
 * wrapper. A selector matching by chance is about one in four billion per position.
 */
function innerCalls(params: readonly AbiParameter[], values: readonly unknown[]): string[] {
  const found = new Set<string>();
  const scan = (hex: string): void => {
    for (const [selector, signature] of Object.entries(MOVES_TOKENS)) {
      const needle = selector.slice(2);
      for (let at = hex.indexOf(needle); at !== -1; at = hex.indexOf(needle, at + 1)) {
        if (at % 2 === 0) { found.add(signature); break; }
      }
    }
  };
  const visit = (param: AbiParameter, value: unknown): void => {
    const array = /^(.*)\[\d*\]$/.exec(param.type);
    if (array && Array.isArray(value)) value.forEach(entry => visit({ ...param, type: array[1] }, entry));
    else if (param.type === 'tuple') {
      const components = (param as { components?: readonly AbiParameter[] }).components ?? [];
      components.forEach((component, index) => visit(component, Array.isArray(value) ? value[index] : (value as Record<string, unknown>)?.[component.name ?? '']));
    } else if (param.type === 'bytes' && typeof value === 'string') scan(value.slice(2).toLowerCase());
  };
  params.forEach((param, index) => visit(param, values[index]));
  return [...found];
}

/** Longest string argument shown in full; a longer one is cut and the summary says so. */
const MAX_SHOWN_STRING = 512;

/** A signed string as the signer should see it: invisible, bidi and blank-looking characters as [U+XXXX]; the summary's JSON escapes quotes and newlines. */
const signedText: TextView = (value, cut) => {
  const text = String(value);
  if (text.length <= MAX_SHOWN_STRING) return visibleText(text);
  cut.truncated = true;
  return `${visibleText(text.slice(0, MAX_SHOWN_STRING))} [truncated]`;
};

function need<T>(value: T | undefined, name: string, kind: string): T {
  if (value === undefined || value === '') throw new EvmError('INVALID_INPUT', `${kind} needs ${name}`, `Pass ${name}`);
  return value;
}

/** Fields that belong to another kind are refused, so a misread request is not prepared as something else. */
function refuseOthers(request: Input, allowed: Array<keyof Input>): void {
  const extra = (['to', 'token', 'spender', 'amount', 'function', 'args', 'value'] as const).filter(name => request[name] !== undefined && !allowed.includes(name));
  if (extra.length) throw new EvmError('INVALID_INPUT', `${extra.join(', ')} do not apply to ${request.kind}`, `Leave out ${extra.join(', ')}`);
}

/** The function a call names, with its arguments encoded; every check that needs no network. */
function callFunction(request: Input): { item: AbiFunction; data: Hex } {
  const item = parseFunction(need(request.function, 'function', 'call')).item;
  if (!item) throw new EvmError('INVALID_INPUT', `${request.function} has no parameter types`, "Pass the function with its parameter types, such as 'deposit(uint256,address)'");
  const selector = toFunctionSelector(item);
  const kind = OWN_KIND[selector];
  if (kind) throw new EvmError('INVALID_INPUT', `${item.name} is prepared with kind '${kind}'`, `Use kind '${kind}', which names the token and amount for the signer`);
  const args = request.args ?? [];
  if (args.length !== item.inputs.length) {
    throw new EvmError('INVALID_INPUT', `${item.name} takes ${item.inputs.length} arguments, and ${args.length} were given`, 'Pass one argument per parameter');
  }
  if (request.value !== undefined && item.stateMutability !== 'payable') {
    throw new EvmError('INVALID_INPUT', `${item.name} is not declared payable, so it cannot take a value`,
      `If the function accepts native currency, mark it, as in '${formatAbiItem(item).replace(/^function /, '')} payable'`);
  }
  return { item, data: encodeFunctionData({ abi: [item], functionName: item.name, args: item.inputs.map((param, index) => coerce(param, args[index])) }) };
}

/** Checks the input before any network call. */
function validate(request: Input): void {
  parseTarget(request.from);
  if (request.kind === 'transfer') {
    refuseOthers(request, ['to', 'token', 'amount']);
    parseTarget(need(request.to, 'to', 'transfer'));
    need(request.amount, 'amount', 'transfer');
    if (request.token !== undefined) contractAddress(request.token);
  } else if (request.kind === 'approve') {
    refuseOthers(request, ['token', 'spender', 'amount']);
    contractAddress(need(request.token, 'token', 'approve'));
    checkedAddress(need(request.spender, 'spender', 'approve'));
    need(request.amount, 'amount', 'approve');
  } else {
    refuseOthers(request, ['to', 'function', 'args', 'value']);
    contractAddress(need(request.to, 'to', 'call'));
    callFunction(request);
  }
}

interface Erc20 {
  address: Address;
  decimals: number;
  label: string;
}

async function erc20(pinned: Pinned, value: string): Promise<Erc20> {
  const address = contractAddress(value);
  const [decimals, symbol] = await readEach(pinned, [
    { address, abi: erc20Abi, functionName: 'decimals' },
    { address, abi: erc20Abi, functionName: 'symbol' },
  ]);
  if (typeof decimals !== 'number' || decimals > 255) {
    throw new EvmError('INVALID_INPUT', `${address} on ${pinned.chain.name} does not answer decimals() as an ERC-20 token`, 'Check the token address; inspect says what it is');
  }
  return { address, decimals, label: tokenLabel(symbol, address) };
}

/** Recipients that lose what they are sent. */
function recipientWarnings(recipient: Address, token?: Address): string[] {
  if (recipient === zeroAddress) return ['The recipient is the zero address: whatever is sent there cannot be recovered.'];
  if (token && recipient === token) return ['The recipient is the token contract itself, where most tokens are locked for good.'];
  return [];
}

async function transferPlan(pinned: Pinned, request: Input, recipient: Party): Promise<Plan> {
  const { chain } = pinned;
  const to = partyText(recipient, chain.id);
  if (request.token === undefined) {
    const value = parseAmount(request.amount!, chain.nativeCurrency.decimals);
    const sent = amount(value, chain.nativeCurrency.decimals);
    return {
      to: recipient.address, data: '0x', value,
      effect: `send ${grouped(sent.formatted)} ${chain.nativeCurrency.symbol} to ${to}`,
      warnings: recipientWarnings(recipient.address),
      eip681: `ethereum:${recipient.address}@${chain.id}?value=${value}`,
      abi: [],
      details: { recipient: recipient.address, ...(recipient.ens ? { recipientEns: recipient.ens } : {}), amount: sent },
    };
  }
  const token = await erc20(pinned, request.token);
  const raw = parseAmount(request.amount!, token.decimals);
  const sent = amount(raw, token.decimals);
  return {
    to: token.address,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient.address, raw] }),
    value: 0n,
    effect: `send ${grouped(sent.formatted)} ${token.label} to ${to}`,
    warnings: recipientWarnings(recipient.address, token.address),
    eip681: `ethereum:${token.address}@${chain.id}/transfer?address=${recipient.address}&uint256=${raw}`,
    abi: erc20Abi,
    details: { token: token.address, recipient: recipient.address, ...(recipient.ens ? { recipientEns: recipient.ens } : {}), amount: sent },
  };
}

async function approvePlan(pinned: Pinned, request: Input): Promise<Plan> {
  const token = await erc20(pinned, request.token!);
  const spender = checkedAddress(request.spender!);
  const raw = request.amount!.trim().toLowerCase() === 'unlimited' ? maxUint256 : parseAmount(request.amount!, token.decimals);
  const unlimited = raw >= UNLIMITED;
  return {
    to: token.address,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, raw] }),
    value: 0n,
    effect: `let ${spender} spend ${unlimited ? 'an unlimited amount' : grouped(amount(raw, token.decimals).formatted)} of ${token.label}`,
    warnings: unlimited ? [`This is an unlimited approval: ${spender} can move all of the sender's ${token.label}, now and later, until the approval is revoked.`] : [],
    eip681: `ethereum:${token.address}@${pinned.chain.id}/approve?address=${spender}&uint256=${raw}`,
    abi: erc20Abi,
    details: { token: token.address, spender, amount: { ...amount(raw, token.decimals), unlimited } },
  };
}

async function callPlan(pinned: Pinned, request: Input): Promise<Plan> {
  const { chain } = pinned;
  const to = contractAddress(request.to!);
  const { item, data } = callFunction(request);
  if ((await pinned.client.getCode({ address: to, blockNumber: pinned.blockNumber }) ?? '0x') === '0x') {
    throw new EvmError('INVALID_INPUT', `${to} has no contract code on ${chain.name} ${pinned.at}`, 'Check the address and the chain; a call there would do nothing, and any value would be lost');
  }
  const value = request.value === undefined ? 0n : parseAmount(request.value, chain.nativeCurrency.decimals);
  // The arguments as the calldata encodes them, so the summary shows what is signed; anything cut is said first.
  const { args = [] } = decodeFunctionData({ abi: [item], data });
  const cut: Cut = { truncated: false };
  const shownArgs = item.inputs.map((param, index) => jsonValue(param, args[index], cut, signedText));
  const signature = onchainText(formatAbiItem(item).replace(/^function /, ''));
  const selector = data.slice(0, 10);
  const listed = item.inputs.map((param, index) => `${param.name ? `${onchainText(param.name)} = ` : ''}${JSON.stringify(shownArgs[index])}`).join(', ');
  const native = value ? `, sending ${grouped(amount(value, chain.nativeCurrency.decimals).formatted)} ${chain.nativeCurrency.symbol}` : '';
  const flagged = FLAGGED[selector]?.(args);
  const inner = innerCalls(item.inputs, args);
  const warnings = [
    ...(flagged ? [flagged] : []),
    ...(inner.length ? [`This call carries ${inner.join(', ')} inside its arguments, which can move or approve the sender's tokens; what those inner calls do is not shown here.`] : []),
    ...(cut.truncated ? ['Some arguments are too long to show in full here; compare the calldata in the result before signing.'] : []),
  ];
  return {
    to,
    data,
    value,
    effect: `call ${signature} (selector ${selector}) on ${to} with ${listed || 'no arguments'}${native}`,
    warnings,
    truncated: cut.truncated,
    abi: [item],
    details: { contract: to, function: signature, selector, args: shownArgs, value: amount(value, chain.nativeCurrency.decimals) },
  };
}

type Check = { status: 'ok'; gasEstimate: string } | { status: 'reverts' | 'insufficient funds'; reason: string };

const insufficientFunds = (error: unknown): boolean => {
  for (let current = error; current instanceof Error; current = current.cause) if (current.name === 'InsufficientFundsError') return true;
  return false;
};

/**
 * Asks the node for a gas estimate at the pinned block, which runs the transaction once. A
 * successful estimate says only that it did not revert as of that block, not what it changes. A
 * revert and a sender short of native currency are answers; any other failure is an error, so a
 * flaky node never reads as a verdict on the transaction.
 */
async function check(pinned: Pinned, from: Address, plan: Plan): Promise<Check> {
  try {
    const gas = await pinned.client.estimateGas({ account: from, to: plan.to, data: plan.data, value: plan.value, blockNumber: pinned.blockNumber });
    return { status: 'ok', gasEstimate: gas.toString() };
  } catch (error) {
    if (insufficientFunds(error)) return { status: 'insufficient funds', reason: `${from} does not hold enough ${pinned.chain.nativeCurrency.symbol} for the value and the gas` };
    const decoded = decodedRevert(error, plan.abi);
    if (decoded) return { status: 'reverts', reason: `it would revert with ${decoded}` };
    const evmError = toEvmError(error);
    if (evmError.code === 'CONTRACT_REVERTED') return { status: 'reverts', reason: 'it would revert without a reason' };
    throw evmError;
  }
}

/** The current fee per gas, refusing an endpoint that reports zero, which no live chain charges. */
async function feePerGas(pinned: Pinned): Promise<{ fields: Record<string, string>; max: bigint }> {
  const fees = await pinned.client.estimateFeesPerGas().catch(error => { throw toEvmError(error); });
  const max = fees.maxFeePerGas ?? fees.gasPrice ?? 0n;
  if (max === 0n) {
    throw new EvmError('RPC_ERROR', `The endpoint for ${pinned.chain.name} reports a gas price of 0`, 'Set EVM_RPC_<chainId> to a live endpoint for this chain; a zero price means a local or misconfigured node');
  }
  const fields: Record<string, string> = fees.maxFeePerGas !== undefined
    ? { maxFeePerGas: fees.maxFeePerGas.toString(), maxPriorityFeePerGas: String(fees.maxPriorityFeePerGas ?? 0n) }
    : { gasPrice: max.toString() };
  return { fields, max };
}

/** A Safe Transaction Builder batch file, for a sender that is a Safe. It is dated by the checked block. */
function safeBatch(pinned: Pinned, from: Address, plan: Plan) {
  return {
    version: '1.0',
    chainId: String(pinned.chain.id),
    createdAt: Number(pinned.timestamp) * 1000,
    meta: { name: 'Prepared transaction', description: plan.effect, txBuilderVersion: '1.16.5', createdFromSafeAddress: from },
    transactions: [{ to: plan.to, value: plan.value.toString(), data: plan.data, contractMethod: null, contractInputsValues: null }],
  };
}

/** cast send for the same transaction, from the checked sender; the human adds the RPC URL and a signer. */
function castCommand(pinned: Pinned, from: Address, plan: Plan): string {
  const parts = ['cast send', `--chain ${pinned.chain.id}`, `--rpc-url <${pinned.chain.name} RPC URL>`, `--from ${from}`, plan.to];
  if (plan.data !== '0x') parts.push(plan.data);
  if (plan.value) parts.push(`--value ${plan.value}`);
  return parts.join(' ');
}

export const prepareTool = defineTool({
  name: 'prepare',
  title: 'Prepare transaction',
  description: 'Builds an unsigned transaction for a transfer (native or ERC-20), an ERC-20 approval or a contract call, and hands it off for the '
    + 'human to sign in their own wallet: an EIP-681 link, a cast send command, a Safe Transaction Builder file and the raw fields. The summary shows '
    + "what is signed (a call's decoded arguments too, and says when one is too long to show) and states risks first, such as an unlimited approval "
    + 'or a token call inside a multicall. Off mainnet, an ENS name resolves through its record for that chain. It asks the node for a gas estimate, '
    + 'which shows whether it would revert as of the latest block, but does not simulate its effects. Nothing is signed or sent.',
  input,
  hints: READ_ONLY,
  async run(request): Promise<ToolResult> {
    validate(request);
    const pinned = await pinBlock(request.chain);
    const { chain } = pinned;
    // Funds move on this chain, so a name resolves through its record for this chain, not its Ethereum address.
    const party = (value: string) => resolveParty(parseTarget(value), chain.id, pinned.blockNumber, { forChain: true });
    const sender = await party(request.from);
    const plan = request.kind === 'transfer' ? await transferPlan(pinned, request, await party(request.to!))
      : request.kind === 'approve' ? await approvePlan(pinned, request)
        : await callPlan(pinned, request);
    const [checked, fees] = await Promise.all([check(pinned, sender.address, plan), feePerGas(pinned)]);
    const maxCost = checked.status === 'ok' ? amount(BigInt(checked.gasEstimate) * fees.max, chain.nativeCurrency.decimals) : undefined;
    const verdict = checked.status === 'ok'
      ? `The node's gas estimate ${pinned.at} did not revert: about ${BigInt(checked.gasEstimate).toLocaleString('en-US')} gas, up to `
        + `${grouped(maxCost!.formatted)} ${chain.nativeCurrency.symbol} at current fees.`
      : `Checked ${pinned.at}: ${checked.reason}. Fix that before sending.`;
    const lines = [
      ...plan.warnings,
      `Prepared for ${partyText(sender, chain.id)} to ${plan.effect}, on ${chain.name}.`,
      `${verdict} Its effects were not simulated. Nothing was signed or sent.`,
      `To sign it: ${plan.eip681 ? 'open the EIP-681 link in a wallet, ' : ''}run the cast command with an RPC URL and a signer such as --ledger, `
        + 'or load the Safe Transaction Builder file in the Safe app; the raw fields are in the result.',
    ];
    return {
      summary: lines.join('\n'),
      data: {
        kind: request.kind,
        from: sender.address,
        ...(sender.ens ? { fromEns: sender.ens } : {}),
        ...plan.details,
        ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
        check: checked,
        simulated: false,
        transaction: { chainId: chain.id, from: sender.address, to: plan.to, data: plan.data, value: plan.value.toString() },
        fees: { ...fees.fields, ...(maxCost ? { maxCost } : {}) },
        handoff: {
          ...(plan.eip681 ? { eip681: plan.eip681 } : {}),
          cast: castCommand(pinned, sender.address, plan),
          safeTransactionBuilder: safeBatch(pinned, sender.address, plan),
        },
      },
      meta: pinned.meta(),
      ...(plan.truncated ? { truncated: true } : {}),
    };
  },
});
