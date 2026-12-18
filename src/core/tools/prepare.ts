import { z } from 'zod';
import {
  Eip1559FeesNotSupportedError,
  decodeFunctionData, encodeFunctionData, erc20Abi, maxUint256, toFunctionSelector, zeroAddress,
  type Abi, type AbiFunction, type AbiParameter, type Address, type Hex,
} from 'viem';
import { formatAbiItem } from 'viem/utils';
import { checkedAddress } from '../address.js';
import { parseTarget, resolveParty, type Party } from '../ens.js';
import { decodedRevert, EvmError, toEvmError } from '../errors.js';
import { verifiedFunctions } from '../explorers.js';
import { amount, grouped, MAX_SYMBOL, onchainText, parseAmount, type ToolResult } from '../output.js';
import { knownSpender, knownToken, shortAddress, spenderName, tokenName } from '../registry.js';
import { getReviewPageProvider, type ReviewPageRequest } from '../review-page.js';
import { defineTool, READ_ONLY } from '../tool.js';
import { pinBlock, readEach, type Pinned } from './pinned.js';
import { coerce, jsonValue, MAX_OUTPUT_BYTES, MAX_OUTPUT_ITEMS, parseFunction, type Cut, type TextView } from './read.js';
import { contractAddress, visibleText } from './source.js';

export const input = z.object({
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
  confirmUnlimited: z.boolean().optional().describe(
    'approve and call: required to build an unlimited approval (amount "unlimited", or a setApprovalForAll that grants all). '
    + 'Without it, an unlimited request is refused with a plain error that offers the exact amount instead. Pass only when the person has knowingly chosen unlimited.'),
  reviewPage: z.boolean().optional().describe(
    'When true, and the operator has enabled the review page, also return a loopback link to a local page '
    + 'that shows the same verify card and lets the person sign in their own browser wallet. Off by default; the server never holds a key.'),
});
export type Input = z.infer<typeof input>;

/** An approval at or above 2^255 is the "unlimited" approval wallets set, and is gated behind a confirm. */
const UNLIMITED = 2n ** 255n;

/**
 * An approval at or above 2^128 is effectively unlimited: no real token has that many units, so the
 * amount can never be spent down and the approval behaves like an unlimited one. It is warned about
 * in the same plain words, so requesting a huge finite number cannot slip past the unlimited warning.
 */
const EFFECTIVELY_UNLIMITED = 2n ** 128n;

/**
 * What a transfer or an approval moves, as numbers and addresses rather than prose, for a caller that
 * judges it against a policy. Only these two kinds have it; a call does not, so it cannot be judged.
 */
export interface PlanEffects {
  kind: 'transfer' | 'approve';
  /** The ERC-20 moved; absent for the chain's native currency. `listed` is the symbol on Uniswap's list, never the token's own claim. */
  token?: { address: Address; decimals: number; listed?: string };
  /** In base units: the value sent, or the allowance granted. */
  amount: bigint;
  recipient?: Address;
  spender?: Address;
  /** An allowance that is unlimited, effectively unlimited, or covers the whole supply. */
  unlimited?: boolean;
}

/** What the transaction does, as the summary and the handoffs describe it. */
export interface Plan {
  to: Address;
  data: Hex;
  value: bigint;
  /** One plain sentence in human units, without the trailing period. */
  effect: string;
  /** What the person should see in their wallet and check, without a network prefix (run() adds it). */
  card: string;
  /** How the person signs this by hand if the link does not open, or undefined when there is none. */
  manual?: string;
  /** Risks the summary states before anything else, in plain words. */
  warnings: string[];
  /** The EIP-681 link, for the actions it can express. */
  eip681?: string;
  /** The ABI to decode a revert with. */
  abi: Abi;
  details: Record<string, unknown>;
  /** The moved amounts, for a transfer or an approval. */
  effects?: PlanEffects;
}

/** An address or ENS name as the person checks it: the name when there is one, always with a short address. */
function partyShort(party: Party): string {
  return party.ens ? `"${onchainText(party.ens, MAX_SYMBOL * 2)}" (${shortAddress(party.address)})` : shortAddress(party.address);
}

function raised(spender: unknown, added: unknown): string {
  return `This call raises the allowance of ${spender}${(added as bigint) >= UNLIMITED ? ' by an unlimited amount' : ''}, letting it move more of the sender's tokens.`;
}

/** An ERC-7579 execution, whose mode's first byte is its call type; 0xff is a delegatecall. */
function accountMode(mode: unknown): string {
  return String(mode).slice(2, 4).toLowerCase() === 'ff'
    ? "This call makes the account run another contract's code as itself (a delegatecall), which can do anything with its funds and settings."
    : 'This call makes the account run one or more calls, which are not decoded here.';
}

function batch(): string {
  return 'This call runs several calls in one, which are not decoded here; check what each one does before signing.';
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
  'increaseAllowance(address,uint256)': ([spender, added]) => raised(spender, added),
  'increaseApproval(address,uint256)': ([spender, added]) => raised(spender, added),
  'transferFrom(address,address,uint256)': ([from, to]) => `This call moves tokens from ${from} to ${to}.`,
  'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)': ([, spender]) => `This call submits a signed permit that lets ${spender} spend the owner's tokens.`,
  'permit(address,address,uint256,uint256,bytes)': ([, spender]) => `This call submits a signed permit that lets ${spender} spend the owner's tokens.`,
  'permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)': ([, spender, , , allowed]) => (allowed
    ? `This call submits a signed permit that lets ${spender} spend all of the holder's tokens.` : undefined),
  'permit(address,uint256,uint256,bytes)': ([spender, id]) => `This call submits a signed permit that lets ${spender} move NFT ${id}.`,
  // Permit2: allowances it holds, signed permits for them, and transfers it makes against them.
  'approve(address,address,uint160,uint48)': ([token, spender]) => `This call sets a Permit2 allowance letting ${spender} move the sender's ${token}.`,
  'permit(address,((address,uint160,uint48,uint48),address,uint256),bytes)': () => "This call submits a signed Permit2 allowance, letting a spender move the owner's tokens.",
  'permit(address,((address,uint160,uint48,uint48)[],address,uint256),bytes)': () => "This call submits a signed Permit2 allowance, letting a spender move several of the owner's tokens.",
  'transferFrom(address,address,uint160,address)': ([from, to, , token]) => `This call moves ${token} from ${from} to ${to} through Permit2.`,
  'transferFrom((address,address,uint160,address)[])': () => 'This call moves a batch of tokens through Permit2.',
  'permitTransferFrom(((address,uint256),uint256,uint256),(address,uint256),address,bytes)': () => "This call moves the owner's tokens through Permit2 with a signed permit.",
  'permitTransferFrom(((address,uint256)[],uint256,uint256),(address,uint256)[],address,bytes)': () => "This call moves the owner's tokens through Permit2 with a signed permit.",
  'permitWitnessTransferFrom(((address,uint256),uint256,uint256),(address,uint256),address,bytes32,string,bytes)': () => "This call moves the owner's tokens through Permit2 with a signed permit.",
  // NFTs: ERC-721 and ERC-1155 transfers.
  'safeTransferFrom(address,address,uint256)': ([from, to, id]) => `This call moves NFT ${id} from ${from} to ${to}.`,
  'safeTransferFrom(address,address,uint256,bytes)': ([from, to, id]) => `This call moves NFT ${id} from ${from} to ${to}.`,
  'safeTransferFrom(address,address,uint256,uint256,bytes)': ([from, to, id]) => `This call moves token ${id} from ${from} to ${to}.`,
  'safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)': ([from, to]) => `This call moves a batch of tokens from ${from} to ${to}.`,
  // Control of a contract: upgrades, ownership and roles.
  'upgradeTo(address)': ([code]) => `This call upgrades the contract to the code at ${code}, which can change everything it does.`,
  'upgradeToAndCall(address,bytes)': ([code]) => `This call upgrades the contract to the code at ${code} and runs it, which can change everything the contract does.`,
  'changeAdmin(address)': ([admin]) => `This call hands control of the proxy to ${admin}.`,
  'diamondCut((address,uint8,bytes4[])[],address,bytes)': () => "This call replaces the contract's functions, which can change everything it does.",
  'transferOwnership(address)': ([owner]) => `This call makes ${owner} the owner of the contract.`,
  'grantRole(bytes32,address)': ([role, account]) => `This call grants role ${role} on the contract to ${account}.`,
  'setOwner(address)': ([owner]) => `This call makes ${owner} the owner of the contract.`,
  'acceptOwnership()': () => 'This call makes the sender the owner of the contract.',
  'renounceOwnership()': () => 'This call leaves the contract with no owner, for good.',
  // Safe: transactions it runs as itself, and changes to who controls it.
  'execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)': ([to, , , operation]) => (Number(operation) === 1
    ? `This call makes the Safe run the code at ${to} as itself (a delegatecall), which can do anything with the Safe's funds and settings.`
    : `This call runs a Safe transaction to ${to}; its data is not decoded here.`),
  'execTransactionFromModule(address,uint256,bytes,uint8)': ([to, , , operation]) => (Number(operation) === 1
    ? `This call makes the Safe run the code at ${to} as itself (a delegatecall), which can do anything with the Safe's funds and settings.`
    : `This call runs a Safe module transaction to ${to}; its data is not decoded here.`),
  'enableModule(address)': ([module]) => `This call enables ${module} as a Safe module, which can then move the Safe's funds without the owners.`,
  'addOwnerWithThreshold(address,uint256)': ([owner]) => `This call adds ${owner} as an owner of the Safe.`,
  'swapOwner(address,address,address)': ([, old, owner]) => `This call replaces Safe owner ${old} with ${owner}.`,
  'removeOwner(address,address,uint256)': ([, owner]) => `This call removes ${owner} as an owner of the Safe.`,
  'changeThreshold(uint256)': ([threshold]) => `This call changes how many owners must sign for the Safe to ${threshold}.`,
  'setGuard(address)': ([guard]) => `This call sets ${guard} as the Safe's guard, which checks every transaction it runs.`,
  'setFallbackHandler(address)': ([handler]) => `This call sets ${handler} as the Safe's fallback handler.`,
  // Batches, whose inner calls are not decoded; token calls found inside are named too.
  'multicall(bytes[])': batch,
  'multicall(uint256,bytes[])': batch,
  'aggregate((address,bytes)[])': batch,
  'aggregate3((address,bool,bytes)[])': batch,
  'aggregate3Value((address,bool,uint256,bytes)[])': batch,
  'multiSend(bytes)': batch,
  'batch(bytes[],bool)': batch,
  'execute(bytes,bytes[])': batch,
  'execute(bytes,bytes[],uint256)': batch,
  'multicall(bytes32,bytes[])': batch,
  'tryAggregate(bool,(address,bytes)[])': batch,
  'tryBlockAndAggregate(bool,(address,bytes)[])': batch,
  'blockAndAggregate((address,bytes)[])': batch,
  // Smart accounts: ERC-4337 entry points and accounts, and ERC-7579 modes, which can delegatecall.
  'handleOps((address,uint256,bytes,bytes,uint256,uint256,uint256,uint256,uint256,bytes,bytes)[],address)': batch,
  'handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)': batch,
  'executeUserOp((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes),bytes32)': () => 'This call runs a user operation for the account; its calls are not decoded here.',
  'execute(address,uint256,bytes)': ([to]) => `This call makes the account call ${to}; its data is not decoded here.`,
  'executeBatch(address[],bytes[])': batch,
  'executeBatch(address[],uint256[],bytes[])': batch,
  'executeBatch((address,uint256,bytes)[])': batch,
  'execute(bytes32,bytes)': ([mode]) => accountMode(mode),
  'executeFromExecutor(bytes32,bytes)': ([mode]) => accountMode(mode),
};
const bySelector = <T>(table: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(table).map(([signature, entry]) => [toFunctionSelector(signature), entry]));
const OWN_KIND = bySelector(OWN_KIND_SIGNATURES);
const FLAGGED = bySelector(Object.fromEntries(Object.entries(FLAGGED_SIGNATURES).map(([signature, warn]) => [signature, { signature, warn }])));
/** Every function above but the batches, by selector, to name one found inside a call's bytes arguments. */
const MOVES_TOKENS = bySelector(Object.fromEntries([...Object.keys(OWN_KIND_SIGNATURES), ...Object.keys(FLAGGED_SIGNATURES)]
  .filter(signature => FLAGGED_SIGNATURES[signature] !== batch).map(signature => [signature, signature])));

/**
 * Functions above whose selector appears anywhere in the calldata's arguments, at any byte offset:
 * a multicall's entries, a Safe's execTransaction, a packed MultiSend, a wrapper inside a wrapper.
 * The raw calldata is scanned rather than what the types call `bytes`, since a request can type
 * the same words as integers. A selector matching by chance is about one in four billion per position.
 */
function innerCalls(data: Hex): string[] {
  const hex = data.slice(10).toLowerCase();
  const found: string[] = [];
  for (const [selector, signature] of Object.entries(MOVES_TOKENS)) {
    const needle = selector.slice(2);
    for (let at = hex.indexOf(needle); at !== -1; at = hex.indexOf(needle, at + 1)) {
      if (at % 2 === 0) {
        found.push(signature);
        break;
      }
    }
  }
  return found;
}

/** Longest string argument shown; a call with a longer one is refused, as is one with a longer array or bytes. */
const MAX_SHOWN_STRING = 512;

/** A signed string as the signer should see it: invisible, bidi and blank-looking characters as [U+XXXX]; the summary's JSON escapes quotes and newlines. */
const signedText: TextView = (value, cut) => {
  const text = String(value);
  if (text.length > MAX_SHOWN_STRING) cut.truncated = true;
  return visibleText(text);
};

/** A parameter's canonical type, with tuples spelled out. */
const typeOf = (param: AbiParameter): string => (param.type.startsWith('tuple')
  ? `(${((param as { components?: readonly AbiParameter[] }).components ?? []).map(typeOf).join(',')})${param.type.slice(5)}` : param.type);
const signatureOf = (item: AbiFunction): string => `${item.name}(${item.inputs.map(typeOf).join(',')})`;

/** The function with only the parameter names `keep` accepts, the rest removed, so those arguments show by type. */
function renamed(item: AbiFunction, keep: (name: string) => boolean): AbiFunction {
  const visit = (param: AbiParameter): AbiParameter => {
    const components = (param as { components?: readonly AbiParameter[] }).components;
    return { ...param, name: param.name && keep(param.name) ? param.name : '', ...(components ? { components: components.map(visit) } : {}) } as AbiParameter;
  };
  return { ...item, inputs: item.inputs.map(visit) };
}

/**
 * A name that reads as one identifier, so it cannot make one argument look like two, and is not a
 * property every object already has, such as __proto__, which would show the prototype instead.
 */
const IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;
const shownName = (name: string): boolean => IDENTIFIER.test(name) && !(name in Object.prototype);

/** A parameter name used twice in one list, at any depth, which would let one value hide another. */
function repeatedName(params: readonly AbiParameter[]): string | undefined {
  const names = params.map(param => param.name).filter((name): name is string => Boolean(name));
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated) return repeated;
  for (const param of params) {
    const components = (param as { components?: readonly AbiParameter[] }).components;
    const inner = components && repeatedName(components);
    if (inner) return inner;
  }
  return undefined;
}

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
  if (kind) {
    throw new EvmError('INVALID_INPUT', `${item.name} is prepared with kind '${kind}', for an ERC-20 token`,
      `Use kind '${kind}', which names the token and amount for the signer; an NFT ${item.name} is not supported yet`);
  }
  // A function sharing a flagged selector runs as the flagged one on a contract that has it, so it is refused rather than read the request's way.
  const flagged = FLAGGED[selector];
  if (flagged && signatureOf(item) !== flagged.signature) {
    throw new EvmError('INVALID_INPUT', `${signatureOf(item)} has selector ${selector}, the same as ${flagged.signature}`, `Pass '${flagged.signature}' if that is the function meant`);
  }
  // Names are never shown from a request, but repeated ones are refused anyway, as a sign of a forged signature.
  const repeated = repeatedName(item.inputs);
  if (repeated) throw new EvmError('INVALID_INPUT', `${item.name} names more than one parameter ${JSON.stringify(repeated)}`, 'Give each parameter its own name, or leave the names out');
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
  /** The token's own symbol, sanitized, when it answers one. */
  symbol?: string;
  /** On Uniswap's token list for this chain. */
  known: boolean;
  /** The symbol the list gives it, when it is listed. */
  listed?: string;
  /** The short name for prose: the list symbol, the quoted onchain symbol, or "tokens". */
  short: string;
  /** The total supply, when the token answers it. */
  supply?: bigint;
}

async function erc20(pinned: Pinned, value: string): Promise<Erc20> {
  const address = contractAddress(value);
  const [decimals, symbol, supply] = await readEach(pinned, [
    { address, abi: erc20Abi, functionName: 'decimals' },
    { address, abi: erc20Abi, functionName: 'symbol' },
    { address, abi: erc20Abi, functionName: 'totalSupply' },
  ]);
  if (typeof decimals !== 'number' || decimals > 255) {
    throw new EvmError('INVALID_INPUT', `${address} ${pinned.at} does not answer decimals() as an ERC-20 token`, 'Check the token address; inspect says what it is');
  }
  const safeSymbol = typeof symbol === 'string' ? onchainText(symbol, MAX_SYMBOL) : undefined;
  const listed = knownToken(pinned.chain.id, address);
  return {
    address,
    decimals,
    ...(safeSymbol ? { symbol: safeSymbol } : {}),
    known: Boolean(listed),
    ...(listed ? { listed: listed.symbol } : {}),
    short: listed ? listed.symbol : safeSymbol ? `"${safeSymbol}"` : 'tokens',
    ...(typeof supply === 'bigint' ? { supply } : {}),
  };
}

function tokenRef(token: Erc20): NonNullable<PlanEffects['token']> {
  return { address: token.address, decimals: token.decimals, ...(token.listed ? { listed: token.listed } : {}) };
}

/** An ERC-20 amount as the person reads it: the whole-unit amount and the token's short name, no base units. */
function tokenAmount(raw: bigint, token: Erc20): string {
  return `${grouped(amount(raw, token.decimals).formatted)} ${token.short}`;
}

/** A warning when a token is not on the list, so one that only calls itself USDC cannot pass for the real token. */
function tokenIdentityWarning(token: Erc20): string[] {
  return token.known ? [] : [`The token at ${token.address} is not on Uniswap's token list; it only calls itself ${token.short}. Check its address before trusting it.`];
}

/** What a native transfer runs: nothing for a plain account, code for a contract or a delegated account. */
async function recipientCode(pinned: Pinned, recipient: Address): Promise<string[]> {
  const code = await pinned.client.getCode({ address: recipient, blockNumber: pinned.blockNumber }) ?? '0x';
  if (code === '0x') return [];
  if (code.toLowerCase().startsWith('0xef0100')) return [`The recipient delegates its account to contract code (EIP-7702), which runs when it receives ${pinned.chain.nativeCurrency.symbol}.`];
  return [`The recipient is a contract: sending it ${pinned.chain.nativeCurrency.symbol} runs its code, and it may have no way to send it back.`];
}

/** Recipients that lose what they are sent. */
function recipientWarnings(recipient: Address, token?: Address): string[] {
  if (recipient === zeroAddress) return ['The recipient is the zero address: whatever is sent there cannot be recovered.'];
  if (token && recipient === token) return ['The recipient is the token contract itself, where most tokens are locked for good.'];
  return [];
}

async function transferPlan(pinned: Pinned, request: Input, recipient: Party): Promise<Plan> {
  const { chain } = pinned;
  const to = partyShort(recipient);
  const sym = chain.nativeCurrency.symbol;
  if (request.token === undefined) {
    const value = parseAmount(request.amount!, chain.nativeCurrency.decimals);
    const sent = amount(value, chain.nativeCurrency.decimals);
    const whole = grouped(sent.formatted);
    return {
      to: recipient.address, data: '0x', value,
      effect: `send ${whole} ${sym} to ${to}`,
      card: `${whole} ${sym}, to ${partyShort(recipient)}`,
      manual: `send ${whole} ${sym} on ${chain.name} to ${recipient.address}`,
      warnings: [...recipientWarnings(recipient.address), ...await recipientCode(pinned, recipient.address)],
      eip681: `ethereum:${recipient.address}@${chain.id}?value=${value}`,
      abi: [],
      details: { recipient: recipient.address, ...(recipient.ens ? { recipientEns: recipient.ens } : {}), amount: sent },
      effects: { kind: 'transfer', amount: value, recipient: recipient.address },
    };
  }
  const token = await erc20(pinned, request.token);
  const raw = parseAmount(request.amount!, token.decimals);
  const sent = amount(raw, token.decimals);
  const human = tokenAmount(raw, token);
  return {
    to: token.address,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient.address, raw] }),
    value: 0n,
    effect: `send ${human} to ${to}`,
    card: `${human}${token.known ? '' : ` (token ${shortAddress(token.address)})`}, to ${partyShort(recipient)}`,
    manual: `send ${human} on ${chain.name} to ${recipient.address}`,
    warnings: [...recipientWarnings(recipient.address, token.address), ...tokenIdentityWarning(token)],
    eip681: `ethereum:${token.address}@${chain.id}/transfer?address=${recipient.address}&uint256=${raw}`,
    abi: erc20Abi,
    details: { token: token.address, tokenSymbol: token.symbol ?? null, onTokenList: token.known, recipient: recipient.address, ...(recipient.ens ? { recipientEns: recipient.ens } : {}), amount: sent },
    effects: { kind: 'transfer', token: tokenRef(token), amount: raw, recipient: recipient.address },
  };
}

async function approvePlan(pinned: Pinned, request: Input, owner: Address): Promise<Plan> {
  const { chain } = pinned;
  const token = await erc20(pinned, request.token!);
  const spender = checkedAddress(request.spender!);
  const spenderDisp = spenderName(chain.id, spender);
  const spenderKnown = knownSpender(chain.id, spender) !== undefined;
  const raw = request.amount!.trim().toLowerCase() === 'unlimited' ? maxUint256 : parseAmount(request.amount!, token.decimals);
  const unlimited = raw >= UNLIMITED;
  // Unlimited is the most dangerous thing a person is asked to sign, so it is built only on an explicit, deliberate confirm.
  if (unlimited && !request.confirmUnlimited) {
    throw new EvmError('INVALID_INPUT',
      `An unlimited approval lets ${spenderDisp} move all of the holder's ${token.short} with no limit, now and later`,
      'Pass the exact amount to approve instead, such as the amount to be spent now, so the spender can never take more; to build an unlimited approval anyway, set confirmUnlimited true');
  }
  // A huge but finite amount behaves like an unlimited one, so it is warned about the same way.
  const effectivelyUnlimited = !unlimited && raw >= EFFECTIVELY_UNLIMITED;
  // Short of unlimited, an approval for the whole supply, or for all the sender holds, still lets the spender take everything.
  const coversSupply = !unlimited && !effectivelyUnlimited && token.supply !== undefined && token.supply > 0n && raw >= token.supply;
  const [held] = unlimited || effectivelyUnlimited || coversSupply ? [] : await readEach(pinned, [{ address: token.address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }]);
  const coversBalance = typeof held === 'bigint' && held > 0n && raw >= held;
  const tokenAddr = token.known ? '' : ` (${shortAddress(token.address)})`;
  const capHint = 'A safer option is a capped approval for only the amount needed now; call prepare again with that amount, or amount 0 to remove an approval later.';
  const warnings = [
    ...(unlimited ? [`Warning: this unlimited approval lets ${spenderDisp} move ALL of the holder's ${token.short}, now and in future, until the approval is removed. This is a common way wallets are drained.`, capHint]
      : effectivelyUnlimited ? [`Warning: this approval is for an effectively unlimited amount, far more ${token.short} than could ever exist, so ${spenderDisp} can move all the holder has, now and in future, until it is removed. This is a common way wallets are drained.`, capHint]
        : coversSupply ? [`Warning: this approval covers the token's whole current supply, so ${spenderDisp} can move all of the holder's ${token.short} until it is removed.`, capHint]
          : coversBalance ? [`Warning: this approval covers everything the holder now holds of ${token.short}, so ${spenderDisp} can move all of it until the approval is used or removed.`, capHint] : []),
    ...(!spenderKnown ? [`The spender ${shortAddress(spender)} is not on our list of known, trusted spenders; approve only an app the holder already uses and trusts.`] : []),
    ...tokenIdentityWarning(token),
  ];
  return {
    to: token.address,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, raw] }),
    value: 0n,
    effect: `let ${spenderDisp} spend ${unlimited ? `an unlimited amount of ${token.short}` : tokenAmount(raw, token)}`,
    card: `token ${token.short}${tokenAddr}, spender ${spenderDisp}${unlimited ? ', unlimited amount' : `, amount ${tokenAmount(raw, token)}`}`,
    manual: `an approval cannot be made from a wallet's approvals screen; use the app's own approve button for ${spenderDisp}`,
    warnings,
    eip681: `ethereum:${token.address}@${chain.id}/approve?address=${spender}&uint256=${raw}`,
    abi: erc20Abi,
    details: { token: token.address, tokenSymbol: token.symbol ?? null, onTokenList: token.known, spender, spenderName: spenderKnown ? spenderDisp : null, amount: { ...amount(raw, token.decimals), unlimited, ...(effectivelyUnlimited ? { effectivelyUnlimited } : {}), ...(coversSupply ? { coversSupply } : {}), ...(coversBalance ? { coversBalance } : {}) } },
    effects: { kind: 'approve', token: tokenRef(token), amount: raw, spender, unlimited: unlimited || effectivelyUnlimited || coversSupply },
  };
}

async function callPlan(pinned: Pinned, request: Input): Promise<Plan> {
  const { chain } = pinned;
  const to = contractAddress(request.to!);
  const { item: requested, data } = callFunction(request);
  if ((await pinned.client.getCode({ address: to, blockNumber: pinned.blockNumber }) ?? '0x') === '0x') {
    throw new EvmError('INVALID_INPUT', `${to} has no contract code ${pinned.at}`, 'Check the address and the chain; a call there would do nothing, and any value would be lost');
  }
  const value = request.value === undefined ? 0n : parseAmount(request.value, chain.nativeCurrency.decimals);
  const selector = data.slice(0, 10) as Hex;
  const signature = signatureOf(requested);
  // Parameter names change nothing that is signed, so the summary takes them only from a verified ABI.
  const lookup = await verifiedFunctions(chain.id, to, selector);
  // The contract's own ABI comes first, so an implementation cannot override what the target declares.
  const verified = lookup.matches[0];
  if (verified && signatureOf(verified.item) !== signature) {
    const declared = onchainText(signatureOf(verified.item));
    throw new EvmError('INVALID_INPUT', `Selector ${selector} on ${to} is ${declared} in its verified ABI, not ${signature}`, `Pass '${declared}' if that is the function meant`);
  }
  if (verified && value && verified.item.stateMutability !== 'payable') {
    throw new EvmError('INVALID_INPUT', `${signature} is not payable in the verified ABI of ${to}, so it cannot take a value`, 'Leave out value');
  }
  // Verified names show only as plain identifiers, and not at all if any repeat, since a repeated name decodes as one value.
  const named = verified && renamed(verified.item, shownName);
  const shown = named && !repeatedName(named.inputs) ? named : renamed(requested, () => false);
  // The arguments as the calldata encodes them; a call too long to show in full is refused, never cut.
  // Decoded by position, without names, so no name can stand in for a value; names are attached as the values are shown.
  const { args = [] } = decodeFunctionData({ abi: [renamed(shown, () => false)], data });
  const cut: Cut = { truncated: false };
  const shownArgs = shown.inputs.map((param, index) => jsonValue(param, args[index], cut, signedText));
  if (cut.truncated) {
    throw new EvmError('INVALID_INPUT', `An argument to ${signature} is too long to show in full: strings over ${MAX_SHOWN_STRING} characters, arrays over ${MAX_OUTPUT_ITEMS} items `
      + `and bytes over ${MAX_OUTPUT_BYTES} bytes are refused`, 'prepare shows all of what is signed or nothing; split the call into smaller ones');
  }
  const listed = shown.inputs.map((param, index) => `${param.name ? onchainText(param.name) : typeOf(param)} = ${JSON.stringify(shownArgs[index])}`).join(', ');
  const sent = amount(value, chain.nativeCurrency.decimals);
  // setApprovalForAll(operator, true) is an unlimited NFT approval; like an unlimited ERC-20 approval, it is built only on an explicit confirm.
  if (signature === 'setApprovalForAll(address,bool)' && args[1] === true && !request.confirmUnlimited) {
    throw new EvmError('INVALID_INPUT',
      `setApprovalForAll(${args[0]}, true) lets that operator move every token of this collection the holder owns, now and later`,
      'Approve a single token with a safeTransferFrom flow instead, or to grant approval for all anyway, set confirmUnlimited true');
  }
  const flagged = FLAGGED[selector]?.warn(args);
  const inner = innerCalls(data);
  const unverified = verified ? undefined : lookup.verified
    ? `The verified ABI of ${to} has no function ${signature}, so that name comes from the request, and the call may reach the contract's fallback function instead.`
    : `${to} has no verified source${lookup.explorerUnavailable ? ' that an explorer could confirm just now' : ''}, so the name ${signature} comes from the request and cannot be checked; arguments are shown by type.`;
  const warnings = [
    ...(flagged ? [flagged] : []),
    ...(inner.length ? [`This call carries ${inner.join(', ')} inside its arguments, which can move or approve tokens, change who controls a contract, or run other code as it; those inner calls are not decoded here.`] : []),
    ...(value ? [`This call sends ${grouped(sent.formatted)} ${chain.nativeCurrency.symbol} to the contract.`] : []),
    ...(unverified ? [unverified] : []),
  ];
  const sym = chain.nativeCurrency.symbol;
  // The first address argument is the counterparty the person must check: the operator of a
  // setApprovalForAll, the spender of an approve, the new owner of a transferOwnership. The verify
  // card names it, since that is the most dangerous thing a flagged call does.
  const addrIndex = shown.inputs.findIndex(param => param.type === 'address');
  const keyParty = addrIndex >= 0 && typeof args[addrIndex] === 'string'
    ? `, ${shown.inputs[addrIndex].name ? onchainText(shown.inputs[addrIndex].name, MAX_SYMBOL) : 'address'} ${shortAddress(args[addrIndex] as Address)}`
    : '';
  return {
    to,
    data,
    value,
    effect: `call ${signature} on ${to} with ${listed || 'no arguments'}${value ? `, sending ${grouped(sent.formatted)} ${sym}` : ''}`,
    card: `a contract call to ${shortAddress(to)}, function ${requested.name}${keyParty}${value ? `, sending ${grouped(sent.formatted)} ${sym}` : ''}`,
    warnings,
    abi: verified ? verified.abi : [requested],
    details: {
      contract: to, function: signature, selector, args: shownArgs, value: sent,
      verifiedAbi: verified ? { source: verified.provider, ...(verified.address !== to ? { implementation: verified.address } : {}) } : null,
    },
  };
}

export type Check = { status: 'ok'; gasEstimate: string } | { status: 'reverts' | 'insufficient funds'; reason: string };

const insufficientFunds = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (current.name === 'InsufficientFundsError') return true;
  }
  return false;
};

/**
 * Asks the node for a gas estimate at the pinned block, which runs the transaction once. A
 * successful estimate says only that it did not revert as of that block, not what it changes. A
 * revert and a sender short of native currency are answers; any other failure is an error, so a
 * flaky node never reads as a verdict on the transaction.
 */
export async function checkPlan(pinned: Pinned, from: Address, plan: Plan): Promise<Check> {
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
export async function feePerGas(pinned: Pinned): Promise<{ fields: Record<string, string>; max: bigint }> {
  // A chain from before EIP-1559 has no base fee, and only a gasPrice applies there.
  const fees = await pinned.client.estimateFeesPerGas()
    .catch(error => error instanceof Eip1559FeesNotSupportedError ? pinned.client.estimateFeesPerGas({ chain: undefined, type: 'legacy' }) : Promise.reject(error))
    .catch(error => { throw toEvmError(error); });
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
    meta: { name: 'Prepared transaction', description: [...plan.warnings, `Prepared to ${plan.effect}.`].join(' '), txBuilderVersion: '1.16.5', createdFromSafeAddress: from },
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

/** The full recipient or spender address a plan pays or authorizes, which the verify card shortens. */
function counterparty(plan: Plan): ReviewPageRequest['counterparty'] {
  const { recipient, spender } = plan.details;
  if (typeof spender === 'string') return { label: 'Spender', address: spender };
  if (typeof recipient === 'string') return { label: 'Recipient', address: recipient };
  return undefined;
}

/**
 * Validates the request and builds its plan against one pinned block: the endpoint must serve the
 * chain asked for, and every name resolves through its record for that chain. Used by prepare, and by
 * submit so that both describe the same transaction the same way.
 */
export async function planFor(request: Input): Promise<{ pinned: Pinned; sender: Party; plan: Plan }> {
  validate(request);
  const pinned = await pinBlock(request.chain);
  const { chain } = pinned;
  // Everything built from this is stamped with this chain id, so the endpoint must be serving that chain.
  const reported = await pinned.client.getChainId().catch(error => { throw toEvmError(error); });
  if (reported !== chain.id) {
    throw new EvmError('RPC_CONFIG_INVALID', `The endpoint for ${chain.name} serves chain ${reported}, not ${chain.id}`, `Set EVM_RPC_${chain.id} to an endpoint for ${chain.name}`);
  }
  // Funds move on this chain, so a name resolves through its record for this chain, not its Ethereum address.
  const party = (value: string) => resolveParty(parseTarget(value), chain.id, pinned.blockNumber, { forChain: true });
  const sender = await party(request.from);
  const plan = request.kind === 'transfer' ? await transferPlan(pinned, request, await party(request.to!))
    : request.kind === 'approve' ? await approvePlan(pinned, request, sender.address)
      : await callPlan(pinned, request);
  return { pinned, sender, plan };
}

export const prepareTool = defineTool({
  name: 'prepare',
  title: 'Prepare transaction',
  description: 'Builds an unsigned transfer (native or ERC-20), an ERC-20 approval or a contract call for a person to approve in their own wallet, and never signs or sends. '
    + 'The summary is written for the person: it states any risk first in plain words, gives the amount in whole units with the token name, and ends with one next step, the EIP-681 link to open in their own wallet, next to a verify card of what the wallet should show. '
    + 'Hand the person that link (or, on a phone, a QR of it) and the verify card. Keep the base units, the cast command, the Safe file and the raw transaction, all in structuredContent, out of what you tell a non-technical person unless they ask for them. '
    + 'With reviewPage true, on a server where the operator enabled it, the summary also gives a local page link: hand it to the person to open in the browser that has their wallet, as the signing step. '
    + 'An unlimited approval (amount "unlimited", or a setApprovalForAll that grants all) is refused unless confirmUnlimited is set, and the error offers the exact amount instead; other ways an allowance is granted, such as increaseAllowance, a Permit2 approve or a multicall, are flagged but not refused. '
    + "A token on Uniswap's list is named by its symbol; one that is not is flagged, and a spender on the curated list is named. Off mainnet, an ENS name resolves through its record for that chain. "
    + 'The gas estimate shows only whether it would error as of the latest block, not what it does, so present it as a check, never as a guarantee of safety. Nothing is signed or sent.',
  input,
  hints: READ_ONLY,
  async run(request): Promise<ToolResult> {
    const { pinned, sender, plan } = await planFor(request);
    const { chain } = pinned;
    const [checked, fees] = await Promise.all([checkPlan(pinned, sender.address, plan), feePerGas(pinned)]);
    const maxCost = checked.status === 'ok' ? amount(BigInt(checked.gasEstimate) * fees.max, chain.nativeCurrency.decimals) : undefined;
    const sym = chain.nativeCurrency.symbol;
    const senderShort = partyShort(sender);
    const effectLine = `${plan.effect.charAt(0).toUpperCase()}${plan.effect.slice(1)}, on ${chain.name}.`;
    const lines = [...plan.warnings, effectLine];
    let reviewUrl: string | undefined;
    if (checked.status === 'ok') {
      const l1 = chain.sourceId ? ', plus a small fee to post it to Ethereum' : '';
      lines.push(
        `Checked for obvious errors ${pinned.at}: it would not fail right now, but it was not simulated, so this is not a guarantee of what it does.`,
        `The network fee is about ${grouped(maxCost!.formatted)} ${sym}${l1}, paid from the sending account, which needs ${sym} to cover it.`,
        `Nothing has been signed; ${senderShort} approves this in their own wallet.`,
        `Before approving, the wallet should show: on ${chain.name}, ${plan.card}, from ${senderShort}. If anything differs, reject it.`,
      );
      if (plan.eip681) lines.push(`To approve, open this link in the person's own wallet: ${plan.eip681}${plan.manual ? ` If it does not open, ${plan.manual}.` : ''}`);
      else if (plan.manual) lines.push(`To approve: ${plan.manual}.`);
      // The review page is an alternative signing path: a local page that shows this same card and
      // signs in the person's own browser wallet. It is built only when the person asks and the
      // operator enabled it; the server never holds a key. A failure to build it never fails prepare.
      if (request.reviewPage) {
        const provider = getReviewPageProvider();
        if (!provider) {
          lines.push('A review page was requested, but it is not available here; the link above is the way to sign.');
        } else {
          try {
            const review = await provider({
              network: chain.name, chainId: chain.id, from: sender.address,
              to: plan.to, data: plan.data, value: plan.value.toString(),
              effect: plan.effect, card: plan.card, warnings: plan.warnings,
              counterparty: counterparty(plan),
            });
            reviewUrl = review.url;
            lines.push(`Or review and sign it in a browser wallet at this local page: ${reviewUrl}`);
          } catch {
            lines.push('A review page was requested, but it could not be started; the link above is the way to sign.');
          }
        }
      }
    } else {
      lines.push(checked.status === 'insufficient funds'
        ? `This cannot be prepared to sign: the sending account does not have enough ${sym} on ${chain.name} to cover this and the network fee. Add a little ${sym} and try again.`
        : `This would fail if it were sent (${checked.reason}), so nothing was prepared to sign. Fix that first.`,
        'Nothing has been signed.');
    }
    // The handoff is a transaction ready to sign, so it is offered only when the check passed; a
    // transaction that would revert or has no funds is not one the person should be handed to sign.
    const handoff = checked.status === 'ok'
      ? {
          ...(plan.eip681 ? { eip681: plan.eip681 } : {}),
          ...(reviewUrl ? { reviewPage: reviewUrl } : {}),
          cast: castCommand(pinned, sender.address, plan),
          safeTransactionBuilder: safeBatch(pinned, sender.address, plan),
        }
      : undefined;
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
        ...(handoff ? { handoff } : {}),
      },
      meta: pinned.meta(),
    };
  },
});
