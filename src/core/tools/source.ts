import { z } from 'zod';
import { formatAbiParams } from 'viem/utils';
import { type Abi, type AbiFunction, type Address } from 'viem';
import { checkedAddress } from '../address.js';
import { getChain } from '../chains.js';
import { EvmError } from '../errors.js';
import { findVerifiedContract, type LookupAttempt, type SourceFile, type VerifiedContract } from '../explorers.js';
import { onchainText, type ToolResult } from '../output.js';
import { defineTool, READ_ONLY } from '../tool.js';

/** How much of one file a call returns; longer files are paged with `offset`. */
export const MAX_SOURCE_CHARS = 24_000;
/** An ABI larger than this as JSON is left out; the view function list still comes back. */
export const MAX_ABI_CHARS = 200_000;

const input = z.object({
  chain: z.string().describe("Chain id or name, such as 'base' or '8453'."),
  address: z.string().describe('The contract address (0x...).'),
  file: z.string().optional().describe('Which source file to show, by its path. Omit for the file that defines the contract.'),
  offset: z.number().int().min(0).optional().describe('Character offset into the file, to page through a long one.'),
});

export const contractAddress = (value: string): Address => checkedAddress(value, 'a contract address');

/** Recursively passes every string in an explorer's ABI through onchainText. */
export function safeAbi(abi: Abi): Abi {
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return onchainText(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [onchainText(key), clean(inner)]));
    return value;
  };
  return clean(abi) as Abi;
}

/**
 * Human-readable signatures, with return types, of an ABI's view and pure functions, including
 * those of old compilers that only set `constant`. An entry too malformed to format is skipped.
 */
export function viewFunctions(abi: Abi): string[] {
  return abi
    .filter((item): item is AbiFunction => item.type === 'function'
      && (item.stateMutability === 'view' || item.stateMutability === 'pure' || (item as { constant?: boolean }).constant === true))
    .flatMap(item => {
      try {
        return [`function ${item.name}(${formatAbiParams(item.inputs, { includeName: true })}) ${item.stateMutability ?? 'view'}`
          + (item.outputs?.length ? ` returns (${formatAbiParams(item.outputs, { includeName: true })})` : '')];
      } catch {
        return [];
      }
    });
}

// Invisible format characters (bidi overrides, zero-width), lone surrogates and controls other
// than tab and newline. Source code keeps its layout, but these could make a file read
// differently from how it compiles, so each is shown as its code point.
const HIDDEN = /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;

const codePoint = (char: string) => `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`;

export function visibleSource(content: string): string {
  return content.replace(/\r\n?/g, '\n').replace(HIDDEN, codePoint);
}

// Characters that look like a space or like nothing in a signed string: spaces other than U+0020,
// every default-ignorable code point (variation selectors, fillers, invisible operators) and the
// Braille blank.
const BLANK = /[\p{Zs}\p{Default_Ignorable_Code_Point}\u2800\r]/gu;

/**
 * Text exactly as encoded, for a string a person signs: every hidden character, carriage return
 * and blank-looking character other than a plain space is shown as its code point.
 */
export function visibleText(content: string): string {
  return content.replace(HIDDEN, codePoint).replace(BLANK, char => (char === ' ' ? char : codePoint(char)));
}

/** A fence one backtick longer than any backtick run in the text, so the text cannot close it. */
function fence(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

function mainFile(contract: VerifiedContract): SourceFile | undefined {
  const pattern = new RegExp(`\\b(contract|library|interface)\\s+${contract.name.replace(/\W/g, '')}\\b`);
  return contract.files.find(file => contract.name && pattern.test(file.content)) ?? contract.files[0];
}

export function describeAttempts(attempts: LookupAttempt[]): string {
  return attempts.map(attempt => `${attempt.provider} ${attempt.outcome}${attempt.reason ? ` (${attempt.reason})` : ''}`).join(', ');
}

/** Throws EXPLORER_UNAVAILABLE when no explorer could answer at all. */
export function requireAnswer(attempts: LookupAttempt[]): void {
  if (attempts.every(attempt => attempt.outcome === 'unavailable' || attempt.outcome === 'skipped')) {
    throw new EvmError('EXPLORER_UNAVAILABLE', `No explorer answered: ${describeAttempts(attempts)}`, 'Try again shortly, or set ETHERSCAN_API_KEY to add Etherscan', true);
  }
}

export const sourceTool = defineTool({
  name: 'source',
  title: 'Verified source',
  description: 'Shows the verified source code and ABI of a contract, from Etherscan (when ETHERSCAN_API_KEY is set), Sourcify or Blockscout. '
    + 'Reports when a contract is a proxy and names its implementation. Long files are paged with offset.',
  input,
  hints: READ_ONLY,
  async run({ chain, address, file, offset = 0 }) {
    const resolved = getChain(chain);
    const target = contractAddress(address);
    const { contract, attempts } = await findVerifiedContract(resolved.id, target);
    const meta = { chainId: resolved.id, sources: attempts.filter(a => a.outcome !== 'skipped').map(a => a.provider) };
    if (!contract) {
      requireAnswer(attempts);
      const incomplete = attempts.some(attempt => attempt.outcome === 'unavailable');
      return {
        summary: `${target} on ${resolved.name} has no published (verified) source, so its code cannot be read: ${describeAttempts(attempts)}.`
          + (incomplete ? ' An explorer did not answer, so the contract may be verified there; try again shortly.' : ''),
        data: { verified: false, ...(incomplete ? { incomplete: true } : {}), address: target, tried: attempts },
        meta,
      };
    }
    const chosen = file === undefined ? mainFile(contract) : contract.files.find(candidate => candidate.path === file || onchainText(candidate.path) === file);
    if (file !== undefined && !chosen) {
      throw new EvmError('INVALID_INPUT', `The contract has no file ${JSON.stringify(onchainText(file))}`, 'Pass one of the paths listed in files, or omit file');
    }
    const name = onchainText(contract.name) || 'unnamed contract';
    const content = chosen ? visibleSource(chosen.content) : '';
    if (offset > 0 && offset >= content.length) {
      throw new EvmError('INVALID_INPUT', `Offset ${offset} is past the end of ${onchainText(chosen?.path ?? 'the file')}, which has ${content.length} characters`, 'Pass a smaller offset, or omit it');
    }
    const page = content.slice(offset, offset + MAX_SOURCE_CHARS);
    const truncated = offset + page.length < content.length;
    const path = chosen ? onchainText(chosen.path) : undefined;
    const functions = viewFunctions(contract.abi).map(signature => onchainText(signature));
    const abi = safeAbi(contract.abi);
    const abiFits = JSON.stringify(abi).length <= MAX_ABI_CHARS;
    const proxy = contract.proxyKind ? { kind: onchainText(contract.proxyKind), implementations: contract.implementations } : undefined;

    const lines = [
      `"${name}" at ${target} on ${resolved.name} is verified on ${contract.provider}${contract.match ? ` (${contract.match} match)` : ''}`
        + `${contract.compiler ? `, compiled with ${onchainText(contract.compiler)}` : ''}.`,
    ];
    if (proxy) {
      lines.push(proxy.implementations.length
        ? `It is a ${proxy.kind} for ${proxy.implementations.join(', ')}; call source on the implementation for the logic.`
        : `It is a ${proxy.kind} whose implementation the explorer did not name.`);
    }
    lines.push(`${contract.files.length} files and ${functions.length} view functions.${abiFits ? '' : ' The ABI is too large to return; its view functions are listed.'}`);
    if (chosen) {
      const range = `characters ${offset} to ${offset + page.length} of ${content.length}`;
      const more = truncated ? ` Call again with offset ${offset + page.length} for more.` : '';
      const marker = fence(page);
      lines.push(`${path} (${range}):${more}`, `${marker}solidity`, page, marker);
    }
    const result: ToolResult = {
      summary: lines.join('\n'),
      data: {
        verified: true,
        address: target,
        name,
        provider: contract.provider,
        ...(contract.match ? { match: contract.match } : {}),
        ...(contract.compiler ? { compiler: onchainText(contract.compiler) } : {}),
        ...(proxy ? { proxy } : {}),
        functions,
        ...(abiFits ? { abi } : {}),
        files: contract.files.map(entry => ({ path: onchainText(entry.path), length: visibleSource(entry.content).length })),
        ...(chosen ? { file: { path, offset, length: content.length, content: page } } : {}),
        tried: attempts,
      },
      meta: { ...meta, sources: [contract.provider] },
      truncated: truncated || undefined,
    };
    return result;
  },
});
