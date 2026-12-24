// Run: node test/engine.test.mjs
// Synthetic markets only. These tests check that the engine is wired correctly and behaves sensibly
// (BUY on a clean trend, bearish SELL and early WATCH setups, quiet on noise, exits when it should).
// They say nothing about real-world profitability: use the in-panel journal for that.
import assert from 'node:assert/strict';
import { loadCfg, evaluate, holdEval, settleBuy, trackAfter, flow, bars, mergeTrades, riskPts, jAdd, jDue, jResolve, jStats, modelPredict, ema, rsi, atr, dense, priceAt, paperShouldOpen, paperRecordOpen, paperClose, paperStats, chartTwins, liveSeries } from '../engine.js';
import { parseTrades, parse, parseRug } from '../feeds.js';

let fails = 0;
const test = (name, fn) => { try { fn(); console.log('ok   ' + name); } catch (e) { fails++; console.log('FAIL ' + name + '\n     ' + e.message); } };
const rng = seed => { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); };
const gauss = r => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
const NOW = 1.8e12;

// A synthetic coin: `pre` phase then a `tail` phase (drift per second, share of buys), 3 trades a second.
function market({ pre = { drift: 0, pb: 0.5 }, tail = null, tailSecs = 300, noise = 0.0012, secs = 1800, seed = 1, liq = 40000, age = 30, tps = 3 } = {}) {
  const r = rng(seed); let p = 1e-4; const start = NOW - secs * 1000, path = [], trades = [];
  for (let s = 0; s < secs; s++) {
    const t = start + s * 1000, ph = tail && s >= secs - tailSecs ? tail : pre;
    p *= 1 + ph.drift + noise * gauss(r); path.push([t, p]);
    for (let k = 0; k < tps; k++) {
      const buy = r() < ph.pb;
      trades.push({ id: `${s}-${k}`, t: t + k * 300, s: buy ? 'b' : 's', usd: 30 + r() * 250, p: p * (1 + (buy ? 1 : -1) * 0.0008), w: 'w' + Math.floor(r() * 40) });
    }
  }
  const cm = new Map();
  for (const [t, pp] of path) { const m = Math.floor(t / 60000) * 60, c = cm.get(m) || [m, pp, pp, pp, pp, 0]; c[2] = Math.max(c[2], pp); c[3] = Math.min(c[3], pp); c[4] = pp; cm.set(m, c); }
  for (const x of trades) { const c = cm.get(Math.floor(x.t / 60000) * 60); if (c) c[5] += x.usd; }
  const recent = trades.filter(x => x.t > NOW - 10 * 60000), last5 = trades.filter(x => x.t > NOW - 5 * 60000);
  const tape = { trades: recent, ticks: path.filter(k => k[0] > NOW - 15 * 60000), candles: [...cm.values()].sort((a, b) => a[0] - b[0]),
    liqs: [[NOW - 600000, liq], [NOW - 60000, liq], [NOW - 5000, liq]], tradesAt: NOW - 1000, okAt: NOW - 500, rug: null, model: null };
  const p5 = path.find(k => k[0] >= NOW - 300000)[1];
  const d = { symbol: 'TEST', dex: 'pumpswap', price: p, liq, mc: p * 1e9, vol5: last5.reduce((a, x) => a + x.usd, 0), vol1h: last5.reduce((a, x) => a + x.usd, 0) * 6,
    buys: last5.filter(x => x.s === 'b').length, sells: last5.filter(x => x.s === 's').length, ch5: (p / p5 - 1) * 100, ch1h: null, created: NOW - age * 60000 };
  return { tape, d };
}
const cfg = loadCfg({}), cfg0 = { ...cfg, confirm: 0 };   // cfg0: no SELL confirmation, to test each exit rule on its own
const UP = { pre: { drift: 0.00025, pb: 0.55 }, tail: { drift: 0.0005, pb: 0.72 }, tailSecs: 600 };
const run = (o, c = cfg) => { const m = market(o); return { ...m, res: evaluate(m.tape, m.d, c, NOW) }; };

// ---------- building blocks ----------
test('ema / rsi / atr basics', () => {
  assert.ok(Math.abs(ema([1, 1, 1, 1], 3) - 1) < 1e-12);
  assert.equal(rsi(Array.from({ length: 30 }, (_, i) => i + 1), 14), 100);
  assert.equal(rsi([1, 2, 3], 14), null);
  const C = [[0, 1, 1, 1, 1, 0], [1, 1, 2, 1, 2, 0], [2, 2, 3, 2, 3, 0]];
  assert.equal(atr(C, 14), 1);
});
test('bars fill empty buckets and keep OHLC', () => {
  const ev = [[1000, 5, 10], [2500, 7, 20], [2900, 4, 5], [9000, 6, 1]];
  const b = bars(ev, 1, 9500, 9);   // buckets 1..9
  assert.deepEqual(b[0], [1, 5, 5, 5, 5, 10]);
  assert.deepEqual(b[1], [2, 7, 7, 4, 4, 25]);
  assert.deepEqual(b[2], [3, 4, 4, 4, 4, 0]);   // gap: repeats last close
  assert.equal(priceAt(ev, 2600), 7);
});
test('flow() windows, imbalance, wallets', () => {
  const tr = [{ t: NOW - 100000, s: 'b', usd: 999, w: 'a' }, { t: NOW - 5000, s: 'b', usd: 300, w: 'b' }, { t: NOW - 4000, s: 's', usd: 100, w: 'c' }, { t: NOW - 3000, s: 'b', usd: 100, w: 'b' }];
  const f = flow(tr, NOW, 60);
  assert.equal(f.buyUsd, 400); assert.equal(f.sellUsd, 100); assert.equal(f.buyers, 1); assert.equal(f.sellers, 1); assert.equal(f.maxBuy, 300);
  assert.ok(Math.abs(f.imb - 0.6) < 1e-12);
});
test('mergeTrades dedupes, orders and flags missed trades', () => {
  const mk = (i, t) => ({ id: 'x' + i, t, s: 'b', usd: 1, p: 1, w: 'w' });
  const a = Array.from({ length: 300 }, (_, i) => mk(i, NOW - 400000 + i * 100));
  let m = mergeTrades(a, a.slice(-50), NOW); assert.equal(m.added, 0); assert.equal(m.gap, false);
  const fresh = Array.from({ length: 300 }, (_, i) => mk(1000 + i, NOW - 100000 + i * 100));
  m = mergeTrades(a, fresh, NOW); assert.equal(m.gap, true); assert.equal(m.added, 300);
  assert.ok(m.buf.every((x, i, arr) => !i || arr[i - 1].t <= x.t));
});
test('parseTrades reads direction from token addresses', () => {
  const j = { data: [
    { id: 't1', attributes: { block_timestamp: '2026-12-01T10:00:00Z', kind: 'buy', volume_in_usd: '12.5', tx_from_address: 'W1', from_token_address: 'SOL', to_token_address: 'MINT', price_from_in_usd: '150', price_to_in_usd: '0.0002' } },
    { id: 't2', attributes: { block_timestamp: '2026-12-01T10:00:01Z', kind: 'sell', volume_in_usd: '40', tx_from_address: 'W2', from_token_address: 'MINT', to_token_address: 'SOL', price_from_in_usd: '0.00019', price_to_in_usd: '150' } },
    { id: 't3', attributes: { block_timestamp: '2026-12-01T10:00:02Z', kind: 'buy', volume_in_usd: '5', tx_from_address: 'W3', from_token_address: 'A', to_token_address: 'B', price_from_in_usd: '1', price_to_in_usd: '1' } }] };
  const t = parseTrades(j, 'MINT');
  assert.equal(t.length, 2); assert.equal(t[0].s, 'b'); assert.equal(t[0].p, 0.0002); assert.equal(t[1].s, 's'); assert.equal(t[1].p, 0.00019); assert.equal(t[1].usd, 40);
});
test('parse() DexScreener pair', () => {
  const d = parse({ baseToken: { symbol: 'AB', address: 'M' }, pairAddress: 'P', dexId: 'pumpswap', priceUsd: '0.001', liquidity: { usd: 9000 }, marketCap: 50000, fdv: 90000, volume: { m5: 100, h1: 900 }, txns: { m5: { buys: 7, sells: 3 } }, priceChange: { m5: 4, h1: 9 }, pairCreatedAt: 5 });
  assert.equal(d.symbol, 'AB'); assert.equal(d.mc, 50000); assert.equal(d.fdv, 90000); assert.equal(d.mcFromFDV, false);
  assert.equal(d.buys, 7); assert.equal(d.ch5, 4);
});
test('parse() falls back to FDV for the market cap only when there is no market cap, and says so', () => {
  const d = parse({ baseToken: { symbol: 'AB' }, priceUsd: '0.001', liquidity: { usd: 9000 }, marketCap: null, fdv: 60000 });
  assert.equal(d.mc, 60000); assert.equal(d.mcFromFDV, true);
  const noBoth = parse({ baseToken: { symbol: 'AB' }, priceUsd: '0.001' });
  assert.equal(noBoth.mc, 0); assert.equal(noBoth.mcFromFDV, false);
});
test('parseRug maps levels and flags, tolerates junk', () => {
  const r = parseRug({ score_normalised: 55, risks: [{ name: 'Mint Authority still enabled', level: 'danger' }, { name: 'Top 10 holders high ownership', level: 'danger' }] });
  assert.equal(r.level, 'danger'); assert.equal(r.mintAuth, true); assert.equal(r.freezeAuth, false); assert.equal(r.rugged, false);
  const R = riskPts(r, 'penalize'); assert.ok(R.pts <= -12 && R.pts >= -25); assert.ok(R.flags.includes('mint authority active'));
  assert.equal(riskPts(r, 'warn').pts, 0);
  assert.equal(parseRug(null), null); assert.equal(parseRug({ risks: 'x' }).level, 'good');
  assert.equal(riskPts(parseRug({ rugged: true, risks: [] }), 'penalize').rugged, true);
});
test('modelPredict: neutral model returns its base rate, bad shapes are ignored', () => {
  const rows = Array.from({ length: 30 }, (_, i) => [60 * (1000 + i), 1, 1.1, 0.9, 1 + (i % 3) * 0.01, 100 + i]);
  const M = { features: Array(14).fill('f'), mean: Array(14).fill(0), std: Array(14).fill(1), tp_pct: 15, sl_pct: 10, horizon_min: 10,
    up: { w: Array(14).fill(0), b: Math.log(0.2 / 0.8) }, down: { w: Array(14).fill(0), b: Math.log(0.3 / 0.7) }, stats: { baseUp: 0.2, baseDown: 0.3, useUp: true, useDown: false } };
  const p = modelPredict(M, rows); assert.ok(Math.abs(p.pUp - 0.2) < 1e-9); assert.ok(Math.abs(p.pDown - 0.3) < 1e-9); assert.equal(p.okUp, true); assert.equal(p.okDown, false);
  assert.equal(modelPredict({ ...M, features: ['a'] }, rows), null); assert.equal(modelPredict(M, rows.slice(0, 5)), null); assert.equal(modelPredict(null, rows), null);
});

// ---------- scenarios ----------
test('clean uptrend with real buying: BUY, flow and trend both positive, plan present', () => {
  const { res } = run(UP);
  assert.equal(res.signal, 'BUY', `score ${res.score}: ` + res.why.map(w => `${w.pts} ${w.txt}`).join(' | '));
  assert.ok(res.groups.flow > 0 && res.groups.trend > 0 && res.agree.pos >= 2);
  assert.ok(res.plan && res.plan.stopMc < res.plan.entryMc && res.plan.tp1Mc > res.plan.entryMc);
  assert.equal(res.dq, 'full');
});
test('uptrend BUYs on most seeds, noise rarely does (calibration check on synthetic data)', () => {
  const rate = o => { let b = 0; for (let s = 1; s <= 40; s++) if (run({ ...o, seed: s }).res.signal === 'BUY') b++; return b / 40; };
  const up = rate(UP), chop = rate({});
  assert.ok(up >= 0.7, `uptrend BUY rate ${up}`); assert.ok(chop <= 0.1, `chop BUY rate ${chop}`);
});
test('confirmed bearish flow and trend produce a SELL signal even when not holding', () => {
  const { res } = run({ pre: { drift: 0.0003, pb: 0.55 }, tail: { drift: -0.0012, pb: 0.2 }, tailSecs: 300 });
  assert.equal(res.signal, 'SELL', `score ${res.score}: ` + res.why.map(w => `${w.pts} ${w.txt}`).join(' | '));
  assert.ok(res.score <= -30, 'score ' + res.score); assert.ok(res.agree.sell >= 2);
});
test('bearish setup without immediate sell pressure is WATCH, not a premature SELL', () => {
  const m = market({ pre: { drift: 0.0003, pb: 0.55 }, tail: { drift: -0.0012, pb: 0.2 }, tailSecs: 300 });
  let n = 0;
  for (const t of m.tape.trades) if (t.t > NOW - 15000) { t.s = n++ % 2 ? 'b' : 's'; t.usd = 100; }
  const res = evaluate(m.tape, m.d, cfg, NOW);
  assert.equal(res.signal, 'WATCH', `score ${res.score}, 15s imbalance ${res.flow.f15.imb}`);
  assert.match(res.gate, /Bearish/);
});
test('dump while holding: SELL', () => {
  const m = run({ pre: { drift: 0.0003, pb: 0.55 }, tail: { drift: -0.0012, pb: 0.2 }, tailSecs: 300 });
  const h = holdEval(m.res, m.d, { entryMc: m.d.mc * 1.1, since: NOW - 8 * 60000 }, m.d.mc * 1.5, cfg0, NOW);
  assert.equal(h.signal, 'SELL'); assert.ok(h.reasons.length >= 2);
});
test('liquidity pulled: immediate SELL alert, including when not holding', () => {
  const m = market(UP); m.d.liq = 18000; m.tape.liqs = [[NOW - 300000, 40000], [NOW - 60000, 40000]];
  const res = evaluate(m.tape, m.d, cfg, NOW);
  assert.equal(res.signal, 'SELL'); assert.equal(res.score, -99); assert.ok(res.hard); assert.match(res.why[0].txt, /Liquidity down/);
  assert.equal(holdEval(res, m.d, { entryMc: m.d.mc }, m.d.mc, cfg, NOW).signal, 'SELL');
});
test('rugged token is a hard stop; Danger rating lowers the score without blocking', () => {
  const m = market(UP); const base = evaluate(m.tape, m.d, cfg, NOW);
  m.tape.rug = { level: 'danger', rugged: true, risks: [] };
  const r1 = evaluate(m.tape, m.d, cfg, NOW); assert.ok(r1.hard); assert.equal(r1.signal, 'SELL');
  m.tape.rug = { level: 'danger', rugged: false, mintAuth: true, freezeAuth: true, risks: [] };
  const r2 = evaluate(m.tape, m.d, cfg, NOW); assert.ok(r2.score < base.score && !r2.hard);
  const r3 = evaluate(m.tape, m.d, { ...cfg, risk: 'warn' }, NOW); assert.equal(r3.score, base.score);
});
test('a vertical pump is flagged as late to chase', () => {
  const { res } = run({ pre: { drift: 0, pb: 0.5 }, tail: { drift: 0.0045, pb: 0.85 }, tailSecs: 300 });
  assert.ok(res.groups.ctx <= -12, 'ctx ' + res.groups.ctx); assert.ok(res.why.some(w => /late to chase/.test(w.txt)));
});
test('selling right now blocks a high score', () => {
  const m = market(UP); const x = m.tape.trades;
  for (const t of x) if (t.t > NOW - 15000) { t.s = 's'; t.usd = 200; }   // last 15 s: all sells
  const res = evaluate(m.tape, m.d, cfg, NOW);
  assert.notEqual(res.signal, 'BUY');
});
test('thin pool: your position size is penalised', () => {
  const a = run(UP, { ...cfg, posUsd: 100 }), b = run({ ...UP, liq: 3000 }, { ...cfg, posUsd: 500 });
  assert.ok(b.res.score < a.res.score); assert.ok(b.res.why.some(w => /would move the price/.test(w.txt)));
});

// ---------- dip entries ----------
// A coin that ran 1.00 -> 1.20, pulled back to ~1.09, then in the last 20 s either bounced to ~1.11 on buys
// or kept sliding to ~1.07 on sells.
function dipMarket(sells = false) {
  const trades = [], ticks = [], cm = new Map();
  let p = 1.0;
  for (let s = 900; s >= 0; s--) {
    const t = NOW - s * 1000;
    if (s > 600) p = 1.0;
    else if (s > 300) p = 1.0 + (600 - s) / 300 * 0.2;
    else if (s > 20) p = 1.2 - (300 - s) / 280 * 0.11;
    else p = sells ? 1.09 - (20 - s) * 0.001 : 1.09 + (20 - s) * 0.001;
    trades.push({ id: 'd' + s, t, s: s <= 20 ? (sells ? 's' : 'b') : 'b', usd: 80, p, w: 'w' + s });
    ticks.push([t, p]);
    const m = Math.floor(t / 60000) * 60, c = cm.get(m) || [m, p, p, p, p, 0];
    c[2] = Math.max(c[2], p); c[3] = Math.min(c[3], p); c[4] = p; c[5] += 80; cm.set(m, c);
  }
  const tape = { trades, ticks, candles: [...cm.values()].sort((a, b) => a[0] - b[0]),
    liqs: [[NOW - 600000, 40000], [NOW - 60000, 40000], [NOW - 5000, 40000]], tradesAt: NOW - 1000, okAt: NOW - 500, rug: null, model: null };
  const d = { symbol: 'DIP', dex: 'pumpswap', price: p, liq: 40000, mc: p * 1e9, vol5: 24000, vol1h: 288000,
    buys: 290, sells: 10, ch5: -7.5, ch1h: null, created: NOW - 30 * 60000 };
  return { tape, d };
}
test('a pullback that buyers return to is a dip entry: points and a visible reason', () => {
  const m = dipMarket(false), res = evaluate(m.tape, m.d, cfg, NOW);
  assert.ok(res.why.some(w => /Dip entry/.test(w.txt)), res.why.map(w => w.txt).join(' | '));
  assert.ok(res.ind.dip != null && res.ind.dip > 2, 'ind.dip ' + res.ind.dip);
});
test('a pullback that is still being sold is not a dip entry', () => {
  const m = dipMarket(true), res = evaluate(m.tape, m.d, cfg, NOW);
  assert.ok(!res.why.some(w => /Dip entry/.test(w.txt)));
  assert.equal(res.ind.dip, null);
});
test('a coin near its high is never a dip entry', () => {
  const { res } = run(UP);
  assert.ok(!res.why.some(w => /Dip entry/.test(w.txt)) && res.ind.dip == null);
});
test('the chart carries the 1-second live series for the panel', () => {
  const { res } = run(UP);
  assert.ok(res.chart.live.length >= 30 && res.chart.liveE.length === res.chart.live.length);
});

// ---------- page price tap: the open tab's own price display ----------
test('page ticks newer than the trades drive momentum and mark the source', () => {
  const m = market(UP), p0 = m.tape.trades[m.tape.trades.length - 1].p;
  m.tape.pageTicks = [[NOW - 300, p0 * 0.995], [NOW - 200, p0 * 0.98], [NOW - 100, p0 * 0.96]];
  const res = evaluate(m.tape, m.d, cfg, NOW);
  assert.ok(/page/.test(res.ind.src), 'src ' + res.ind.src);
  assert.ok(res.ind.mom15 < -2, 'mom15 ' + res.ind.mom15);
});
test('page ticks older than the newest trade are ignored', () => {
  const m = market(UP);
  m.tape.pageTicks = [[NOW - 14 * 60000, m.tape.trades[0].p * 0.5]];
  const res = evaluate(m.tape, m.d, cfg, NOW);
  assert.ok(!/page/.test(res.ind.src), 'src ' + res.ind.src);
});
test('a page read far from the API price is rejected as a wrong element', () => {
  const m = market(UP);
  m.tape.pageTicks = [[NOW - 100, m.d.price * 5]];
  const res = evaluate(m.tape, m.d, cfg, NOW);
  assert.ok(!/page/.test(res.ind.src), 'src ' + res.ind.src);
  assert.ok(Math.abs(res.ind.mom15 ?? 0) < 40, 'mom15 ' + res.ind.mom15);
});
// The trend and the chart-twins window share one series: trades keep their USD volume and the same page-read guards apply.
test('the live series keeps trade USD volume and applies the page-read guards', () => {
  const tape = { trades: [], ticks: [], pageTicks: [] };
  for (let i = 0; i < 8; i++) tape.trades.push({ id: 'x' + i, t: NOW - 8000 + i * 1000, p: 1, usd: 250, s: 'b', w: 'w' + i });
  tape.pageTicks.push([NOW - 500, 1.2]);
  const s = liveSeries(tape, NOW, 1);
  assert.equal(s.useTr, true);
  assert.ok(s.E.length === 9 && s.E.every((x, i) => i === 8 || x[2] === 250), 'trade USD volume missing: ' + JSON.stringify(s.E));
  assert.equal(s.px, 1.2); assert.equal(s.pageLive, true);
  tape.pageTicks.push([NOW - 100, 5]);   // far from the API price: a wrong element
  const bad = liveSeries(tape, NOW, 1);
  assert.ok(bad.E.every(x => x[1] === 1), 'divergent page read kept'); assert.equal(bad.pageLive, false);
  tape.pageTicks = [[NOW - 9000, 1.2]];   // stale: older than 5 s is not used
  const stale = liveSeries(tape, NOW, 1);
  assert.equal(stale.pageLive, false); assert.equal(stale.px, 1);
  const quiet = { trades: [], ticks: [[NOW - 2000, 2.5], [NOW - 1000, 2.6]], pageTicks: [] };
  const q = liveSeries(quiet, NOW, 2.55);
  assert.equal(q.useTr, false); assert.equal(q.px, 2.6); assert.equal(q.E[q.E.length - 1][2], 0);
});

// ---------- chart twins: nearest moments in the pooled candles ----------
test('chart twins: the closest pooled moments read a lean, with guards', () => {
  const z13 = Array(13).fill(0);
  const pool = [];
  for (let i = 0; i < 40; i++) pool.push({ m: 'A' + (i % 4), f: [1, ...z13], u: 1, d: 0, p: 0 });
  for (let i = 0; i < 40; i++) pool.push({ m: 'B' + (i % 5), f: [-1, ...z13], u: 0, d: 1, p: i < 5 ? 1 : 0 });
  const bull = chartTwins([0.9, ...z13], pool);
  assert.equal(bull.n, 40); assert.equal(bull.up, 40); assert.equal(bull.down, 0); assert.equal(bull.pump, 0);
  assert.equal(bull.coins, 4); assert.equal(bull.lean, 'bullish');
  const bear = chartTwins([-0.9, ...z13], pool);
  assert.equal(bear.up, 0); assert.equal(bear.down, 40); assert.equal(bear.pump, 5); assert.equal(bear.lean, 'bearish'); assert.equal(bear.coins, 5);
  const mixedPool = [];
  for (let i = 0; i < 18; i++) mixedPool.push({ m: 'A' + (i % 4), f: [1, ...z13], u: 1, d: 0, p: 0 });
  for (let i = 0; i < 50; i++) mixedPool.push({ m: 'B' + (i % 5), f: [-1, ...z13], u: 0, d: 1, p: i < 5 ? 1 : 0 });
  const mix = chartTwins([0.9, ...z13], mixedPool);
  assert.equal(mix.up, 18); assert.equal(mix.down, 22); assert.equal(mix.pump, 5); assert.equal(mix.coins, 9); assert.equal(mix.lean, 'mixed');
  assert.equal(chartTwins(null, pool), null);
  assert.equal(chartTwins([0.9, ...z13], [{ m: 'x', f: [1, 0] }]), null, 'not enough history');
  assert.equal(chartTwins([0.9, ...z13], Array.from({ length: 39 }, (_, i) => ({ m: 'x' + i, f: [1, ...z13], u: 1, d: 0, p: 0 }))), null, '39 samples is below the floor');
});

// ---------- paper autopilot: open rules, close maths, stats ----------
test('paper autopilot: when a paper trade may open, and the close maths', () => {
  const cfgA = { ...cfg, autopilot: true }, book = [];
  assert.equal(paperShouldOpen('M', book, null, 'BUY', cfgA, NOW), true, 'clean setup should open');
  assert.equal(paperShouldOpen('M', book, null, 'WAIT', cfgA, NOW), false, 'only a BUY opens');
  assert.equal(paperShouldOpen('M', book, { entryMc: 1 }, 'BUY', cfgA, NOW), false, 'never while a position is held');
  assert.equal(paperShouldOpen('M', book, null, 'BUY', cfg, NOW), false, 'the setting is off by default');
  paperRecordOpen(book, { mint: 'M', sym: 'S', entryMc: 100, sizeUsd: 100, why: 'flow' }, NOW);
  assert.equal(book.length, 1); assert.equal(book[0].close, null);
  assert.equal(paperShouldOpen('M2', book, null, 'BUY', cfgA, NOW + 1000), false, 'one open paper trade at a time');
  const t = paperClose(book, 'M', 110, 1, NOW + 60000);
  assert.ok(t, 'the open trade did not close');
  assert.ok(Math.abs(t.pnl - 10) < 1e-9, 'pnl ' + t.pnl);
  assert.ok(Math.abs(t.net - 9) < 1e-9, 'net subtracts the exit impact: ' + t.net);
  assert.equal(paperClose(book, 'M2', 120, 0, NOW), null, 'nothing open for M2');
  assert.equal(paperClose(book, 'M', 110, 1, NOW + 61000, { entryMc: 100, since: NOW }), null, 'a closed trade is never booked twice (two passes on one exit)');
  assert.equal(book.length, 1, 'a second close must not add a trade');
  const orphan = paperClose([], 'O', 90, 0.5, NOW + 5000, { entryMc: 100, since: NOW, sym: 'ORPH', sizeUsd: 100 });
  assert.ok(orphan, 'an orphan paper hold must still be booked from its own entry');
  assert.ok(Math.abs(orphan.pnl + 10) < 1e-9, 'orphan pnl ' + orphan.pnl); assert.ok(Math.abs(orphan.net + 10.5) < 1e-9, 'orphan net ' + orphan.net);
  const orphanBook = [orphan];
  assert.equal(paperClose(orphanBook, 'O', 95, 0.5, NOW + 9000, { entryMc: 100, since: NOW, sym: 'ORPH', sizeUsd: 100 }), null, 'the same orphan hold must never be booked twice');
  assert.equal(orphanBook.length, 1);
  assert.equal(paperClose([], 'X', 90, 0, NOW, {}), null, 'an orphan with no entry data cannot be booked');
  assert.equal(paperShouldOpen('M', book, null, 'BUY', cfgA, NOW + 120000), false, 'cooldown after a close');
  assert.equal(paperShouldOpen('M', book, null, 'BUY', cfgA, NOW + 60000 + 10 * 60000 + 1), true, 'cooldown expires');
  assert.equal(paperShouldOpen('M2', book, null, 'BUY', cfgA, NOW + 120000), true, 'another coin is not in cooldown');
  const st = paperStats(book);
  assert.equal(st.n, 1); assert.equal(st.winRate, 1); assert.equal(st.open, 0);
  assert.ok(Math.abs(st.avgNet - 9) < 1e-9, 'avgNet ' + st.avgNet);
  assert.ok(Math.abs(st.totalNet - 9) < 1e-9, 'totalNet ' + st.totalNet);
});
test('no trade feed: falls back to DexScreener counts, still works, data quality drops', () => {
  const m = market(UP); m.tape.trades = []; m.tape.tradesAt = 0;
  const res = evaluate(m.tape, m.d, cfg, NOW);
  assert.ok(['BUY', 'SELL', 'WAIT', 'WATCH'].includes(res.signal)); assert.notEqual(res.dq, 'full'); assert.ok(res.flow.haveFlow === false);
});
test('empty tape and missing price do not throw', () => {
  const res = evaluate({ trades: [], ticks: [], candles: [], liqs: [] }, { price: 1e-4, liq: 9000, mc: 1e5, vol5: 0, vol1h: 0, buys: 0, sells: 0, ch5: null, ch1h: null, created: 0 }, cfg, NOW);
  assert.equal(res.signal, 'WAIT'); assert.equal(evaluate({}, { price: 0, liq: 0 }, cfg, NOW).signal, 'WAIT');
});
test('stale price feed blocks directional signals', () => {
  const up = market(UP); up.tape.okAt = NOW - 20000;
  assert.notEqual(evaluate(up.tape, up.d, cfg, NOW).signal, 'BUY');
  const down = market({ pre: { drift: 0.0003, pb: 0.55 }, tail: { drift: -0.0012, pb: 0.2 }, tailSecs: 300 });
  down.tape.okAt = NOW - 20000;
  assert.notEqual(evaluate(down.tape, down.d, cfg, NOW).signal, 'SELL');
});

// ---------- holding mode ----------
const baseOk = () => { const m = run(UP); return m; };
test('hold: stop loss from entry market cap', () => {
  const m = baseOk(), h = holdEval(m.res, m.d, { entryMc: m.d.mc / 0.65 }, m.d.mc / 0.65, cfg0, NOW);   // down 35%
  assert.equal(h.signal, 'SELL'); assert.match(h.reasons.join(' '), /Stop loss/);
});
test('hold: trailing stop from the peak', () => {
  const m = baseOk(), entry = m.d.mc / 2.2, h = holdEval(m.res, m.d, { entryMc: entry }, entry * 3, cfg0, NOW);   // peak 3x, now 2.2x = -27% from peak
  assert.equal(h.signal, 'SELL'); assert.match(h.reasons.join(' '), /Trailing stop/);
});
test('hold: break-even stop after a +25% run', () => {
  const m = baseOk(), entry = m.d.mc / 1.005, h = holdEval(m.res, m.d, { entryMc: entry }, entry * 1.4, cfg0, NOW);
  assert.equal(h.signal, 'SELL'); assert.match(h.reasons.join(' '), /Break-even/);
});
test('hold: healthy position is HOLD, a 2x gets a take-profit note', () => {
  const m = baseOk(), e1 = m.d.mc / 1.3, h1 = holdEval(m.res, m.d, { entryMc: e1 }, e1 * 1.3, cfg0, NOW);
  assert.equal(h1.signal, 'HOLD');
  const e2 = m.d.mc / 2.1, h2 = holdEval(m.res, m.d, { entryMc: e2 }, e2 * 2.1, cfg0, NOW);
  assert.equal(h2.signal, 'WATCH'); assert.match(h2.reasons.join(' '), /Take-profit zone/);
});
test('hold: trailing distance is volatility-aware and never looser than the setting', () => {
  const m = baseOk(), entry = m.d.mc / 2, h = holdEval(m.res, m.d, { entryMc: entry }, entry * 2, cfg0, NOW);
  assert.ok(h.hold.trail >= 8 && h.hold.trail <= cfg.trail);
});
test('hold: stale-peak and missing entry do not crash; levels are in price units too', () => {
  const m = baseOk(), h = holdEval(m.res, m.d, { entryMc: null }, 0, cfg0, NOW);
  assert.ok(['HOLD', 'WATCH', 'SELL'].includes(h.signal));
  const e = m.d.mc / 1.5, h2 = holdEval(m.res, m.d, { entryMc: e }, e * 1.5, cfg0, NOW);
  assert.ok(h2.levels.px.stop > 0 && h2.levels.px.stop < m.d.price);
});

// ---------- fixes: confirmation, absorption, BUY MORE, buy timing ----------
const bearish = (m, o = {}) => ({ ...m.res, score: -35, signal: 'WAIT', flow: { ...m.res.flow, haveFlow: true, f15: { n: 10, imb: -0.4 }, f30: { ...m.res.flow.f30, maxSell: 100 } }, ind: { ...m.res.ind, mom15: -1, atrPct: 2 }, ...o });
test('soft SELL waits out the confirmation time, a hard exit does not', () => {
  const m = baseOk(), entry = m.d.mc / 0.65, base = bearish(m), mem = {};   // down 35%: stop loss (soft)
  const at = ms => holdEval(base, m.d, { entryMc: entry }, entry, cfg, NOW + ms, mem);
  const a = at(0); assert.equal(a.signal, 'WATCH'); assert.match(a.reasons.join(' '), /Stop loss hit/); assert.match(a.reasons.join(' '), /Confirming the exit: 6s/);
  assert.equal(at(1000).signal, 'WATCH'); assert.equal(at(5900).signal, 'WATCH'); assert.equal(at(6000).signal, 'SELL');
  // the condition clears for a tick: the timer starts over
  holdEval({ ...base, score: 10 }, { ...m.d, mc: entry * 0.9 }, { entryMc: entry }, entry, cfg, NOW + 3500, mem);
  assert.equal(at(4000).signal, 'WATCH', 'timer should restart after the condition cleared');
  // hard exits fire on the first look
  const hard = { ...base, hard: true, why: [{ txt: 'Liquidity down 40% from its recent high. Possible rug.' }] };
  assert.equal(holdEval(hard, m.d, { entryMc: entry }, entry, cfg, NOW, {}).signal, 'SELL');
  const crash = bearish(m, { ind: { ...m.res.ind, mom15: -25 } });
  const c = holdEval(crash, m.d, { entryMc: m.d.mc }, m.d.mc, cfg, NOW, {}); assert.equal(c.signal, 'SELL'); assert.match(c.reasons.join(' '), /Crash/);
});
test('whale sell: soft on its own, hard when price is already falling', () => {
  const m = baseOk(), big = { f30: { ...m.res.flow.f30, maxSell: 0.05 * m.d.liq } };
  const quiet = bearish(m, { score: 5, flow: { ...m.res.flow, haveFlow: true, ...big, f15: { n: 10, imb: 0 } }, ind: { ...m.res.ind, mom15: -1 } });
  const a = holdEval(quiet, m.d, { entryMc: m.d.mc }, m.d.mc, cfg, NOW, {}); assert.equal(a.signal, 'WATCH'); assert.match(a.reasons.join(' '), /Whale sell/);
  const falling = { ...quiet, ind: { ...quiet.ind, mom15: -7 } };
  const b = holdEval(falling, m.d, { entryMc: m.d.mc }, m.d.mc, cfg, NOW, {}); assert.equal(b.signal, 'SELL'); assert.match(b.reasons.join(' '), /Whale dump/);
});
test('buyers absorbing the selling hold back a soft SELL, but not far past the stop', () => {
  const m = baseOk(), rec = bearish(m, { flow: { ...m.res.flow, haveFlow: true, f15: { n: 8, imb: 0.4 }, f30: { ...m.res.flow.f30, maxSell: 100 } }, ind: { ...m.res.ind, mom15: 2, atrPct: 2 } });
  const e35 = m.d.mc / 0.65, a = holdEval(rec, m.d, { entryMc: e35 }, e35, cfg0, NOW, {});
  assert.equal(a.signal, 'WATCH'); assert.match(a.reasons.join(' '), /Held back from SELL/);
  const e60 = m.d.mc / 0.6, b = holdEval(rec, m.d, { entryMc: e60 }, e60, cfg0, NOW, {});   // down 40%: past 1.25x the stop
  assert.equal(b.signal, 'SELL');
});
test('SELL then a pump with buyers returning: BUY MORE (option), never after a hard exit, expires', () => {
  const m = baseOk(), entry = m.d.mc / 0.65, bear = bearish(m);
  const bull = { ...m.res, score: 20, flow: { ...m.res.flow, haveFlow: true, f15: { n: 8, imb: 0.4 } }, ind: { ...m.res.ind, mom15: 2, atrPct: 2 } };
  const d2 = { ...m.d, price: m.d.price * 1.08, mc: m.d.mc * 1.08 };   // +8% since the SELL, and back above the stop line
  const run = (c, firstBase) => { const mem = {}; const s = holdEval(firstBase, m.d, { entryMc: entry }, entry, c, NOW, mem); return { s, mem, next: ms => holdEval(bull, d2, { entryMc: entry }, entry, c, NOW + ms, mem) }; };
  let r = run(cfg0, bear); assert.equal(r.s.signal, 'SELL');
  let x = r.next(20000); assert.equal(x.signal, 'BUY MORE'); assert.match(x.reasons.join(' '), /shakeout/);
  assert.equal(r.next(40000).signal, 'BUY MORE', 'stays while the pump holds');
  assert.notEqual(r.next(400000).signal, 'BUY MORE', 'expires after 5 minutes');
  r = run({ ...cfg0, buyMore: false }, bear); assert.notEqual(r.next(20000).signal, 'BUY MORE', 'option off');
  const hardBear = { ...bear, hard: true, why: [{ txt: 'Liquidity down 40% from its recent high. Possible rug.' }] };
  r = run(cfg0, hardBear); assert.equal(r.s.signal, 'SELL'); assert.notEqual(r.next(20000).signal, 'BUY MORE', 'a rug is not a shakeout');
  r = run(cfg0, bear); const weak = { ...bull, flow: { ...bull.flow, f15: { n: 8, imb: -0.3 } }, score: -10 };
  assert.notEqual(holdEval(weak, d2, { entryMc: entry }, entry, cfg0, NOW + 20000, r.mem).signal, 'BUY MORE', 'a pump without buyers behind it is not enough');
});
test('BUY needs a moment to confirm and is kept through small dips (hysteresis)', () => {
  const base = o => ({ signal: 'BUY', score: 50, thr: 40, agree: { pos: 3 }, gate: null, hard: false, ...o }), mem = {};
  let r = settleBuy(base(), cfg, NOW, mem); assert.equal(r.signal, 'WAIT'); assert.match(r.note, /confirming/);
  assert.equal(settleBuy(base(), cfg, NOW + 1000, mem).signal, 'WAIT');
  assert.equal(settleBuy(base(), cfg, NOW + 2000, mem).signal, 'BUY');
  assert.equal(settleBuy(base({ signal: 'WAIT', score: 34 }), cfg, NOW + 3000, mem).signal, 'BUY', 'a dip to 34 (bar is 40) keeps BUY');
  assert.equal(settleBuy(base({ signal: 'WAIT', score: 25 }), cfg, NOW + 4000, mem).signal, 'WAIT', 'more than 10 below the bar drops it');
  assert.equal(settleBuy(base(), { ...cfg, need: 2 }, NOW, {}).signal, 'BUY', 'Aggressive acts on the first look');
  assert.equal(settleBuy(base(), { ...cfg, need: 4 }, NOW + 2000, { since: NOW }).signal, 'WAIT', 'Cautious waits 3 s');
  const m2 = {}; settleBuy(base(), { ...cfg, need: 2 }, NOW, m2);
  assert.equal(settleBuy(base({ signal: 'WAIT', score: 45, gate: 'sellers' }), cfg, NOW + 1000, m2).signal, 'WAIT', 'a gate drops a latched BUY at once');
});
test('SELL follow-up tracking reports how often SELLs were reversed', () => {
  const list = []; for (let i = 0; i < 4; i++) jAdd(list, { kind: 'SELL', mint: 'm' + i, t: NOW, price: 1 });
  const pump = [[5, 0.99], [10, 0.98], [20, 1.03], [30, 1.07], [45, 1.09], [60, 1.06]], dump = [[10, 0.97], [60, 0.9]];
  list.slice(0, 2).forEach(e => pump.forEach(([s, px]) => trackAfter(e, px, NOW + s * 1000)));
  list.slice(2).forEach(e => dump.forEach(([s, px]) => trackAfter(e, px, NOW + s * 1000)));
  const st = jStats(list, 'SELL'); assert.equal(st.nAfter, 4); assert.equal(st.rev5, 0.5);
  assert.ok(list[0].after.hi >= 9 && list[0].after.p10 < 0 && list[0].after.p30 > 5 && list[0].after.done);
  trackAfter(list[0], 5, NOW + 99000); assert.ok(list[0].after.hi < 10, 'finished entries are frozen');
});

// ---------- journal ----------
test('journal records outcomes and computes honest stats', () => {
  const list = [];
  for (let i = 0; i < 10; i++) jAdd(list, { kind: 'BUY', mint: 'm' + i, t: NOW - 20 * 60000, price: 1 });
  jAdd(list, { kind: 'SELL', mint: 'z', t: NOW - 20 * 60000, price: 1 });
  const due = jDue(list, NOW); assert.equal(due.length, 11 * 3);
  due.forEach(([e, h], i) => jResolve(e, h, h === 300 ? (Math.floor(i / 3) % 2 ? 1.1 : 0.9) : 1.05, e.t + h * 1000 + 5000));
  const b = jStats(list, 'BUY'); assert.equal(b.n, 10); assert.ok(b.up5 > 0 && b.up5 < 1); assert.ok(b.up1 === 1 && b.up15 === 1);
  assert.equal(jStats(list, 'SELL').n, 1);
  jResolve(list[0], 300, 2, list[0].t + 3600000); assert.equal(list[0].r[300], null);   // checked far too late: unknown, not a fake number
  assert.equal(jDue(list, NOW).length, 0);
});
test('dense() fills quiet minutes', () => {
  const d = dense([[600, 1, 2, 1, 2, 5], [780, 2, 3, 2, 3, 7]]);
  assert.equal(d.length, 4); assert.deepEqual(d[1], [660, 2, 2, 2, 2, 0]);
});

console.log(fails ? `\n${fails} test(s) FAILED` : '\nall tests passed');
process.exit(fails ? 1 : 0);
