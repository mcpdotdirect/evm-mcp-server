/** Reconcile wallet USDC plus Aave V3 receipts against a ledger at the same block. */
import { callTool } from '../src/core/index.js';

const markets = {
  ethereum: { id: 1, asset: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', receipt: '0x98c23e9d8f34fefb1b7bd6a91b7ff122f4e16f5c' },
  base: { id: 8453, asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', receipt: '0x4e65fe4dba92790696d040ac24aa414708f5c0ab' },
};

function rawBalance(token: unknown, address: string): bigint {
  if (!token || typeof token !== 'object' || !('address' in token) ||
      typeof token.address !== 'string' || token.address.toLowerCase() !== address || !('balance' in token)) {
    throw new Error('Missing or unexpected token');
  }
  const { balance } = token;
  if (!balance || typeof balance !== 'object' || !('decimals' in balance) || balance.decimals !== 6 ||
      !('raw' in balance) || typeof balance.raw !== 'string' || !/^\d{1,78}$/.test(balance.raw)) {
    throw new Error('Expected a six-decimal balance');
  }
  return BigInt(balance.raw);
}

export async function reconcile(chain: string, owner: string, block: string, expectedRaw: string, read = callTool) {
  if (chain !== 'ethereum' && chain !== 'base') throw new Error('Choose ethereum or base');
  if (!/^0x[0-9a-f]{40}$/i.test(owner)) throw new Error('Pass a wallet address');
  if (!/^(0|[1-9]\d{0,19})$/.test(block)) throw new Error('Pass a decimal block number');
  if (!/^\d{1,78}$/.test(expectedRaw)) throw new Error('Pass expected USDC in integer base units');

  const { id, asset, receipt } = markets[chain];
  const { data, meta } = await read('balances', { chain, owner, block, tokens: [asset, receipt] });
  if (meta.chainId !== id || meta.blockNumber !== block) throw new Error('Chain or block mismatch');
  if (typeof data.owner !== 'string' || data.owner.toLowerCase() !== owner.toLowerCase()) throw new Error('Owner mismatch');
  if (!Array.isArray(data.tokens) || data.tokens.length !== 2) throw new Error('Expected two balances');
  const wallet = rawBalance(data.tokens[0], asset);
  const supplied = rawBalance(data.tokens[1], receipt);
  const total = wallet + supplied;
  return {
    chain, block, owner: data.owner, walletRaw: wallet.toString(), suppliedRaw: supplied.toString(),
    totalRaw: total.toString(), expectedRaw, differenceRaw: (total - BigInt(expectedRaw)).toString(),
  };
}

if (import.meta.main) {
  const [chain, owner, block, expectedRaw] = process.argv.slice(2);
  if (process.argv.length !== 6) throw new Error('Usage: bun scripts/aave-usdc.ts <ethereum|base> <address> <block> <expectedRaw>');
  console.log(await reconcile(chain, owner, block, expectedRaw));
}
