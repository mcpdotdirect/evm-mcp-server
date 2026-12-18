import { z } from 'zod';
import { getAddress, isAddress, parseAbi, sliceHex, zeroAddress, type Address, type Hex } from 'viem';
import { ENS_CHAIN_ID, parseTarget, primaryName, resolveName } from '../ens.js';
import { findVerifiedContract, verificationState } from '../explorers.js';
import { onchainText, type ToolResult } from '../output.js';
import { defineTool, READ_ONLY } from '../tool.js';
import { maybe, pinBlock, type Pinned } from './pinned.js';

const input = z.object({
  chain: z.string().describe("Chain id or name, such as 'base' or '8453'."),
  target: z.string().describe("A 0x address or an ENS name such as 'vitalik.eth' (resolved on Ethereum mainnet)."),
  block: z.string().optional().describe("A block number, hash or 'latest' (default)."),
});

/** ERC-1967 storage slots: keccak256 of the slot name, minus one. */
const SLOTS = {
  implementation: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
  admin: '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
} as const;
/** ERC-1167 clones, and the ERC-7511 variant that uses PUSH0. */
const MINIMAL_PROXY = /^0x(?:363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3|365f5f375f5f365f73([0-9a-f]{40})5af43d5f5f3e6029573d5ffd5b3d5ff3)$/i;
const DELEGATION = /^0xef0100([0-9a-f]{40})$/i;
const MAX_FACETS_SHOWN = 20;

const probeAbi = parseAbi([
  'function implementation() view returns (address)',
  'function facetAddresses() view returns (address[])',
]);

interface Proxy {
  /** ERC-1967, ERC-1967 beacon, ERC-1167 minimal, Diamond, or the explorer's name for it. */
  kind: string;
  /** Read from the chain at the pinned block, or reported by the explorer (as of now). */
  from: 'chain' | 'explorer';
  implementation?: Address;
  beacon?: Address;
  admin?: Address;
  facets?: Address[];
  facetCount?: number;
}

/** The address held in the low 20 bytes of a storage word; undefined when empty, or when the upper bytes are set and it is not an address. */
function slotAddress(word: Hex | undefined): Address | undefined {
  if (!word || BigInt(word) === 0n || BigInt(word) >> 160n !== 0n) return undefined;
  const address = getAddress(sliceHex(word, 12));
  return address === zeroAddress ? undefined : address;
}

/** Proxy patterns readable from the chain itself: ERC-1167 bytecode, ERC-1967 slots, a beacon, and a Diamond's loupe. */
async function detectProxy({ client, blockNumber }: Pinned, address: Address, code: Hex): Promise<Proxy | undefined> {
  const minimal = MINIMAL_PROXY.exec(code);
  if (minimal) return { kind: 'ERC-1167 minimal', from: 'chain', implementation: getAddress(`0x${minimal[1] ?? minimal[2]}`) };
  const [implementation, beacon, admin] = await Promise.all(
    Object.values(SLOTS).map(slot => client.getStorageAt({ address, slot, blockNumber }).then(slotAddress)),
  );
  if (implementation) return { kind: 'ERC-1967', from: 'chain', implementation, ...(admin ? { admin } : {}) };
  if (beacon) {
    const fromBeacon = await maybe(() => client.readContract({ address: beacon, abi: probeAbi, functionName: 'implementation', blockNumber }));
    return { kind: 'ERC-1967 beacon', from: 'chain', beacon, ...(fromBeacon ? { implementation: fromBeacon } : {}) };
  }
  const facets = await maybe(() => client.readContract({ address, abi: probeAbi, functionName: 'facetAddresses', blockNumber }));
  if (facets?.length && facets.every(facet => isAddress(facet))) {
    return { kind: 'Diamond', from: 'chain', facets: facets.slice(0, MAX_FACETS_SHOWN), facetCount: facets.length };
  }
  return undefined;
}

export const inspectTool = defineTool({
  name: 'inspect',
  title: 'Inspect an address',
  description: 'Says what an address is on a chain: a wallet, a contract, or a wallet delegated to code (EIP-7702). '
    + "For a contract, whether its code is published (verified), its proxy kind and implementation (Diamond facets too). Also the address's ENS name, "
    + 'or the address an ENS name resolves to.',
  input,
  hints: READ_ONLY,
  async run({ chain, target, block }) {
    const parsed = parseTarget(target);
    const pinned = await pinBlock(chain, block);
    // ENS lives on mainnet: read at the pinned block when the caller is on mainnet, else at mainnet's latest.
    const onMainnet = pinned.chain.id === ENS_CHAIN_ID;
    const ensBlock = onMainnet ? pinned.blockNumber : undefined;
    const address = parsed.address ?? await resolveName(parsed.name, ensBlock);
    const code = (await pinned.client.getCode({ address, blockNumber: pinned.blockNumber })) ?? '0x';
    const delegation = DELEGATION.exec(code);
    const kind = code === '0x' ? 'wallet' : delegation ? 'delegated wallet' : 'contract';

    const [ens, proxy, lookup] = await Promise.all([
      parsed.name
        ? { name: onchainText(parsed.name), failed: false }
        : primaryName(address, ensBlock).then(name => ({ name, failed: false }), () => ({ name: undefined, failed: true })),
      kind === 'contract' ? detectProxy(pinned, address, code) : undefined,
      kind === 'contract' ? findVerifiedContract(pinned.chain.id, address) : undefined,
    ]);
    const contract = lookup?.contract;
    const shownProxy: Proxy | undefined = proxy ?? (contract?.proxyKind
      ? { kind: onchainText(contract.proxyKind), from: 'explorer', ...(contract.implementations[0] ? { implementation: contract.implementations[0] } : {}) }
      : undefined);
    const verified = lookup ? verificationState(lookup) : undefined;

    const delegate = delegation ? getAddress(`0x${delegation[1]}`) : undefined;
    const parts = [`${address} on ${pinned.chain.name} is ${kind === 'wallet' ? 'a wallet' : kind === 'contract' ? 'a contract' : `a wallet delegated to ${delegate}`}`];
    if (shownProxy) {
      const detail = shownProxy.implementation ? `, implementation ${shownProxy.implementation}`
        : shownProxy.facets ? `, ${shownProxy.facetCount} facets` : '';
      parts.push(shownProxy.from === 'explorer'
        ? `its explorer reports a "${shownProxy.kind}" proxy${detail}`
        : `a ${shownProxy.kind} proxy${detail}`);
    }
    if (contract) parts.push(`its code is published, verified on ${contract.provider} as "${onchainText(contract.name) || 'unnamed contract'}"`);
    else if (verified === false) parts.push('its code is not published');
    else if (verified === null) parts.push('whether its code is published could not be checked just now');
    const ensText = parsed.name ? `"${ens.name}" resolves to it on ENS`
      : ens.failed ? 'The ENS lookup failed' : ens.name ? `Its ENS name is "${ens.name}"` : 'It has no ENS name';
    const ensWhen = onMainnet ? '' : ' (ENS read on Ethereum mainnet at its latest block)';
    const facetsCut = Boolean(shownProxy?.facets && shownProxy.facetCount! > shownProxy.facets.length);
    const result: ToolResult = {
      summary: `${parts.join('; ')}. ${ensText}${ensWhen}. Read ${pinned.at}.`,
      data: {
        address,
        kind,
        ...(delegate ? { delegate } : {}),
        ens: ens.name ?? null,
        ...(ens.failed ? { ensLookupFailed: true } : {}),
        ...(shownProxy ? { proxy: shownProxy } : {}),
        ...(verified === undefined ? {} : { verified }),
        ...(contract ? { provider: contract.provider, name: onchainText(contract.name) || 'unnamed contract' } : {}),
      },
      meta: pinned.meta(lookup ? lookup.attempts.filter(attempt => attempt.outcome !== 'skipped').map(attempt => attempt.provider) : []),
      truncated: facetsCut || undefined,
    };
    return result;
  },
});
