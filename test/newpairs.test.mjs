// Run: node test/newpairs.test.mjs
// Checks the pair watcher's parser against the shape GeckoTerminal's new_pools endpoint returns (one pool copied from the live API).
import assert from 'node:assert/strict';
import { parseNewPools } from '../feeds.js';

const sample = { data: [
  { id: 'solana_7zEX3warNxeKx892hPw8Pg1MshRMGKdwh82ZtwKLyMas', type: 'pool', attributes: { address: '7zEX3warNxeKx892hPw8Pg1MshRMGKdwh82ZtwKLyMas', name: 'Cloudfart / SOL',
    pool_created_at: '2026-12-09T00:13:27Z', fdv_usd: '5022.573708', market_cap_usd: null, price_change_percentage: { m5: '66.721', h1: '66.721' },
    transactions: { m5: { buys: 86, sells: 69, buyers: 66, sellers: 50 } }, volume_usd: { m5: '7035.8183840683' }, reserve_in_usd: '3033.1385' },
  relationships: { base_token: { data: { id: 'solana_9eey4TykKeAjJr6aS8naWeKDCRFkUWkwv784wMcDpump', type: 'token' } }, dex: { data: { id: 'pump-fun', type: 'dex' } } } },
  { id: 'solana_', type: 'pool', attributes: { address: '', name: 'broken' }, relationships: {} }
] };

const pools = parseNewPools(sample);
assert.equal(pools.length, 1, 'the row without a pair or token address is dropped');
const p = pools[0];
assert.equal(p.pair, '7zEX3warNxeKx892hPw8Pg1MshRMGKdwh82ZtwKLyMas');
assert.equal(p.base, '9eey4TykKeAjJr6aS8naWeKDCRFkUWkwv784wMcDpump');
assert.equal(p.dex, 'pump-fun'); assert.equal(p.liq, 3033.1385); assert.equal(p.buys, 86); assert.equal(p.sells, 69); assert.equal(p.ch5, 66.721);
assert.equal(p.created, Date.parse('2026-12-09T00:13:27Z'));
assert.deepEqual(parseNewPools(null), []);
console.log('ok   new pools parse, bad rows dropped');
console.log('\nall tests passed');
