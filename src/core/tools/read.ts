import { z } from 'zod';
import {
  erc20Abi, getAddress, isAddress, parseAbiItem, toFunctionSelector, zeroAddress,
  type Abi, type AbiFunction, type AbiParameter, type Address, type Chain, type Hex, type PublicClient,
} from 'viem';
import { formatAbiItem } from 'viem/utils';
import { positionalErrors, unnamed } from '../abi.js';
import { getChain } from '../chains.js';
import { EvmError, toEvmError, toolErrorData, type ToolErrorData } from '../errors.js';
import { findVerifiedContract, type SourceProvider } from '../explorers.js';
import { onchainText, type ToolResult } from '../output.js';
import { getEndpointLabels } from '../rpc.js';
import { getPublicClient } from '../services/clients.js';
import { defineTool, READ_ONLY } from '../tool.js';
import { blockQuery } from './chains.js';
import { contractAddress, describeAttempts, requireAnswer } from './source.js';

export const MAX_CALLS = 50;
const MAX_FACETS = 30;

const argsSchema = z.array(z.unknown()).max(32).optional()
  .describe('Arguments in order. Integers as decimal strings, addresses and bytes as 0x hex, tuples as arrays or objects.');

const input = z.object({
  chain: z.string().describe("Chain id or name, such as 'base' or '8453'."),
  address: z.string().optional().describe('The contract to call (0x...). Required unless every entry in calls has its own.'),
  function: z.string().optional().describe("A function name ('symbol'), a name with types ('balanceOf(address)'), or a full signature with returns "
    + "('function balanceOf(address) view returns (uint256)'). A full signature needs no verified ABI."),
  args: argsSchema,
  calls: z.array(z.object({
    address: z.string().optional().describe('The contract for this call; defaults to address.'),
    function: z.string().describe('As for function.'),
    args: argsSchema,
  })).min(1).max(MAX_CALLS).optional().describe(`Up to ${MAX_CALLS} reads at the same block, instead of function. Batched through Multicall3 where the chain has it.`),
  block: z.string().optional().describe("A block number, hash or 'latest' (default), 'safe' or 'finalized'. Every read uses the same block."),
});

interface FunctionSpec {
  text: string;
  name: string;
  /** Set when the caller gave the parameter types. */
  item?: AbiFunction;
  /** Set when the caller gave the full signature with return types. */
  complete: boolean;
}

const NAME = /^[A-Za-z_$][\w$]*$/;
const READS = new Set(['view', 'pure']);

export function parseFunction(text: string): FunctionSpec {
  const value = text.trim();
  if (NAME.test(value)) return { text: value, name: value, complete: false };
  const bad = () => new EvmError('INVALID_INPUT', `${JSON.stringify(value.slice(0, 120))} is not a function name or signature`,
    "Pass a name such as 'symbol', or a signature such as 'function balanceOf(address) view returns (uint256)'");
  let item;
  try {
    item = parseAbiItem(value.startsWith('function ') ? value : `function ${value}`);
  } catch {
    throw bad();
  }
  if (item.type !== 'function') throw bad();
  return { text: value, name: item.name, item, complete: /\breturns\s*\(/.test(value) };
}

function sameInputs(a: AbiFunction, b: AbiFunction): boolean {
  return toFunctionSelector(formatAbiItem(a)) === toFunctionSelector(formatAbiItem(b));
}

function pick(abi: Abi, spec: FunctionSpec): AbiFunction[] {
  return abi.filter((item): item is AbiFunction => item.type === 'function' && item.name === spec.name && (!spec.item || sameInputs(item, spec.item)));
}

const loupeAbi = [
  parseAbiItem('function facetAddress(bytes4) view returns (address)'),
  parseAbiItem('function facetAddresses() view returns (address[])'),
] as const;

type AbiError = Extract<Abi[number], { type: 'error' }>;

interface Resolved {
  item: AbiFunction;
  /** The custom errors declared beside the function, so a revert decodes to its name. */
  errors: AbiError[];
  /** Where the ABI came from: an explorer, the caller's signature, or the standard ERC-20 ABI. */
  source: SourceProvider | 'signature' | 'erc20';
}

interface VerifiedAbi {
  address: Address;
  abi: Abi;
  source: SourceProvider;
}

const selectorOf = (item: AbiFunction) => toFunctionSelector(formatAbiItem(item));

/**
 * A loupe call on a contract that may not be a Diamond. A revert or empty answer means it is not
 * one; an RPC failure is not an answer and is thrown, so it never reads as "no such function".
 */
async function loupe<T>(call: () => Promise<T>, otherwise: T): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const classified = toEvmError(error);
    if (classified.code === 'RPC_UNAVAILABLE' || (classified.code === 'RPC_ERROR' && classified.retriable)) throw classified;
    return otherwise;
  }
}

/** The facet an EIP-2535 Diamond routes `selector` to, or undefined when `address` is not a Diamond or has none. */
async function facetFor(client: PublicClient, address: Address, selector: Hex, blockNumber: bigint): Promise<Address | undefined> {
  const facet = await loupe(() => client.readContract({ address, abi: loupeAbi, functionName: 'facetAddress', args: [selector], blockNumber }), zeroAddress);
  return facet === zeroAddress ? undefined : facet;
}

/** Lookups that could not answer while resolving one call, so a miss is reported as retriable. */
interface Gaps {
  unavailable: boolean;
}

/** The verified ABIs of several contracts, looked up together, skipping any not verified. */
async function verifiedAbis(chainId: number, addresses: Address[], gaps: Gaps): Promise<VerifiedAbi[]> {
  const found = await Promise.all(addresses.map(address => findVerifiedContract(chainId, address)));
  if (found.some(({ attempts }) => attempts.some(attempt => attempt.outcome === 'unavailable'))) gaps.unavailable = true;
  return found.flatMap(({ contract }) => (contract ? [{ address: contract.address, abi: contract.abi, source: contract.provider }] : []));
}

function search(list: VerifiedAbi[], spec: FunctionSpec): (VerifiedAbi & { item: AbiFunction }) | undefined {
  for (const entry of list) {
    const matches = pick(entry.abi, spec);
    if (matches.length > 1) {
      throw new EvmError('INVALID_INPUT', `${spec.name} is overloaded: ${matches.map(item => onchainText(formatAbiItem(item))).join(', ')}`,
        "Pass the name with its parameter types, such as 'balanceOf(address)'");
    }
    if (matches.length === 1) return { ...entry, item: matches[0] };
  }
  return undefined;
}

function unverifiedFacet(address: Address, facet: Address, spec: FunctionSpec): EvmError {
  return new EvmError('INVALID_INPUT', `The Diamond ${address} routes ${JSON.stringify(onchainText(spec.text))} to facet ${facet}, whose ABI is not verified`,
    'Pass the full signature with its return types');
}

/**
 * The function on an EIP-2535 Diamond. With types, the Diamond names the facet for the selector.
 * With a bare name, the facets' ABIs are searched and the Diamond must route the match's
 * selector; the ABI used is always that of the facet the Diamond routes to, never another
 * facet's, whose return types may be out of date.
 */
async function viaDiamond(client: PublicClient, chainId: number, address: Address, spec: FunctionSpec, blockNumber: bigint, gaps: Gaps) {
  if (spec.item) {
    const facet = await facetFor(client, address, selectorOf(spec.item), blockNumber);
    if (!facet) return undefined;
    const found = search(await verifiedAbis(chainId, [facet], gaps), spec);
    if (!found && !gaps.unavailable) throw unverifiedFacet(address, facet, spec);
    return found;
  }
  const all = await loupe(() => client.readContract({ address, abi: loupeAbi, functionName: 'facetAddresses', blockNumber }), [] as readonly Address[]);
  if (all.length > MAX_FACETS) gaps.unavailable = true;
  const found = search(await verifiedAbis(chainId, all.slice(0, MAX_FACETS), gaps), spec);
  if (!found) return undefined;
  const owner = await facetFor(client, address, selectorOf(found.item), blockNumber);
  if (!owner) return undefined;
  if (owner === found.address) return found;
  const routed = search(await verifiedAbis(chainId, [owner], gaps), { ...spec, item: found.item });
  if (!routed && !gaps.unavailable) throw unverifiedFacet(address, owner, spec);
  return routed;
}

const errorsOf = (abi: Abi) => abi.filter((item): item is AbiError => item.type === 'error');

/**
 * Finds the ABI entry for a call: the caller's full signature, or the verified ABI of the
 * contract or of the implementations its explorer names. A contract with no verified ABI of its
 * own logic (unverified, or a proxy whose implementation is not verified) then answers the ERC-20
 * view functions from the standard ABI. Anything else is looked for on the Diamond facet that
 * serves it. When nothing matches and an explorer did not answer, or a Diamond had more facets
 * than are searched, the error is retriable rather than "no such function".
 */
async function resolveFunction(client: PublicClient, chainId: number, address: Address, spec: FunctionSpec, blockNumber: bigint): Promise<Resolved> {
  if (spec.complete && spec.item) return { item: spec.item, errors: [], source: 'signature' };
  const { contract, attempts } = await findVerifiedContract(chainId, address);
  const gaps: Gaps = { unavailable: attempts.some(attempt => attempt.outcome === 'unavailable') };
  const candidates: VerifiedAbi[] = [];
  if (contract) {
    candidates.push({ address, abi: contract.abi, source: contract.provider });
    candidates.push(...await verifiedAbis(chainId, contract.implementations.slice(0, 3), gaps));
  }
  const direct = search(candidates, spec);
  if (direct) return { item: direct.item, errors: errorsOf(direct.abi), source: direct.source };
  const logicUnverified = !contract || (contract.proxyKind !== undefined && candidates.length === 1);
  const standard = pick(erc20Abi, spec);
  if (logicUnverified && standard.length === 1) return { item: standard[0], errors: [], source: 'erc20' };
  const facet = await viaDiamond(client, chainId, address, spec, blockNumber, gaps);
  if (facet) return { item: facet.item, errors: errorsOf(facet.abi), source: facet.source };

  if (!contract) requireAnswer(attempts);
  if (gaps.unavailable) {
    throw new EvmError('EXPLORER_UNAVAILABLE', `${JSON.stringify(onchainText(spec.text))} was not found on ${address}, but not every explorer or facet could be checked`,
      'Try again shortly, or pass the full signature with its return types', true);
  }
  if (!contract) {
    throw new EvmError('INVALID_INPUT', `${address} has no verified ABI (${describeAttempts(attempts)})`,
      "Pass the full signature with its return types, such as 'function balanceOf(address) view returns (uint256)'");
  }
  throw new EvmError('INVALID_INPUT', `The verified ABI of ${address} has no function ${JSON.stringify(onchainText(spec.text))}`,
    'Call source to list its functions, or pass the full signature with its return types');
}

function invalidArg(param: AbiParameter, value: unknown): EvmError {
  const shown = JSON.stringify(value) ?? String(value);
  return new EvmError('INVALID_INPUT', `${shown.slice(0, 80)} is not a valid ${param.type}${param.name ? ` for ${param.name}` : ''}`,
    'Pass integers as decimal strings, addresses and bytes as 0x hex, and tuples as arrays or objects');
}

/** Converts a JSON argument to what viem encodes for `param`. */
export function coerce(param: AbiParameter, value: unknown): unknown {
  const array = /^(.*)\[(\d*)\]$/.exec(param.type);
  if (array) {
    if (!Array.isArray(value) || (array[2] !== '' && value.length !== Number(array[2]))) throw invalidArg(param, value);
    return value.map(entry => coerce({ ...param, type: array[1] }, entry));
  }
  if (param.type === 'tuple') {
    const components = (param as { components?: readonly AbiParameter[] }).components ?? [];
    if (Array.isArray(value) && value.length === components.length) return components.map((component, index) => coerce(component, value[index]));
    if (value && typeof value === 'object' && !Array.isArray(value) && components.every(component => component.name && component.name in value)) {
      return components.map(component => coerce(component, (value as Record<string, unknown>)[component.name!]));
    }
    throw invalidArg(param, value);
  }
  if (/^u?int\d*$/.test(param.type)) {
    if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === 'string' && /^(-?\d+|0x[0-9a-fA-F]+)$/.test(value.trim())) return BigInt(value.trim());
    throw invalidArg(param, value);
  }
  if (param.type === 'address') {
    if (typeof value === 'string' && isAddress(value.trim(), { strict: false })) return getAddress(value.trim());
    throw invalidArg(param, value);
  }
  if (param.type === 'bool') {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === 'false') return value === 'true';
    throw invalidArg(param, value);
  }
  if (/^bytes\d*$/.test(param.type)) {
    if (typeof value === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(value)) return value;
    throw invalidArg(param, value);
  }
  if (param.type === 'string') {
    if (typeof value === 'string') return value;
    throw invalidArg(param, value);
  }
  return value;
}

/** Longer returned arrays are cut to this many items, and longer `bytes` to this many bytes. */
export const MAX_OUTPUT_ITEMS = 100;
export const MAX_OUTPUT_BYTES = 2048;

/** Set when a decoded value was cut to the limits above. */
interface Cut {
  truncated: boolean;
}

/** A decoded value as JSON: integers as decimal strings, onchain strings sanitized, long arrays and bytes cut. */
export function jsonValue(param: AbiParameter, value: unknown, cut: Cut = { truncated: false }): unknown {
  const array = /^(.*)\[\d*\]$/.exec(param.type);
  if (array && Array.isArray(value)) {
    if (value.length > MAX_OUTPUT_ITEMS) cut.truncated = true;
    return value.slice(0, MAX_OUTPUT_ITEMS).map(entry => jsonValue({ ...param, type: array[1] }, entry, cut));
  }
  if (param.type === 'tuple') {
    const components = (param as { components?: readonly AbiParameter[] }).components ?? [];
    return fields(components, Array.isArray(value) ? value : components.map(component => (value as Record<string, unknown>)?.[component.name ?? '']), cut);
  }
  // viem decodes integers up to 48 bits as numbers; every integer goes out as a string.
  if (typeof value === 'bigint' || (typeof value === 'number' && /^u?int\d*$/.test(param.type))) return value.toString();
  if (param.type === 'string') return onchainText(value);
  if (param.type === 'bytes' && typeof value === 'string' && value.length > 2 + 2 * MAX_OUTPUT_BYTES) {
    cut.truncated = true;
    return value.slice(0, 2 + 2 * MAX_OUTPUT_BYTES);
  }
  return value;
}

/**
 * Several values as an object when every one is named, or else an array. A name every object
 * already has (`__proto__`, `constructor`) also gives the array, so no consumer reads it as one.
 */
function fields(params: readonly AbiParameter[], values: readonly unknown[], cut: Cut): unknown {
  const converted = params.map((param, index) => jsonValue(param, values[index], cut));
  if (params.length > 0 && params.every(param => param.name && !(onchainText(param.name) in Object.prototype))) {
    return Object.fromEntries(params.map((param, index) => [onchainText(param.name), converted[index]]));
  }
  return converted;
}

/** A function's return: one output as its bare value, several as `fields`. */
function decoded(item: AbiFunction, result: unknown, cut: Cut): unknown {
  return item.outputs.length === 1 ? jsonValue(item.outputs[0], result, cut) : fields(item.outputs, result as readonly unknown[], cut);
}

interface CallPlan {
  address: string;
  function: string;
  args: unknown[];
}

type CallOutcome = { address: string; function: string; args: unknown[] }
  & ({
    ok: true;
    value: unknown;
    /** The contract's own ABI is not verified, so the standard ERC-20 ABI was used. */
    standardAbi?: true;
    /** An array or `bytes` in the value was cut to MAX_OUTPUT_ITEMS or MAX_OUTPUT_BYTES. */
    truncated?: true;
  } | { ok: false; error: ToolErrorData });

/** A value as the summary shows it: strings quoted, integers bare, anything else as JSON. */
function shown(outputs: readonly AbiParameter[], value: unknown): string {
  const single = outputs.length === 1 && !/\[|tuple/.test(outputs[0].type);
  const text = single && outputs[0].type !== 'string' ? String(value) : single ? `"${value}"` : JSON.stringify(value);
  return text.length > 300 ? `${text.slice(0, 300)} [truncated]` : text;
}

function supportsMulticall(chain: Chain, blockNumber: bigint): boolean {
  const multicall3 = chain.contracts?.multicall3 as { blockCreated?: number } | undefined;
  return Boolean(multicall3) && (multicall3?.blockCreated === undefined || blockNumber >= BigInt(multicall3.blockCreated));
}

interface Executed {
  outcomes: Array<{ outcome: CallOutcome; text: string }>;
  /** The explorers whose ABIs were used. */
  sources: string[];
}

async function execute(client: PublicClient, chain: Chain, plans: CallPlan[], blockNumber: bigint, batch: boolean): Promise<Executed> {
  const sources = new Set<string>();
  const prepared = await Promise.all(plans.map(async plan => {
    try {
      const address = contractAddress(plan.address);
      const { item, errors, source } = await resolveFunction(client, chain.id, address, parseFunction(plan.function), blockNumber);
      if (source !== 'signature' && source !== 'erc20') sources.add(source);
      // A caller's full signature is called as given: eth_call changes nothing, and the caller,
      // not an ABI, said what the function is.
      if (source !== 'signature' && !READS.has(item.stateMutability)) {
        throw new EvmError('INVALID_INPUT', `${onchainText(formatAbiItem(item))} is ${item.stateMutability}, not a view function`,
          'read calls view and pure functions only; a state-changing call needs prepare');
      }
      if (plan.args.length !== item.inputs.length) {
        throw new EvmError('INVALID_INPUT', `${onchainText(formatAbiItem(item))} takes ${item.inputs.length} arguments, not ${plan.args.length}`, 'Pass one argument per parameter');
      }
      return { address, item, standard: source === 'erc20', abi: [{ ...item, outputs: unnamed(item.outputs) }, ...positionalErrors(errors)] as Abi, args: item.inputs.map((param, index) => coerce(param, plan.args[index])) };
    } catch (error) {
      return { error };
    }
  }));
  const label = (index: number) => {
    const entry = prepared[index];
    return 'item' in entry && entry.item ? onchainText(formatAbiItem(entry.item)) : onchainText(plans[index].function.trim());
  };
  const ready = prepared.flatMap((entry, index) => ('item' in entry && entry.item ? [{ index, address: entry.address, item: entry.item, abi: entry.abi, args: entry.args }] : []));
  const results = new Map<number, { result?: unknown; error?: unknown }>();
  let batched = false;
  if (batch && ready.length > 1 && supportsMulticall(chain, blockNumber)) {
    try {
      const answers = await client.multicall({
        contracts: ready.map(({ address, item, abi, args }) => ({ address, abi, functionName: item.name, args })),
        allowFailure: true,
        blockNumber,
        // One aggregate call for the whole batch (at most 50 reads), so a failure is all or nothing.
        batchSize: 0,
      });
      // viem reports a batch that failed as a whole (too much gas for one eth_call, say) as every
      // call failing, so when none succeeded each call goes alone for its own answer.
      batched = answers.some(answer => answer.status === 'success');
      if (batched) answers.forEach((answer, position) => results.set(ready[position].index, answer.status === 'success' ? { result: answer.result } : { error: answer.error }));
    } catch {
      // Each call goes alone below.
    }
  }
  if (!batched) {
    await Promise.all(ready.map(async ({ index, address, item, abi, args }) => {
      try {
        results.set(index, { result: await client.readContract({ address, abi, functionName: item.name, args, blockNumber }) });
      } catch (error) {
        results.set(index, { error });
      }
    }));
  }
  const outcomes = plans.map((plan, index) => {
    const entry = prepared[index];
    const address = 'address' in entry && entry.address ? entry.address : onchainText(plan.address.trim());
    const base = { address, function: label(index), args: plan.args };
    const failed = (error: unknown) => {
      const outcome: CallOutcome = { ...base, ok: false, error: toolErrorData(error) };
      return { outcome, text: `${base.function} on ${base.address} failed: ${outcome.error.message}` };
    };
    if ('error' in entry) return failed(entry.error);
    const answer = results.get(index)!;
    if (answer.error !== undefined) return failed(answer.error);
    const cut: Cut = { truncated: false };
    const value = decoded(entry.item!, answer.result, cut);
    const outcome: CallOutcome = { ...base, ok: true, value, ...(entry.standard ? { standardAbi: true as const } : {}), ...(cut.truncated ? { truncated: true as const } : {}) };
    const notes = [entry.standard ? 'standard ERC-20 ABI; the contract is not verified' : '', cut.truncated ? 'cut' : ''].filter(Boolean);
    return { outcome, text: `${base.function} on ${base.address} returned ${shown(entry.item!.outputs, value)}${notes.length ? ` (${notes.join(', ')})` : ''}` };
  });
  return { outcomes, sources: [...sources] };
}

export const readTool = defineTool({
  name: 'read',
  title: 'Read a contract',
  description: 'Calls view functions on a contract by name or signature, at one block. The ABI comes from the verified source, '
    + "including a proxy's implementation and a Diamond's facets (as verified today, even for an older block), or from a full signature you pass, "
    + `which is called as given with eth_call. Batch up to 50 reads with calls. Arrays over ${MAX_OUTPUT_ITEMS} items and bytes over ${MAX_OUTPUT_BYTES} are cut.`,
  input,
  hints: READ_ONLY,
  async run({ chain, address, function: fn, args = [], calls, block = 'latest' }) {
    if (Boolean(fn) === Boolean(calls)) {
      throw new EvmError('INVALID_INPUT', fn ? 'Pass function or calls, not both' : 'Nothing to read', 'Pass function (with args) for one read, or calls for several');
    }
    if (calls && args.length) throw new EvmError('INVALID_INPUT', 'args applies to function, not calls', 'Put each call\'s arguments in its own args');
    const resolved = getChain(chain);
    const plans: CallPlan[] = (calls ?? [{ address: undefined, function: fn!, args }]).map(call => {
      const target = call.address ?? address;
      if (target === undefined) throw new EvmError('INVALID_INPUT', `No address for ${JSON.stringify(onchainText(call.function.slice(0, 80)))}`, 'Pass address, or an address in each call');
      return { address: target, function: call.function, args: call.args ?? [] };
    });
    const client = getPublicClient(String(resolved.id));
    const header = await client.getBlock(blockQuery(block));
    const blockNumber = header.number!;
    const { outcomes, sources } = await execute(client, resolved, plans, blockNumber, Boolean(calls));
    const meta = {
      chainId: resolved.id,
      blockNumber: blockNumber.toString(),
      blockHash: String(header.hash),
      endpoints: getEndpointLabels(resolved.id),
      ...(sources.length ? { sources } : {}),
    };
    const truncated = outcomes.some(({ outcome }) => outcome.ok && outcome.truncated) || undefined;
    const at = `at block ${blockNumber.toLocaleString('en-US')} on ${resolved.name}`;

    if (!calls) {
      const [{ outcome, text }] = outcomes;
      if (!outcome.ok) {
        const { code, message, next, retriable } = outcome.error;
        throw new EvmError(code, `${outcome.function} on ${outcome.address} ${at} failed: ${message}`, next, retriable);
      }
      const result: ToolResult = { summary: `${text} ${at}.`, data: outcome, meta, truncated };
      return result;
    }
    const failed = outcomes.filter(({ outcome }) => !outcome.ok).length;
    const result: ToolResult = {
      summary: [`${outcomes.length} reads ${at}${failed ? `, ${failed} failed` : ''}:`, ...outcomes.map(({ text }) => text)].join('\n'),
      data: { results: outcomes.map(({ outcome }) => outcome) },
      meta,
      truncated,
    };
    return result;
  },
});
