// Run: node test/learn.test.mjs
// Learner checks on synthetic prices: labels, no look-ahead, pump events, the gate (noise must fail, a planted pattern must pass),
// mistakes and the model choice. They show the rules work on made-up markets. They do not show the learner makes money.
import assert from 'node:assert/strict';
import { LEARN, FEAT_TEXT, labelAt, labelCoin, snapshot, addRows, fitGate, auc, pickModel, pumpExplain, mistakeCard, quality, coinBlocks, evalWindows, gateSide, aucSe } from '../learn.js';
import { dense } from '../engine.js';

let fails = 0;
const test = async (name, fn) => { try { await fn(); console.log('ok   ' + name); } catch (e) { fails++; console.log('FAIL ' + name + '\n     ' + e.message); } };
const rng = seed => { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); };
const gauss = r => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
const T0 = 1.8e9;   // a whole minute, in seconds

// rows [ts,o,h,l,c,v] from closes: each candle opens at the previous close
const rowsFrom = (closes, vol = 100) => closes.map((c, i) => { const o = i ? closes[i - 1] : c; return [T0 + i * 60, o, Math.max(o, c), Math.min(o, c), c, vol]; });
function walk(r, n, vol) {   // random walk with wicks
  const rows = []; let p = 1;
  for (let i = 0; i < n; i++) {
    const o = p; p = p * (1 + vol * gauss(r)); const c = p;
    rows.push([T0 + i * 60, o, Math.max(o, c) * (1 + 0.5 * vol * Math.abs(gauss(r))), Math.min(o, c) * (1 - 0.5 * vol * Math.abs(gauss(r))), c, 100 * Math.exp(gauss(r) * 0.8 + 5)]);
  }
  return rows;
}
function planted(r, n) {   // a volume burst with a 3% move, then a 10-candle run in the same direction (up or down)
  const rows = []; let p = 1, i = 0;
  const push = (o, c, v) => { rows.push([T0 + i * 60, o, Math.max(o, c) * 1.002, Math.min(o, c) * 0.998, c, v]); i++; p = c; };
  while (i < n) {
    if (r() < 0.05 && i + 11 < n) {
      const up = r() < 0.5;
      push(p, p * (up ? 1.03 : 0.97), 1000);
      for (let k = 0; k < 10; k++) push(p, p * (up ? 1.045 : 0.955), 100);
    } else push(p, p * (1 + 0.02 * gauss(r)), 100);
  }
  return rows;
}

// ---------- labels ----------
await test('labels: the stop counts first when both barriers sit in one candle', () => {
  const closes = Array(30).fill(1), rows = rowsFrom(closes);
  rows[16] = [rows[16][0], 1, 1.15, 0.9, 1, 100];   // +12% target and -8% stop both touched in candle 16
  const lb = labelAt(dense(rows), 15, 10);
  assert.equal(lb.d, 1); assert.equal(lb.u, 0); assert.ok(Math.abs(lb.r + 0.08) < 1e-12, 'r ' + lb.r); assert.equal(lb.stop, 8);
});
await test('labels: the target counts when only the target is touched', () => {
  const rows = rowsFrom(Array(30).fill(1));
  rows[16] = [rows[16][0], 1, 1.13, 0.99, 1, 100];
  const lb = labelAt(dense(rows), 15, 10);
  assert.equal(lb.u, 1); assert.equal(lb.d, 0); assert.ok(Math.abs(lb.r - 0.12) < 1e-12, 'r ' + lb.r);
});

// ---------- pumps ----------
await test('one pump event per run, at the first crossing (a planted spike)', () => {
  const closes = Array(100).fill(1); closes.push(1.4); while (closes.length < 131) closes.push(1.4);
  const r = labelCoin('MINT', rowsFrom(closes));
  assert.equal(r.pumps.length, 1, 'pumps ' + r.pumps.length);
  assert.equal(r.pumps[0].t, T0 + 90 * 60);   // the first candle whose next 10 minutes reach the 40% high (candle 100)
});

// ---------- no look-ahead and labelled once ----------
await test('features at a candle do not change when later candles are removed', () => {
  const rows = walk(rng(9), 200, 0.03);
  const full = labelCoin('M', rows), cut = labelCoin('M', rows.slice(0, 150));
  const byT = new Map(full.samples.map(s => [s.t, s]));
  assert.ok(cut.samples.length > 100);
  for (const s of cut.samples) assert.deepEqual(s.f, byT.get(s.t).f, 'features changed at ' + s.t);
});
await test('labelling in two passes gives the same samples and pumps as one pass', () => {
  const rows = walk(rng(4), 150, 0.03);
  const full = labelCoin('M', rows);
  const a = labelCoin('M', rows.slice(0, 90));
  const b = labelCoin('M', rows, { doneTo: a.doneTo, prevPump: a.prevPump });
  const two = [...a.samples, ...b.samples];
  assert.equal(two.length, full.samples.length);
  two.forEach((s, k) => { const g = full.samples[k]; assert.equal(s.t, g.t); assert.deepEqual(s.f, g.f); assert.equal(s.u, g.u); assert.equal(s.d, g.d); });
  assert.equal(a.pumps.length + b.pumps.length, full.pumps.length);
});
await test('the journal snapshot is the stored sample for the same candle', () => {
  const rows = walk(rng(12), 200, 0.03);
  const snap = snapshot(rows.slice(0, 100), (rows[199][0] + 60) * 1000);
  const sample = labelCoin('M', rows).samples.find(s => s.t === rows[99][0]);
  assert.equal(snap.t, rows[99][0]); assert.ok(sample, 'no stored sample at that candle');
  assert.deepEqual(snap.f, sample.f);
});

// A walk whose quiet minutes are real gaps (no trades), like a thin coin on GeckoTerminal.
function gappy(r, n) {
  const rows = walk(r, n, 0.04);
  for (let i = 0; i < n; i++) if (r() < 0.25) rows[i][5] = 0;   // a quarter of the minutes have no trades
  return rows;
}
await test('gap-aware sampling: a thin coin gives far fewer samples, and every sample window is real', () => {
  const rows = gappy(rng(77), 400);
  const gaps = rows.filter(r => !r[5]).length;
  const r = labelCoin('G', rows), full = labelCoin('G', rows.map(x => [x[0], x[1], x[2], x[3], x[4], 100]));
  assert.ok(gaps > 80, 'the test needs gaps, got ' + gaps);
  assert.ok(r.samples.length < 0.6 * full.samples.length, `thin ${r.samples.length} vs full ${full.samples.length}`);
  assert.ok(r.skipped > 0, 'no candle was skipped for its gaps');
  for (const s of r.samples) assert.ok(s.a > 0 && Number.isFinite(s.a), 'a sample with no measured activity: ' + JSON.stringify(s));
});
await test('quality: flat, gap-crossed and dead windows are rejected with a reason', () => {
  const rows = walk(rng(5), 120, 0.04), D = dense(rows), real = D.map(x => x[5] > 0);
  const i = 60;
  assert.equal(quality(D, real, i, 10).ok, true);
  const flat = D.map((x, k) => (k === i ? [x[0], x[4], x[4], x[4], x[4], 0] : x));
  const q1 = quality(flat, flat.map(x => x[5] > 0), i, 10); assert.equal(q1.ok, false); assert.match(q1.why, /no trades/);
  const dead = D.map((x, k) => (k > i && k <= i + 10 ? [x[0], x[4], x[4], x[4], x[4], 0] : x));
  const q2 = quality(dead, dead.map(x => x[5] > 0), i, 10); assert.equal(q2.ok, false); assert.match(q2.why, /next 10 minutes/);
  const empty = D.map(x => [x[0], x[1], x[2], x[3], x[4], 0]);
  assert.equal(quality(empty, empty.map(() => false), i, 10).ok, false);
});
await test('whole coins are held out: a coin in the test block is in no training block, and its windows stay inside it', () => {
  const mints = Array.from({ length: 40 }, (_, i) => 'coin' + i), blk = coinBlocks(mints, 3);
  const blocks = new Set(blk.values());
  assert.equal(blocks.size, 3, 'three blocks expected');
  for (let b = 0; b < 3; b++) { const tr = mints.filter(m => blk.get(m) !== b), te = mints.filter(m => blk.get(m) === b); assert.ok(te.length > 0 && tr.length > 0); assert.ok(!te.some(m => tr.includes(m))); }
});
await test('walk-forward split: no coin on both sides, and every training candle ends a full label gap before the test period', () => {
  // A regression test for a real defect: the first version computed each block's bounds from its own samples, so the
  // "inside the block" guard was always true and dropped nothing. This checks the actual properties of the split.
  const mints = Array.from({ length: 30 }, (_, i) => 'c' + i), blk = coinBlocks(mints, 3), gap = 600;
  const S = [];
  for (let k = 0; k < mints.length; k++) for (let i = 0; i < 200; i++) S.push({ m: mints[k], t: T0 + (k * 7 + i) * 60 });
  S.sort((a, b) => a.t - b.t);
  const wins = evalWindows(S, blk, gap);
  assert.ok(wins.length >= 2, 'windows ' + wins.length);
  for (const w of wins) {
    assert.ok(w.test.length > 0 && w.train.length > 0);
    assert.ok(![...w.testCoins].some(m => w.trainCoins.has(m)), 'a coin appears on both sides');
    assert.ok(w.trainMaxT + gap <= w.testStart, `a training candle at ${w.trainMaxT} is within the label gap of the test period at ${w.testStart}`);
    assert.equal(w.b, blk.get([...w.testCoins][0]), 'the test block is the block being held out');
  }
});
await test('the gate side thresholds: AUC alone is never enough, and the down side must concentrate stop-outs', () => {
  // aucSe is pinned at the minimum sample size (300), so clearing a 0.52 baseline outright takes an AUC of about 0.613:
  // two standard errors on each side is a real margin, not a formality. The fixture sits above that bar on both sides.
  const st = { nTopUp: 200, nTopDown: 200, aucUp: 0.66, aucDown: 0.66, aucUpSd: 0, baseUpAuc: 0.52, baseDownAuc: 0.52, evTopUp: 0.02, evAll: 0.01,
    topDownRate: 0.30, baseDownRate: 0.15, avgTopDown: 0.02, downCost: 0.02 };
  assert.equal(gateSide('up', st), true); assert.equal(gateSide('down', st), true);
  // where the bar actually sits: 0.60 against a 0.52 baseline is inside two standard errors either way, so it must not count
  assert.equal(gateSide('up', { ...st, aucUp: 0.60 }), false, 'a 0.60 AUC against a 0.52 baseline is inside the margin');
  assert.equal(gateSide('down', { ...st, aucDown: 0.60 }), false, 'the same margin applies to the down side');
  assert.equal(gateSide('up', { ...st, baseUpAuc: 0.66 }), false, 'tying the baseline must fail');
  assert.equal(gateSide('up', { ...st, evTopUp: 0.005 }), false, 'not beating the average sample must fail');
  assert.equal(gateSide('up', { ...st, nTopUp: 10 }), false, 'too few picks must fail');
  // the noise case this gate was fixed for: AUC 0.618 with a top-decile stop rate of 0.221 against a 0.174 base rate
  assert.equal(gateSide('down', { ...st, aucDown: 0.618, topDownRate: 0.221, baseDownRate: 0.174 }), false, 'a 1.27x lift on noise must not count');
  assert.equal(gateSide('down', { ...st, topDownRate: 0.15, baseDownRate: 0.15 }), false, 'no lift at all must not count');
  assert.ok(aucSe(0.6) > 0, 'the uncertainty width is never zero');
});
await test('AUC: perfect ranking is 1, reversed is 0, a known mixed case is 0.75', () => {
  assert.equal(auc([0.1, 0.2, 0.8, 0.9], [0, 0, 1, 1]), 1);
  assert.equal(auc([0.9, 0.8, 0.2, 0.1], [0, 0, 1, 1]), 0);
  assert.ok(Math.abs(auc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1]) - 0.75) < 1e-12);
});
await test('AUC with tied scores: average ranks, so equal scores give 0.5 whatever their order (regression)', () => {
  assert.equal(auc([0.5, 0.5, 0.5, 0.5], [0, 0, 1, 1]), 0.5);
  assert.equal(auc([0.5, 0.5, 0.5, 0.5], [1, 1, 0, 0]), 0.5, 'the order of equal scores must not matter');
  assert.ok(Math.abs(auc([0.1, 0.4, 0.4, 0.8], [0, 0, 1, 1]) - 0.875) < 1e-12, 'a tied pair counts half');
  assert.ok(Math.abs(auc([0.1, 0.4, 0.4, 0.8], [0, 1, 0, 1]) - 0.875) < 1e-12, 'where a tied pair sits must not change the AUC');
});
await test('noise fails the gate: neither side is counted', async () => {
  const r = rng(21), samples = [];
  for (let k = 0; k < 20; k++) samples.push(...labelCoin('N' + k, walk(r, 400, 0.04)).samples);
  const res = await fitGate(samples);
  assert.ok(res.ready, res.why);
  console.log(`     noise: ${samples.length} samples over ${res.stats.nWindows} windows; down AUC ${res.stats.aucDown.toFixed(3)}, top decile stop rate ${res.stats.topDownRate.toFixed(3)} against ${res.stats.baseDownRate.toFixed(3)} base (lift ${(res.stats.topDownRate / res.stats.baseDownRate).toFixed(2)}x), up AUC ${res.stats.aucUp.toFixed(3)}`);
  assert.equal(res.stats.useUp, false, 'AUC up ' + res.stats.aucUp);
  assert.equal(res.stats.useDown, false, 'AUC down ' + res.stats.aucDown + ', lift ' + (res.stats.topDownRate / res.stats.baseDownRate).toFixed(2) + 'x');
});
await test('a planted pattern passes the gate on coins it never trained on', async () => {
  const r = rng(33), samples = [];
  for (let k = 0; k < 40; k++) samples.push(...labelCoin('P' + k, planted(r, 300)).samples);
  const res = await fitGate(samples);
  assert.ok(res.ready, res.why);
  assert.ok(res.stats.nWindows >= 2, 'the gate must hold out whole coins');
  console.log(`     planted: ${res.stats.nWindows} windows, AUC up ${res.stats.aucUp.toFixed(3)} down ${res.stats.aucDown.toFixed(3)}, top decile stop rate ${res.stats.topDownRate.toFixed(3)} against ${res.stats.baseDownRate.toFixed(3)} base`);
  assert.ok(res.stats.aucUp > 0.6 && res.stats.aucDown > 0.6, `AUC up ${res.stats.aucUp} down ${res.stats.aucDown}`);
  assert.ok(res.stats.topDownRate > 1.5 * res.stats.baseDownRate, `the planted pattern must concentrate stop-outs: ${res.stats.topDownRate} against ${res.stats.baseDownRate}`);
  assert.ok(res.stats.useUp || res.stats.useDown, 'at least one side should be counted on a planted pattern');
});

// ---------- pumps and mistakes ----------
await test('pump explanation waits for 30 pumps, then names the feature that separates them', () => {
  const r = rng(7), samples = Array.from({ length: 400 }, () => ({ f: Array.from({ length: 14 }, () => r()) }));
  const few = pumpExplain(Array.from({ length: 29 }, () => ({ f: samples[0].f })), samples);
  assert.equal(few.top, null); assert.equal(few.n, 29);
  const pumps = Array.from({ length: 30 }, (_, k) => ({ f: samples[k].f.map((v, j) => (j === 3 ? v + 5 : v)) }));
  const ex = pumpExplain(pumps, samples);
  assert.equal(ex.top[0].name, FEAT_TEXT[3]); assert.equal(ex.top[0].dir, 'higher'); assert.equal(ex.top[0].hit, 30);
});
await test('a BUY that hit the stop first counts as a mistake; BUYs not yet labelled are pending', () => {
  const samples = [], journal = [];
  for (let k = 0; k < 25; k++) {
    const f = Array.from({ length: 14 }, (_, j) => (j === 0 ? 2 : 0) + k * 0.001);
    samples.push({ m: 'A' + k, t: T0, f, u: 0, d: 1, p: 0, r: -0.08 });
    journal.push({ kind: 'BUY', mint: 'A' + k, t: 0, f, ft: T0 });
    const g = Array.from({ length: 14 }, () => k * 0.001);
    samples.push({ m: 'W' + k, t: T0, f: g, u: 1, d: 0, p: 0, r: 0.12 });
    journal.push({ kind: 'BUY', mint: 'W' + k, t: 0, f: g, ft: T0 });
  }
  journal.push({ kind: 'BUY', mint: 'Z', t: 0, f: Array(14).fill(0), ft: T0 });   // no label yet
  journal.push({ kind: 'SELL', mint: 'A0', t: 0, f: Array(14).fill(0), ft: T0 }); // SELLs are not BUYs
  const m = mistakeCard(journal, samples);
  assert.equal(m.fail, 25); assert.equal(m.all, 50); assert.equal(m.pending, 1); assert.equal(m.shown, true);
  assert.equal(m.top[0].name, FEAT_TEXT[0]); assert.equal(m.top[0].dir, 'higher');
});

// ---------- storage and model choice ----------
await test('storage: duplicates are dropped and the rolling cap keeps the newest', () => {
  const store = [], keys = new Set();
  const rows = Array.from({ length: 10 }, (_, i) => ({ m: 'M', t: T0 + i * 60, f: [], u: 0, d: 0 }));
  assert.equal(addRows(store, keys, rows, 6), 10);
  assert.equal(store.length, 6); assert.equal(store[0].t, T0 + 4 * 60);
  assert.equal(addRows(store, keys, rows.slice(5), 6), 0, 'duplicates added again');
  assert.equal(keys.size, 6);
});
await test('model choice per side: the learner first, then model.json, else nothing', () => {
  const learner = { okUp: true, okDown: false, pUp: 0.3, baseUp: 0.1, pDown: 0.2, baseDown: 0.2, tp: 12, sl: 8, horizon: 10 };
  const file = { okUp: false, okDown: true, pUp: 0.1, baseUp: 0.1, pDown: 0.4, baseDown: 0.2, tp: 15, sl: 10, horizon: 10 };
  const m = pickModel(learner, file);
  assert.equal(m.okUp, true); assert.equal(m.src.up, 'learner');
  assert.equal(m.okDown, true); assert.equal(m.src.down, 'model.json'); assert.equal(m.pDown, 0.4);
  assert.equal(pickModel(null, null), null);
  assert.equal(pickModel({ ...learner, okUp: false }, null).okUp, false);
});

console.log(fails ? `\n${fails} test(s) FAILED` : '\nall tests passed');
process.exit(fails ? 1 : 0);
