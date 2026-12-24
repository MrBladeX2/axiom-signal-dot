// Run: node test/background.sim.mjs
// Loads the real background.js against a fake `chrome` and fake DexScreener / GeckoTerminal / RugCheck responses,
// then checks the whole pipeline (detect coin from the address bar -> poll -> engine -> state for the panel -> holding mode -> journal).
// It proves the wiring and error handling work offline. It does NOT prove the live APIs return what the mocks do.
import assert from 'node:assert/strict';

const MINT = 'DAauoRhXGTdPEQZvimj81ahwMT54i4QsCXX6aR7fZDWr', PAIR = 'A13BWj1t5TfDhmactFFKkBA7cmRUf9ryHbTHzUMJiUdb', WALLET = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump';
const sent = [], notes = [], listeners = {}, store = { local: {}, session: {} }, calls = { dexPair: 0, trades: 0, candles: 0, rug: 0, info: 0, discover: 0, newpools: 0 };
let failures = 0, price = 1e-4, rugMode = 'ok', rpcMode = 'ok', walletMode = 'none', dexMode = 'ok', urlNow = `https://gmgn.ai/sol/token/${MINT}`;
process.on('unhandledRejection', e => { failures++; console.log('UNHANDLED REJECTION', e); });
const trace = [], tag = () => new Error().stack.split('\n').slice(1, 3).map(l => l.replace(/\(.*\)/, '').replace(/^.*?at\s*/, '').trim()).join(' < ');   // which code path wrote or removed a hold key
const HOLD_KEY = /^(hold_|peak_|wallet_|sellnot_)/;
const area = a => ({
  get: async k => (k == null ? { ...store[a] } : Object.fromEntries((Array.isArray(k) ? k : [k]).filter(x => x in store[a]).map(x => [x, structuredClone(store[a][x])]))),
  set: async o => {
    const changes = {};
    for (const k in o) { changes[k] = { oldValue: store[a][k], newValue: structuredClone(o[k]) }; store[a][k] = structuredClone(o[k]); }
    if (a === 'local') for (const k in o) if (HOLD_KEY.test(k)) trace.push(['set', k, tag()]);
    if (a === 'local' && listeners.changed) listeners.changed(changes, 'local');   // Chrome fires onChanged for every write
  },
  remove: async ks => {
    const changes = {};
    for (const k of [].concat(ks)) { if (k in store[a]) changes[k] = { oldValue: store[a][k] }; delete store[a][k]; }
    if (a === 'local') for (const k of [].concat(ks)) if (HOLD_KEY.test(String(k))) trace.push(['rm', k, tag()]);
    if (a === 'local' && listeners.changed && Object.keys(changes).length) listeners.changed(changes, 'local');
  }
});
// store.local and store.session hold the data; LS and SS are the chrome.storage APIs over them.
const LS = area('local'), SS = area('session');
const ev = name => ({ addListener: f => (listeners[name] = f) });
globalThis.chrome = {
  runtime: { sendMessage: async m => { sent.push(m); }, onConnect: ev('connect'), onMessage: ev('message'), getURL: p => 'chrome-extension://x/' + p },
  storage: { local: LS, session: SS, onChanged: ev('changed') },
  tabs: { get: async id => ({ id, url: urlNow, active: true }), query: async () => [{ id: 7 }], sendMessage: async () => ({ mint: null }), onActivated: ev('activated'), onUpdated: ev('updated') },
  action: { onClicked: ev('clicked'), setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  sidePanel: { open: async () => {} },
  alarms: { create: () => {}, clear: async () => {}, onAlarm: ev('alarm') },
  notifications: { create: async (id, o) => { notes.push({ id, ...o }); } }
};

const pair = () => ({ chainId: 'solana', dexId: 'pumpswap', pairAddress: PAIR, baseToken: { address: MINT, symbol: 'SIM' }, quoteToken: { symbol: 'SOL' },
  priceUsd: String(price), liquidity: { usd: 42000 }, marketCap: price * 1e9, fdv: price * 1e9, volume: { m5: 8000, h1: 40000 }, txns: { m5: { buys: 90, sells: 50 }, h1: { buys: 600, sells: 500 } },
  priceChange: { m5: 6, h1: 30 }, pairCreatedAt: Date.now() - 25 * 60000 });
const isoNoMs = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const json = (o, ok = true, status = 200) => ({ ok, status, headers: { get: () => null }, json: async () => o });
globalThis.fetch = async (url, opts = {}) => {
  url = String(url); const last = url.split('?')[0].split('/').pop();
  if (url.includes('model.json')) return json({}, false, 404);
  if (url.includes('api.mainnet-beta.solana.com')) {   // the Solana RPC: the wallet holds MINT only when walletMode is 'holding'; a batched reply keeps request order
    if (rpcMode === 'down') throw Object.assign(new Error('rpc unreachable'), { status: 503 });   // a mock outage must not arm the real back-off, or later wallet steps abort silently
    const body = JSON.parse(opts.body), batch = Array.isArray(body) ? body : [body];
    const out = batch.map(b => { const mine = b.params[1].programId === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' && walletMode === 'holding';
      return { jsonrpc: '2.0', id: b.id, result: { value: mine ? [{ account: { data: { parsed: { info: { mint: MINT, tokenAmount: { uiAmount: 100000 } } } } } }] : [] } }; });
    return json(Array.isArray(body) ? out : out[0]);
  }
  if (url.includes('api.dexscreener.com')) {   // behaves like the real API: a mint finds its pairs, a pair address only answers the pair endpoint
    if (url.includes('/token-pairs/v1/solana/')) { calls.discover++; return json(last === MINT ? [pair()] : []); }
    if (url.includes('/latest/dex/tokens/')) return json({ pairs: last === MINT ? [pair()] : null });
    if (url.includes('/latest/dex/pairs/solana/')) { if (last !== PAIR) return json({ pairs: null }); calls.dexPair++; price *= 1 + 0.0004 + (Math.random() - 0.5) * 0.0008; return json({ pairs: [pair()] }); }
    if (url.includes('/tokens/v1/solana/')) return json(dexMode === 'noprice' ? [] : [pair()]);   // noprice: DexScreener answers but has no pool for the token
    return json({ pairs: null });
  }
  if (url.includes('/trades')) {
    calls.trades++; const now = Date.now(), data = [];
    for (let i = 0; i < 300; i++) { const buy = Math.random() < 0.68, t = now - i * 700; data.push({ id: 'tr' + Math.floor(t / 700), attributes: { block_timestamp: isoNoMs(t), kind: buy ? 'buy' : 'sell', volume_in_usd: String(40 + Math.random() * 200), tx_from_address: 'W' + (i % 37),
      from_token_address: buy ? 'SOL' : MINT, to_token_address: buy ? MINT : 'SOL', price_from_in_usd: buy ? '150' : String(price), price_to_in_usd: buy ? String(price) : '150', tx_hash: 'h' + i } }); }
    return json({ data });
  }
  if (url.includes('/ohlcv/minute')) {
    calls.candles++; const m = Math.floor(Date.now() / 60000) * 60, list = [];
    for (let i = 0; i < 100; i++) { const c = price * (1 - i * 0.002); list.push([m - i * 60, c * 0.999, c * 1.004, c * 0.996, c, 900 + (i % 7) * 40]); }
    return json({ data: { attributes: { ohlcv_list: list } } });
  }
  if (url.includes(`/tokens/${MINT}/info`)) { calls.info++; return json({ data: { attributes: { holders: { count: 1234, distribution_percentage: { top_10: 31.5 } } } } }); }
  if (url.includes('api.rugcheck.xyz')) {
    calls.rug++; if (rugMode === 'down') return json({}, false, 503);
    return json({ score_normalised: 12, risks: [{ name: 'Mutable metadata', level: 'warn' }], lpLockedPct: 100 });
  }
  if (url.includes('/new_pools')) { calls.newpools++; return json({ data: [{ id: 'solana_' + PAIR, type: 'pool', attributes: { address: PAIR, name: 'SIM / SOL', pool_created_at: '2026-12-09T00:10:00Z', reserve_in_usd: '42000',
    fdv_usd: '9', transactions: { m5: { buys: 3, sells: 1 } }, volume_usd: { m5: '500' }, price_change_percentage: { m5: '1' } },
    relationships: { base_token: { data: { id: 'solana_' + MINT } }, dex: { data: { id: 'pumpswap' } } } }] }); }
  throw new Error('unexpected url ' + url);
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dump = () => { if (!trace.length) return ''; const keys = Object.keys(store.local).filter(k => HOLD_KEY.test(k));
  return '\n     trace: ' + trace.slice(-12).map(t => t.join(' ')).join(' | ') + '\n     keys: ' + keys.map(k => k + '=' + JSON.stringify(store.local[k]).slice(0, 60)).join(' '); };
const test = async (name, fn) => { try { await fn(); console.log('ok   ' + name); } catch (e) { failures++; console.log('FAIL ' + name + '\n     ' + (e.stack || e.message).split('\n').slice(0, 4).join('\n     ') + dump()); } };
const last = () => [...sent].reverse().find(m => m.type === 'SIGNAL_UPDATE')?.state;

// 1500 stored learner samples from 30 older coins, so the worker refits on its first tick (the 1 s loop must keep running meanwhile)
store.local.learn_samples = Array.from({ length: 1500 }, (_, i) => ({ m: 'S' + (i % 30), t: 1.8e9 + i * 60, f: Array.from({ length: 14 }, () => Math.random()),
  u: Math.random() < 0.3 ? 1 : 0, d: Math.random() < 0.3 ? 1 : 0, p: 0, r: 0 }));
await import('../background.js');
const port = { onMessage: { addListener() {} }, onDisconnect: { addListener(f) { globalThis.__disco = f; } } };   // the closing hook is kept so a test can close the panel
listeners.connect(port);   // the side panel opens
await sleep(3800);

await test('coin read from the GMGN address bar, data flows end to end', () => {
  const s = last(); assert.ok(s, 'no state was sent'); assert.equal(s.status, 'ok'); assert.equal(s.mint, MINT);
  assert.equal(s.data.symbol, 'SIM'); assert.ok(['BUY', 'SELL', 'WAIT', 'WATCH'].includes(s.signal)); assert.equal(typeof s.score, 'number');
  assert.ok(s.chart && s.chart.p.length >= 3); assert.ok(s.health.dex.okAt > 0 && s.health.gt.okAt > 0 && s.health.rug.okAt > 0);
});
await test('every source was used, slow ones on their own clocks (not once a second)', () => {
  assert.ok(calls.dexPair >= 2 && calls.dexPair <= 6, 'dexPair ' + calls.dexPair);
  assert.ok(calls.trades >= 1 && calls.trades <= 3, 'trades ' + calls.trades); assert.equal(calls.candles, 1); assert.equal(calls.rug, 1); assert.equal(calls.info, 1); assert.equal(calls.discover, 1);
});
await test('the learner refits in the background, the price loop keeps running, the view is saved', () => {
  const v = store.local.learn_view; assert.ok(v, 'no learner view saved');
  assert.ok(v.n >= 1500, 'samples ' + v.n); assert.ok(v.coins >= 30, 'coins ' + v.coins); assert.ok(v.fitAt > 0, 'no fit ran');
  assert.ok(calls.dexPair >= 2, 'price loop stalled: ' + calls.dexPair);
});
await test('the pair watcher stores the newest pools for the panel', () => {
  const np = store.local.new_pairs; assert.ok(np && np.list.length === 1, 'no new pairs stored');
  assert.equal(np.list[0].base, MINT); assert.equal(np.list[0].liq, 42000);
});
await test('Refresh on the pair watcher fetches the pools now, without waiting for the minute', async () => {
  const before = store.local.new_pairs.at; await sleep(5);
  const r = await new Promise(res => listeners.message({ type: 'NEW_PAIRS_NOW' }, {}, res));
  assert.deepEqual(r, { ok: true, n: 1 }, 'refresh reply ' + JSON.stringify(r));
  assert.ok(store.local.new_pairs.at > before, 'new_pairs was not rewritten');
  assert.equal(store.local.new_pairs.list[0].base, MINT);
});
await test('a second Refresh while one is still running rides the same fetch instead of erroring', async () => {
  const before = calls.newpools;
  const a = new Promise(res => listeners.message({ type: 'NEW_PAIRS_NOW' }, {}, res));
  const b = new Promise(res => listeners.message({ type: 'NEW_PAIRS_NOW' }, {}, res));
  const [r1, r2] = await Promise.all([a, b]);
  assert.deepEqual(r1, { ok: true, n: 1 }, JSON.stringify(r1));
  assert.deepEqual(r2, { ok: true, running: true }, JSON.stringify(r2));
  assert.equal(calls.newpools, before + 1, 'two taps must fetch once, saw ' + calls.newpools);
});
await test('order flow, risk and holders reach the panel', () => {
  const s = last(); assert.ok(s.flow && s.flow.on && s.flow.f60.n > 20, 'flow ' + JSON.stringify(s.flow && s.flow.f60?.n));
  assert.equal(s.risk.level, 'good'); assert.equal(s.holders.top10, 31.5); assert.ok(s.reasons.length > 0); assert.equal(s.dq, 'full');
});
await test('chart twins: the pooled candles are scanned and reach the panel', () => {
  const s = last(); assert.ok(s.twins && s.twins.n >= 40, 'twins ' + JSON.stringify(s.twins));
  assert.ok(['bullish', 'bearish', 'mixed', 'too few'].includes(s.twins.lean), 'lean ' + s.twins.lean);
});
await test('holding mode: exit levels and P/L appear, journal exists', async () => {
  await LS.set({ ['hold_' + MINT]: { entryMc: price * 1e9 / 1.5, text: '66k', since: Date.now() - 120000 } });
  listeners.message({ type: 'REFRESH_NOW' }, {}, () => {});
  await sleep(1600);
  const s = last(); assert.ok(s.hold, 'no hold info'); assert.ok(s.hold.pnl > 30, 'pnl ' + s.hold.pnl); assert.ok(['HOLD', 'WATCH', 'SELL', 'BUY MORE'].includes(s.signal));
  assert.ok(s.levels.mc.stop > 0); assert.ok(s.journal && s.journal.buy && s.journal.sell && s.journal.add);
  assert.ok(store.local['peak_' + MINT] > 0, 'peak not saved');
});
await test('a soft SELL is not shown on the first look (confirmation), end to end', async () => {
  await LS.set({ ['hold_' + MINT]: { entryMc: price * 1e9 / 0.6, text: '170k', since: Date.now() - 120000 } });   // down ~40%: past the stop
  listeners.message({ type: 'REFRESH_NOW' }, {}, () => {});
  await sleep(1300);
  const early = [...sent].reverse().find(m => m.type === 'SIGNAL_UPDATE' && m.state.hold)?.state;
  assert.ok(early && early.hold.pnl < -30, 'pnl ' + early?.hold?.pnl);
  assert.notEqual(early.signal, 'SELL', 'SELL should wait for the confirmation (6 s) unless it is a hard exit');
  assert.match(early.reasons.map(r => r.txt).join(' '), /Stop loss|Confirming/);
  await sleep(6500);
  assert.equal(last().signal, 'SELL'); assert.ok(store.local.journal.some(e => e.kind === 'SELL'), 'SELL should be journaled');
  await LS.remove(['hold_' + MINT]);
});
await test('RugCheck outage does not break the signal', async () => {
  rugMode = 'down'; listeners.message({ type: 'REFRESH_NOW' }, {}, () => {}); await sleep(1500);
  const s = last(); assert.equal(s.status, 'ok'); assert.ok(s.risk, 'previous risk result should be kept');
});
await test('settings change is picked up live', async () => {
  const before = calls.dexPair; store.local.cfg = { v: 4, interval: 5, need: 3, stop: 30, trail: 20, minLiq: 5000, risk: 'warn', posUsd: 100, flowEvery: 8, timeStop: 10, rugKey: '', sound: true, confirm: 3, buyMore: true };
  listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local'); await sleep(2500);
  assert.ok(calls.dexPair - before <= 2, 'polling should slow to 5 s, saw ' + (calls.dexPair - before) + ' calls in 2.5 s');
});
await test('a failing price feed marks data stale instead of crashing', async () => {
  const realFetch = globalThis.fetch; globalThis.fetch = async u => { if (String(u).includes('api.dexscreener.com')) throw new Error('network down'); return realFetch(u); };
  store.local.cfg.interval = 1; listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local'); await sleep(2500);
  assert.equal(last().status, 'stale'); globalThis.fetch = realFetch;
});
await test('Terminal (trade.padre.gg) page with a pair address resolves to the coin', async () => {
  urlNow = `https://trade.padre.gg/trade/solana/${PAIR}`; listeners.activated({ tabId: 7 }); await sleep(2500);
  const s = last(); assert.equal(s.mint, PAIR); assert.equal(s.status, 'ok'); assert.equal(s.data.symbol, 'SIM'); assert.equal(s.paused, false);
});
await test('Axiom page and the page script both work; SPA coin change is followed', async () => {
  urlNow = `https://axiom.trade/meme/${PAIR}`; listeners.message({ type: 'PAGE', url: urlNow, dom: null }, { tab: { active: true } }, () => {}); await sleep(300);
  assert.equal(last().mint, PAIR);
  listeners.message({ type: 'PAGE', url: `https://gmgn.ai/sol/token/${MINT}`, dom: null }, { tab: { active: true } }, () => {}); await sleep(2200);
  assert.equal(last().mint, MINT); assert.equal(last().status, 'ok');
});
await test('an unsupported site pauses; a wallet page is not treated as a coin', async () => {
  urlNow = 'https://example.com/'; listeners.activated({ tabId: 7 }); await sleep(300);
  assert.equal(last().paused, true);
  urlNow = `https://gmgn.ai/sol/address/${WALLET}`; listeners.activated({ tabId: 7 }); await sleep(300);
  assert.equal(last().status, 'nocoin'); assert.equal(last().paused, false);
});
await test('switching coins resets state (older page script message still works)', async () => {
  listeners.message({ type: 'PAGE', url: `https://gmgn.ai/sol/token/${MINT}`, dom: null }, { tab: { active: true } }, () => {}); await sleep(1500);
  assert.equal(last().status, 'ok');
  listeners.message({ type: 'COIN_DETECTED', mint: null }, { tab: { active: true } }, () => {}); await sleep(300);
  assert.equal(last().status, 'nocoin');
});

__disco();   // close the panel: the 1 s loop stops, so the 60 s wallet clock can no longer fire between a test's own syncs and race them
await sleep(200);
await test('a held coin is checked while another coin is on screen: a hard stop notifies SELL, the panel keeps its coin', async () => {
  await LS.set({ ['hold_' + MINT]: { entryMc: price * 1e9 / 0.5, text: '2x', since: Date.now() - 120000 } });   // down 50%: past 1.5x the stop
  urlNow = `https://axiom.trade/meme/${PAIR}`; listeners.message({ type: 'PAGE', url: urlNow, dom: null }, { tab: { active: true } }, () => {}); await sleep(300);
  notes.length = 0; await listeners.alarm({ name: 'hold' }); await sleep(500);
  assert.equal(last().mint, PAIR, 'the panel must keep the coin on screen');
  assert.ok(notes.some(n => n.title === 'SELL SIM'), 'no SELL notification: ' + JSON.stringify(notes));
  await LS.remove(['hold_' + MINT]);
});
await test('a held coin is checked while the page is unsupported: a soft stop waits for the confirmation, then notifies SELL', async () => {
  store.local.cfg = { ...store.local.cfg, v: 5, confirm: 3 }; listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local');
  await LS.set({ ['hold_' + PAIR]: { entryMc: price * 1e9 / 0.65, text: '-35%', since: Date.now() - 120000 } });   // down 35%: a soft stop, confirmed for 3 s
  urlNow = 'https://example.com/'; listeners.activated({ tabId: 7 }); await sleep(300);
  assert.equal(last().paused, true);
  notes.length = 0; await listeners.alarm({ name: 'hold' }); await sleep(400);
  assert.equal(notes.length, 0, 'a soft stop must not notify on its first check');
  await sleep(3300); await listeners.alarm({ name: 'hold' }); await sleep(400);
  assert.ok(notes.some(n => n.title === 'SELL SIM'), 'no SELL notification after the confirmation: ' + JSON.stringify(notes));
  await LS.remove(['hold_' + PAIR]);
});
const setWallet = async () => { listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local'); await sleep(800); };
await test('a wallet holding turns Holding on by itself, with no button press', async () => {
  walletMode = 'holding'; store.local.cfg = { ...store.local.cfg, wallet: WALLET }; await setWallet();
  const h = store.local['hold_' + MINT];
  assert.ok(h && h.auto === true, 'no automatic hold: ' + JSON.stringify(h));
  assert.deepEqual(store.local.wallet_held.list, [MINT]); assert.ok(store.local.wallet_held.at > 0);
});
await test('when the wallet no longer holds the coin, the automatic hold goes away', async () => {
  walletMode = 'none'; await setWallet();
  assert.equal(store.local['hold_' + MINT], undefined, 'automatic hold kept after the coin was sold');
  assert.deepEqual(store.local.wallet_held.list, []);
});
await test('a hold set by hand is never removed by the wallet check', async () => {
  await LS.set({ ['hold_' + MINT]: { entryMc: 5e4, text: '50k', since: Date.now() } });
  walletMode = 'none'; await setWallet();
  assert.ok(store.local['hold_' + MINT], 'manual hold removed'); assert.equal(store.local['hold_' + MINT].auto, undefined);
  await LS.remove(['hold_' + MINT]);
});
await test('a holding the user turned off by hand is not put back while the wallet keeps it', async () => {
  await LS.set({ wallet_dismissed: [MINT] }); walletMode = 'holding'; await setWallet();
  assert.equal(store.local['hold_' + MINT], undefined, 'dismissed holding came back');
  assert.deepEqual(store.local.wallet_dismissed, [MINT]);
  walletMode = 'none'; await setWallet();
  assert.deepEqual(store.local.wallet_dismissed, [], 'dismissal not cleared once the wallet let go');
});
await test('a failed wallet lookup keeps the last result instead of dropping holdings', async () => {
  walletMode = 'holding'; await setWallet();
  assert.ok(store.local['hold_' + MINT]?.auto, 'setup: holding not detected');
  rpcMode = 'down'; await setWallet();
  assert.ok(store.local['hold_' + MINT]?.auto, 'a failed lookup removed the holding');
  rpcMode = 'ok'; walletMode = 'none'; await setWallet();
});
await test('a missing price does not drop an automatic holding the wallet still holds', async () => {
  walletMode = 'holding'; await setWallet();
  assert.ok(store.local['hold_' + MINT]?.auto, 'setup: holding not detected');
  dexMode = 'noprice'; await setWallet();
  assert.ok(store.local['hold_' + MINT]?.auto, 'a missing price dropped the holding');
  assert.deepEqual(store.local.wallet_held.list, [], 'an unpriced balance must not be counted as a verified holding');
  dexMode = 'ok'; await setWallet();
  assert.ok(store.local['hold_' + MINT]?.auto, 'the hold did not survive the outage');
  walletMode = 'none'; await setWallet();
  assert.equal(store.local['hold_' + MINT], undefined, 'cleanup: the hold stayed after the wallet let go');
});
await test('a dismissed holding is not forgotten while its price is missing', async () => {
  await LS.set({ wallet_dismissed: [MINT] }); walletMode = 'holding'; await setWallet();
  assert.equal(store.local['hold_' + MINT], undefined, 'setup: the dismissed holding came back');
  dexMode = 'noprice'; await setWallet();
  assert.deepEqual(store.local.wallet_dismissed, [MINT], 'the dismissal was dropped during the price outage');
  dexMode = 'ok'; await setWallet();
  assert.equal(store.local['hold_' + MINT], undefined, 'the dismissed holding came back once the price returned');
  await LS.set({ wallet_dismissed: [] }); walletMode = 'none'; await setWallet();
});
await test('a worker restart does not replay the SELL notification for the same exit', async () => {
  urlNow = 'https://example.com/'; listeners.activated({ tabId: 7 }); await sleep(300);
  await listeners.alarm({ name: 'hold' }); await sleep(300);   // no holds: clears stale in-memory state from the tests above
  await LS.set({ ['hold_' + PAIR]: { entryMc: price * 1e9 / 0.65, text: '-35%', since: Date.now() - 120000 } });   // down 35%: a soft stop
  notes.length = 0;
  await listeners.alarm({ name: 'hold' }); await sleep(400);
  await sleep(3300); await listeners.alarm({ name: 'hold' }); await sleep(400);
  assert.equal(notes.filter(n => n.title === 'SELL SIM').length, 1, 'expected exactly one notification before the restart');
  store.session.state = { status: 'ok', mint: PAIR, paused: true };   // what the fresh worker restores: the page is unsupported, the hold is live
  await import('../background.js?restart=' + Date.now());   // Chrome restarts the worker at will; storage survives, memory does not
  await sleep(300);
  notes.length = 0;
  await listeners.alarm({ name: 'hold' }); await sleep(400);
  await sleep(3300); await listeners.alarm({ name: 'hold' }); await sleep(400);
  assert.equal(notes.filter(n => n.title === 'SELL SIM').length, 0, 'the restart replayed the SELL notification');
  await LS.remove(['hold_' + PAIR]);
});

await test('a PAGE_TICK from the open tab lands on the tape and the state', async () => {
  urlNow = `https://gmgn.ai/sol/token/${MINT}`;
  const port2 = { onMessage: { addListener() {} }, onDisconnect: { addListener() {} } };   // the restarted worker has no panel port yet
  listeners.connect(port2); await sleep(1800);
  const s0 = last(); assert.equal(s0.status, 'ok', 'setup: no ok state'); assert.ok(s0.data.price > 0, 'setup: no price');
  listeners.message({ type: 'PAGE_TICK', mint: MINT, price: s0.data.price * 0.99, t: Date.now() }, { tab: { id: 7 } }, () => {});
  await sleep(1300);
  const s = last();
  assert.ok(s.pageAge != null && s.pageAge < 5, 'pageAge ' + s.pageAge);
});
await test('a page tick for another coin is not stored', async () => {
  const a = last().pageAge; assert.ok(a != null && a > 1, 'setup: first tick missing, pageAge ' + a);
  listeners.message({ type: 'PAGE_TICK', mint: 'AnotherCoinThatIsNotFollowed000000000x', price: 1, t: Date.now() }, { tab: { id: 7 } }, () => {});
  await sleep(300);
  assert.ok(last().pageAge >= 1, 'the foreign tick reset pageAge, so it was stored');
});
await test('a page tick re-prices the panel without extra API calls', async () => {
  const s0 = last(); assert.ok(s0.data.price > 0, 'setup: no price');
  const before = calls.dexPair, pagePrice = s0.data.price * 1.1;   // inside the sanity window, so the engine accepts it
  listeners.message({ type: 'PAGE_TICK', mint: MINT, price: pagePrice, t: Date.now() }, { tab: { id: 7 } }, () => {});
  await sleep(700);
  listeners.message({ type: 'PAGE_TICK', mint: MINT, price: pagePrice, t: Date.now() }, { tab: { id: 7 } }, () => {});
  await sleep(800);
  const hit = sent.filter(m => m.type === 'SIGNAL_UPDATE').some(m => m.state.data && Math.abs(m.state.data.price / pagePrice - 1) < 0.02);
  assert.ok(hit, 'no state ever showed the page price: the lite pass did not run');
  assert.ok(calls.dexPair - before <= 3, 'lite passes must not fetch: ' + (calls.dexPair - before) + ' dex calls in the window');
});
await test('a DexScreener blip on an indexed coin stays stale instead of a false page-only rug alert', async () => {
  const realFetch = globalThis.fetch; let down = true;
  globalThis.fetch = async (u, o) => { if (down && String(u).includes('api.dexscreener.com')) throw Object.assign(new Error('dex 503'), { status: 503 }); return realFetch(u, o); };
  listeners.message({ type: 'REFRESH_NOW' }, {}, () => {});   // an immediate full pass hits the outage while the page tick is fresh
  await sleep(900);
  const s = last();
  assert.equal(s.status, 'stale', 'status ' + s.status + ', pageOnly ' + s.pageOnly);
  assert.ok(!s.pageOnly, 'an indexed coin fell into page-only mode');
  assert.ok(!(s.signal === 'SELL' && s.score === -99), 'false hard SELL (liquidity read as zero): ' + JSON.stringify(s.reasons && s.reasons[0]));
  assert.ok(s.data && s.data.liq > 0, 'the last market data must stay: ' + JSON.stringify(s.data && s.data.liq));
  down = false; globalThis.fetch = realFetch;
  await sleep(1400);
  assert.equal(last().status, 'ok', 'the next poll did not recover: ' + last().status);
});
await test('before the indexers catch up, the terminal price runs a pageOnly state that still cannot BUY or SELL', async () => {
  const OTHER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';   // a mint the fake DexScreener has no pool for
  urlNow = `https://gmgn.ai/sol/token/${OTHER}`; listeners.message({ type: 'PAGE', url: urlNow, dom: null }, { tab: { active: true } }, () => {}); await sleep(1500);
  assert.equal(last().status, 'nodata', 'setup: an unindexed coin should say so');
  listeners.message({ type: 'PAGE_TICK', mint: OTHER, price: 7e-4, t: Date.now() }, { tab: { id: 7 } }, () => {});
  await sleep(800);
  const s = last();
  assert.equal(s.status, 'ok'); assert.equal(s.pageOnly, true);
  assert.ok(Math.abs(s.data.price - 7e-4) < 1e-9, 'price ' + s.data.price);
  assert.ok(['WAIT', 'WATCH'].includes(s.signal), 'signal ' + s.signal);
  assert.equal(s.plan, null, 'no plan without a market cap');
  // a lite re-price while the pair is unindexed must not call the APIs: before, every page tick ran a full discover
  store.local.cfg = { ...store.local.cfg, interval: 60 }; listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local'); await sleep(500);
  const d0 = calls.discover, d1 = calls.dexPair;
  listeners.message({ type: 'PAGE_TICK', mint: OTHER, price: 7.05e-4, t: Date.now() }, { tab: { id: 7 } }, () => {});
  await sleep(600);
  assert.equal(calls.discover, d0, 'a page tick before the first index made ' + (calls.discover - d0) + ' discover calls');
  assert.equal(calls.dexPair, d1, 'a page tick before the first index made dexPair calls');
  assert.equal(last().pageOnly, true); assert.ok(Math.abs(last().data.price - 7.05e-4) < 1e-9, 'price ' + last().data.price);
  store.local.cfg = { ...store.local.cfg, interval: 1 }; listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local'); await sleep(300);
  urlNow = `https://gmgn.ai/sol/token/${MINT}`; listeners.message({ type: 'PAGE', url: urlNow, dom: null }, { tab: { active: true } }, () => {}); await sleep(1600);
  assert.equal(last().pageOnly, false, 'the flag must clear once the APIs index the coin');
  assert.equal(last().status, 'ok');
});
await test('the newest page tick is not dropped by the 250 ms throttle (a trailing lite pass lands it)', async () => {
  store.local.cfg = { ...store.local.cfg, interval: 60 }; listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local'); await sleep(700);
  const base = last().data.price; assert.ok(base > 0, 'setup: no price');
  listeners.message({ type: 'PAGE_TICK', mint: MINT, price: base * 0.8, t: Date.now() }, { tab: { id: 7 } }, () => {});
  await sleep(80);
  listeners.message({ type: 'PAGE_TICK', mint: MINT, price: base * 0.82, t: Date.now() }, { tab: { id: 7 } }, () => {});
  await sleep(700);
  const s = last();
  assert.ok(Math.abs(s.data.price / (base * 0.82) - 1) < 0.01, 'the newest tick was dropped: ' + s.data.price + ' vs ' + base * 0.82);
  store.local.cfg = { ...store.local.cfg, interval: 1 }; listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local'); await sleep(400);
});

// ---------- paper autopilot ----------
await test('paper autopilot: a paper holding that SELLs is booked and the hold freed', async () => {
  store.local.cfg = { ...store.local.cfg, v: 5, confirm: 0, autopilot: true }; listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local'); await sleep(300);
  await LS.set({ ['hold_' + MINT]: { entryMc: price * 1e9 / 0.6, text: 'paper 100', since: Date.now() - 120000, paper: true } });   // down ~40%: past the stop
  urlNow = 'https://example.com/'; listeners.activated({ tabId: 7 }); await sleep(300);   // off screen: the alarm path decides
  await listeners.alarm({ name: 'hold' }); await sleep(600);
  const t = (store.local.paper_trades || []).find(x => x.mint === MINT && x.close != null);
  assert.ok(t, 'no paper trade was booked: ' + JSON.stringify(store.local.paper_trades));
  assert.ok(t.pnl < -30, 'pnl ' + t.pnl); assert.ok(t.net <= t.pnl, 'net ' + t.net + ' vs pnl ' + t.pnl);
  assert.equal(store.local['hold_' + MINT], undefined, 'the paper hold must be freed on close');
  assert.equal(store.local['sellnot_' + MINT], undefined, 'no sellnot flag may outlive a closed paper trade');
});
await test('paper autopilot off: the same SELL books nothing and a manual holding stays', async () => {
  const before = (store.local.paper_trades || []).length;
  store.local.cfg = { ...store.local.cfg, autopilot: false }; listeners.changed({ cfg: { newValue: store.local.cfg } }, 'local'); await sleep(300);
  await LS.set({ ['hold_' + MINT]: { entryMc: price * 1e9 / 0.6, text: 'manual', since: Date.now() - 120000 } });   // no paper flag: the user's own holding
  await listeners.alarm({ name: 'hold' }); await sleep(600);
  assert.equal((store.local.paper_trades || []).length, before, 'a non-paper holding must not be booked');
  assert.ok(store.local['hold_' + MINT], 'a manual holding must not be freed by the autopilot');
  await LS.remove(['hold_' + MINT]);
});

console.log(failures ? `\n${failures} failure(s)` : '\nsimulation passed');
process.exit(failures ? 1 : 0);
