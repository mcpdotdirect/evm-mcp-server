import { expect, test } from 'bun:test';
import { snapshot } from '../scripts/aave-usdc.js';

const asset = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const receipt = '0x4e65fe4dba92790696d040ac24aa414708f5c0ab';
const owner = '0x0000000000000000000000000000000000000001';
function reserve(change = {}) {
  return Response.json({
    resource: 'aave.reserve', state: 'available', freshness: 'observed',
    data: {
      chainId: 8453, asset, receipt, decimals: 6, block: '0x10', blockTimestampMs: Date.now(),
      liquidity: '9007199254740992', apy: 0, paused: true, frozen: false, active: true, ...change,
    },
  });
}

test('reads wallet balances at the reserve block and compares exact atomic units', async () => {
  const result = await snapshot('base', owner, async (url, init) => {
    expect(url).toBe('https://www.bitpont.com/api/v1/read/aave.reserve?network=base');
    expect(init.redirect).toBe('error');
    expect(init.body).toBeUndefined();
    return reserve();
  }, async (tool, args) => {
    expect(tool).toBe('balances');
    expect(args).toEqual({ chain: 'base', owner, block: '16', tokens: [asset, receipt] });
    return {
      summary: '', meta: { chainId: 8453, blockNumber: '16' },
      data: { tokens: [
        { address: asset, balance: { raw: '1', decimals: 6 } },
        { address: receipt, balance: { raw: '9007199254740993', decimals: 6 } },
      ] },
    };
  });
  expect(result.walletUsdc).toBe('0.000001');
  expect(result.suppliedUsdc).toBe('9007199254.740993');
  expect(result.receiptExceedsPoolCash).toBe(true);
  expect(result.paused).toBe(true);
});

test('rejects stale or substituted data before contacting RPC', async () => {
  let calls = 0;
  for (const change of [{ blockTimestampMs: 1 }, { asset: receipt }, { chainId: 1 }, { decimals: 18 }]) {
    await expect(snapshot('base', owner, async () => reserve(change), async () => {
      calls++;
      throw new Error('unexpected RPC call');
    })).rejects.toThrow();
  }
  expect(calls).toBe(0);
});

test('rejects balances from another block', async () => {
  await expect(snapshot('base', owner, async () => reserve(), async () => ({
    summary: '', data: {}, meta: { chainId: 8453, blockNumber: '17' },
  }))).rejects.toThrow('RPC block mismatch');
});
