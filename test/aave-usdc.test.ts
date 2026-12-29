import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { reconcile } from '../scripts/aave-usdc.js';

const asset = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const receipt = '0x4e65fe4dba92790696d040ac24aa414708f5c0ab';
const owner = '0x0000000000000000000000000000000000000001';
const meta = { chainId: 8453, blockNumber: '16000000' };
const cash = { address: asset, balance: { raw: '1', decimals: 6 } };
const supplied = { address: receipt, balance: { raw: '9007199254740992', decimals: 6 } };
const data = { owner, tokens: [cash, supplied] };

test('reads both balances at the ledger block and reconciles above safe integer precision', async () => {
  const result = await reconcile('base', owner, '16000000', '9007199254740992', async (tool, args) => {
    assert.equal(tool, 'balances');
    assert.deepEqual(args, { chain: 'base', owner, block: '16000000', tokens: [asset, receipt] });
    return { summary: '', meta, data };
  });
  assert.equal(result.totalRaw, '9007199254740993');
  assert.equal(result.differenceRaw, '1');
});

test('reports an exact match and a negative difference', async () => {
  const read = async () => ({ summary: '', meta, data });
  assert.equal((await reconcile('base', owner, '16000000', '9007199254740993', read)).differenceRaw, '0');
  assert.equal((await reconcile('base', owner, '16000000', '9007199254740994', read)).differenceRaw, '-1');
});

test('rejects a moving block or fractional base units before reading', async () => {
  let calls = 0;
  const read = async () => { calls++; return { summary: '', meta, data }; };
  await assert.rejects(reconcile('base', owner, 'latest', '0', read), /block number/);
  await assert.rejects(reconcile('base', owner, '16000000', '1.5', read), /integer base units/);
  assert.equal(calls, 0);
});

test('rejects a different chain or block and missing, swapped or incorrectly scaled balances', async () => {
  for (const other of [{ ...meta, chainId: 1 }, { ...meta, blockNumber: '16000001' }]) {
    await assert.rejects(reconcile('base', owner, '16000000', '0', async () => ({ summary: '', meta: other, data })), /mismatch/);
  }
  await assert.rejects(reconcile('base', owner, '16000000', '0', async () => ({
    summary: '', meta, data: { ...data, owner: asset },
  })), /Owner mismatch/);
  for (const tokens of [[cash], [supplied, cash], [cash, { address: receipt, error: 'unavailable' }],
    [cash, { address: receipt, balance: { raw: '1', decimals: 18 } }]]) {
    await assert.rejects(reconcile('base', owner, '16000000', '0', async () => ({ summary: '', meta, data: { owner, tokens } })));
  }
});

test('accepts a verified zero balance on Ethereum', async () => {
  const tokens = ['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', '0x98c23e9d8f34fefb1b7bd6a91b7ff122f4e16f5c'];
  const result = await reconcile('ethereum', owner, '20000000', '0', async (_tool, args) => {
    assert.deepEqual(args, { chain: 'ethereum', owner, block: '20000000', tokens });
    return {
      summary: '', meta: { chainId: 1, blockNumber: '20000000' },
      data: { owner, tokens: tokens.map(address => ({ address, balance: { raw: '0', decimals: 6 } })) },
    };
  });
  assert.equal(result.differenceRaw, '0');
});
