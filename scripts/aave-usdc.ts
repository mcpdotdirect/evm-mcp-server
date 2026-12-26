/** Compare a wallet's native USDC and Aave V3 receipt balance at one reserve block. */
import { formatUnits } from 'viem';
import { z } from 'zod';
import { callTool } from '../src/core/index.js';

const markets = {
  ethereum: { id: 1, asset: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', receipt: '0x98c23e9d8f34fefb1b7bd6a91b7ff122f4e16f5c' },
  base: { id: 8453, asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', receipt: '0x4e65fe4dba92790696d040ac24aa414708f5c0ab' },
};
const network = z.enum(['ethereum', 'base']);
const units = z.string().regex(/^\d{1,78}$/);
const token = z.object({ address: z.string(), balance: z.object({ raw: units, decimals: z.literal(6) }) });

export async function snapshot(chain: keyof typeof markets, owner: string, request: (url: string, init: RequestInit) => Promise<Response> = fetch, read = callTool) {
  const market = markets[network.parse(chain)];
  // Only the network goes to Bitpont. Never take token addresses from an HTTP response.
  const response = await request('https://www.bitpont.com/api/v1/read/aave.reserve?network=' + chain, {
    redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Reserve unavailable');
  const { data } = z.object({
    resource: z.literal('aave.reserve'), state: z.literal('available'), freshness: z.literal('observed'),
    data: z.object({
      chainId: z.literal(market.id), asset: z.literal(market.asset), receipt: z.literal(market.receipt),
      decimals: z.literal(6), block: z.string().regex(/^0x[0-9a-f]{1,16}$/), blockTimestampMs: z.number().int(),
      liquidity: units, apy: z.number().nonnegative(), paused: z.boolean(), frozen: z.boolean(), active: z.boolean(),
    }),
  }).parse(await response.json());
  const age = Date.now() - data.blockTimestampMs;
  if (age > 300000 || age < -30000) throw new Error('Reserve timestamp outside the observation window');

  const block = BigInt(data.block).toString();
  const tokens = [market.asset, market.receipt];
  const result = await read('balances', { chain, owner, tokens, block });
  if (result.meta.chainId !== market.id || result.meta.blockNumber !== block) throw new Error('RPC block mismatch');
  const [cash, supplied] = z.tuple([token, token]).parse(result.data.tokens);
  if (cash.address.toLowerCase() !== market.asset || supplied.address.toLowerCase() !== market.receipt) {
    throw new Error('Unexpected tokens');
  }
  const usdc = (raw: string) => formatUnits(BigInt(raw), 6);
  return {
    chain, block, observedAt: new Date(data.blockTimestampMs).toISOString(),
    walletUsdc: usdc(cash.balance.raw), suppliedUsdc: usdc(supplied.balance.raw),
    reserveLiquidityUsdc: usdc(data.liquidity), supplyApyPct: data.apy,
    receiptExceedsPoolCash: BigInt(supplied.balance.raw) > BigInt(data.liquidity),
    active: data.active, paused: data.paused, frozen: data.frozen,
  };
}

if (import.meta.main) {
  const [chain, owner] = process.argv.slice(2);
  if (!owner) throw new Error('Usage: bun scripts/aave-usdc.ts <ethereum|base> <address or ENS>');
  console.log(await snapshot(network.parse(chain), owner));
}
