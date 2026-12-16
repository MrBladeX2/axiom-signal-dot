// Axiom Signal Dot v2.2 - pooled learner, pump explanations and mistake review.
// Pure functions only (no chrome.*, no fetch): background.js and test/learn.test.mjs import the same code.
// Price and volume only. What it finds are associations, not causes.
import { dense, modelFeats, stopPctAt } from './engine.js';

export const LEARN = { cap: 20000, pumpCap: 300, minNew: 100, refitMs: 300000, flushMs: 60000, horizon: 10, cost: 0.02, pumpPct: 1.3,
  minPumps: 30, minMistakes: 20, minAuc: 0.55, minTop: 50, minSide: 300, fitIters: 500, fitLr: 0.5, fitL2: 1e-2,
  // data quality: a candle with no trades is a gap, not an observation (same constants as train.py)
  minRealWin: 12, maxOutGap: 2, minActUsd: 10,
  // evaluation: whole coins held out, walk-forward windows, a baseline to beat, and room for uncertainty
  minMintsTrain: 3, minMintsTest: 2, blocks: 3, minBlock: 150, winFeat: 0.03, aucLo: 0.5, winIters: 250,
  testFrac: 0.4, downLift: 1.5 };
export const FEATS = ['r1', 'r3', 'r5', 'r15', 'vol15', 'dd15', 'pos15', 'vacc', 'upfrac', 'rng5', 'ext15', 'wick3', 'logvol5', 'sinceHigh'];   // same order as modelFeats()
export const FEAT_TEXT = ['the 1-minute price change', 'the 3-minute price change', 'the 5-minute price change', 'the 15-minute price change',
  'price jumpiness over 15 minutes', 'distance below the 15-minute high', 'position in the 15-minute range', 'volume speed-up (3 minutes against 15)',
  'share of up candles in 15 minutes', 'the 5-minute range', 'price against its 15-minute average', 'upper wicks over 3 minutes',
  'volume over 5 minutes', 'time since the 15-minute high'];

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const rnd = x => +Number(x).toPrecision(6);
const mean = a => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const sdOf = (a, mu) => Math.sqrt(a.reduce((s, x) => s + (x - mu) ** 2, 0) / a.length) || 1e-9;
// numpy's default (linear) quantile, so the 90% cut matches train.py
const qLin = (sorted, q) => { const p = q * (sorted.length - 1), lo = Math.floor(p), f = p - lo; return lo + 1 < sorted.length ? sorted[lo] + f * (sorted[lo + 1] - sorted[lo]) : sorted[lo]; };

// ---------- labels (same rules as label_at() in train.py; test/parity.py checks they agree) ----------
// D: dense 1m rows [t,o,h,l,c,v]. Candle i is the entry at its close; the H candles after it are the time to act.
// stop = stopPctAt (2.5 x ATR%, kept 8..30), target = 1.5 x stop. If both barriers sit in one candle, the stop counts first.
// p: a high within the H candles is 30% or more above the close (a pump window).
export function labelAt(D, i, H = LEARN.horizon) {
  const stop = stopPctAt(D, i), sp = stop / 100, tp = 1.5 * sp, c0 = Math.max(D[i][4], 1e-18);
  const upPx = c0 * (1 + tp), dnPx = c0 * (1 - sp);
  let u = 0, d = 0, r = null, hi = -Infinity;
  for (let j = i + 1; j <= i + H; j++) {
    hi = Math.max(hi, D[j][2]);
    if (r === null) {
      if (D[j][3] <= dnPx) { d = 1; r = -sp; }
      else if (D[j][2] >= upPx) { u = 1; r = tp; }
    }
  }
  if (r === null) r = clamp(D[i + H][4] / c0 - 1, -sp, tp);
  return { u, d, p: hi >= c0 * LEARN.pumpPct ? 1 : 0, r, stop };
}

// ---------- data quality: gaps are not observations ----------
// dense() fills every minute with no trades as a flat candle with no volume. Those candles are not market data: a feature window
// or an outcome window that runs over them would describe a chart nobody traded. A candle counts as real only when it has volume.
export const realCandle = r => (r[5] || 0) > 0;
export function realFlags(D) { return D.map(realCandle); }

// May candle i be a sample? Its 16-candle feature window must be mostly real and end on a real candle, the last 5 minutes must
// show some actual trading, and the H-candle outcome window must not contain a long run with no trades.
export function quality(D, real, i, H = LEARN.horizon) {
  let n = 0, vol = 0;
  for (let j = i - 15; j <= i; j++) if (real[j]) n++;
  for (let j = i - 4; j <= i; j++) vol += D[j][5];
  const act = vol / 5;
  if (!real[i]) return { ok: false, act, outGap: 0, why: 'no trades in this minute' };
  if (n < LEARN.minRealWin) return { ok: false, act, outGap: 0, why: `only ${n} of the 16 minutes had trades` };
  if (vol < LEARN.minActUsd) return { ok: false, act, outGap: 0, why: 'almost no trading volume' };
  let run = 0, worst = 0;
  for (let j = i + 1; j <= i + H; j++) { if (real[j]) run = 0; else if (++run > worst) worst = run; }
  if (worst > LEARN.maxOutGap) return { ok: false, act, outGap: worst, why: `${worst} of its next ${H} minutes had no trades` };
  return { ok: true, act, outGap: worst, why: '' };
}

// Samples and pump events for one coin's closed 1m candles. Only candles after doneTo are labelled, and the pump run state
// carries over, so appending later candles gives the same result as one full pass.
// A pump event is the first candle of a run of pump windows; its features are those of the candle before it (no look-ahead).
// Candles that fail quality() are counted in `skipped`, never stored as observations.
export function labelCoin(mint, rows, { doneTo = 0, prevPump = false } = {}) {
  const D = dense(rows), H = LEARN.horizon, real = realFlags(D), samples = [], pumps = [];
  let pp = prevPump, last = doneTo, skipped = 0;
  for (let i = 15; i + H < D.length; i++) {
    const t = D[i][0];
    if (t <= doneTo) continue;
    const lb = labelAt(D, i, H), q = quality(D, real, i, H);
    if (lb.p && !pp) pumps.push({ m: mint, t, f: modelFeats(D.slice(0, i + 1)).map(rnd) });   // features at the last candle before the run (no look-ahead)
    pp = !!lb.p; last = t;
    if (q.ok) samples.push({ m: mint, t, f: modelFeats(D.slice(0, i + 1)).map(rnd), u: lb.u, d: lb.d, p: lb.p, r: lb.r, a: +q.act.toFixed(4) });
    else skipped++;
  }
  return { samples, pumps, doneTo: last, prevPump: pp, skipped };
}

// How much of this coin's chart is real, for the panel's data-quality line. The model group stays at zero until a coin has
// 16 real minutes; nothing else about the signal is blocked by it.
export function coinQuality(rows, now = Date.now()) {
  const D = dense(closed(rows, now)), real = D.length ? realFlags(D).filter(Boolean).length : 0;
  return { n: D.length, real, need: 16, enough: real >= 16 };
}

// Rows whose minute has closed (the forming candle is left out).
export const closed = (rows, now = Date.now()) => rows.filter(r => r[0] + 60 <= now / 1000);

// The 14 features at the latest closed candle, with that candle's time (used to match journal entries to samples).
export function snapshot(rows, now = Date.now()) {
  const c = closed(rows, now);
  if (c.length < 16) return null;
  return { f: modelFeats(dense(c)).map(rnd), t: Math.round(c[c.length - 1][0] / 60) * 60 };
}

// Appends rows whose key (mint and time) is not stored yet; the rolling cap drops the oldest. Returns how many were new.
export function addRows(store, keys, rows, cap) {
  let added = 0;
  for (const r of rows) { const k = r.m + ':' + r.t; if (!keys.has(k)) { keys.add(k); store.push(r); added++; } }
  if (store.length > cap) for (const r of store.splice(0, store.length - cap)) keys.delete(r.m + ':' + r.t);
  return added;
}

// ---------- fit and gate (same logistic update as train.py; the gate below is stricter than train.py's) ----------
// Gradient steps as in fit() of train.py. Yields to the event loop every `every` steps through `pause`, so the 1 s loop is not blocked.
export async function fitLogistic(X, y, { it = LEARN.fitIters, lr = LEARN.fitLr, l2 = LEARN.fitL2, every = 10, pause = null } = {}) {
  const n = y.length, k = X[0].length, w = new Float64Array(k), ym = mean(y);
  let b = Math.log((ym + 1e-9) / (1 - ym + 1e-9));
  for (let s = 0; s < it; s++) {
    const gw = new Float64Array(k); let gb = 0;
    for (let i = 0; i < n; i++) {
      const x = X[i]; let z = b;
      for (let j = 0; j < k; j++) z += w[j] * x[j];
      const g = 1 / (1 + Math.exp(-z)) - y[i];
      gb += g; for (let j = 0; j < k; j++) gw[j] += g * x[j];
    }
    for (let j = 0; j < k; j++) w[j] -= lr * (gw[j] / n + l2 * w[j]);
    b -= lr * gb / n;
    if (pause && (s + 1) % every === 0) await pause();
  }
  return { w: Array.from(w), b };
}

// Rank-based AUC. Tied scores share the average of their ranks (same in train.py), so the order of equal scores cannot move the AUC.
export function auc(p, y) {
  const n = p.length, ord = Array.from({ length: n }, (_, i) => i).sort((a, b) => p[a] - p[b]);
  const rank = new Float64Array(n);
  for (let i = 0; i < n;) {
    let j = i; while (j + 1 < n && p[ord[j + 1]] === p[ord[i]]) j++;
    for (let k = i; k <= j; k++) rank[ord[k]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  let n1 = 0, rs = 0;
  for (let i = 0; i < n; i++) if (y[i]) { n1++; rs += rank[i]; }
  const n0 = n - n1;
  return n1 && n0 ? (rs - n1 * (n1 + 1) / 2) / (n1 * n0) : NaN;
}

// Separability probability, not a confidence: a 95% interval around one measured AUC.
export const aucSe = a => Math.sqrt(a * (1 - a) * (2 / 3) / LEARN.minSide);   // a fixed, conservative width: never shrinks to zero on one lucky period

// Fits on the training blocks and measures on the held-out coins. No coin in `test` is in `train`, and every feature and label
// window lies inside its block (see fitGate), so neither a coin's later candles nor an overlapping label can leak in.
// The baseline is the best single feature of the same 14, sign-fixed and fitted on the training block: a model that cannot beat
// one feature has learned no combination worth counting. Costs: the up side must earn a positive return after them, and the
// down side's top picks must avoid a loss larger than half of them.
async function winFit(train, test, H, cost, pause) {
  const K = FEATS.length;
  const mu = new Array(K).fill(0), sd = new Array(K).fill(0);
  for (const s of train) for (let j = 0; j < K; j++) mu[j] += s.f[j] / train.length;
  for (const s of train) for (let j = 0; j < K; j++) sd[j] += (s.f[j] - mu[j]) ** 2 / train.length;
  for (let j = 0; j < K; j++) sd[j] = Math.sqrt(sd[j]) + 1e-9;
  const Z = rows => rows.map(s => s.f.map((v, j) => (v - mu[j]) / sd[j]));
  const opt = { pause, it: LEARN.winIters }, Xtr = Z(train), Xte = Z(test);
  const wU = await fitLogistic(Xtr, train.map(s => s.u), opt), wD = await fitLogistic(Xtr, train.map(s => s.d), opt);
  const pred = w => Xte.map(x => 1 / (1 + Math.exp(-(w.b + w.w.reduce((a, v, j) => a + v * x[j], 0)))));
  const pU = pred(wU), pD = pred(wD);
  const yU = test.map(s => s.u), yD = test.map(s => s.d), r = test.map(s => s.r), rAll = mean(r);
  // single-feature baselines, fitted on the training block (its sign), measured on the test block where it applies
  const base = side => {
    let best = [0.5, -1];
    for (let j = 0; j < K; j++) {
      const a = auc(train.map(s => s.f[j]), train.map(s => (side === 'up' ? s.u : s.d)));
      if (!(a >= 0.5)) continue;   // a feature that runs the wrong way on training is not a baseline to beat
      const b = auc(test.map(s => s.f[j]), test.map(s => (side === 'up' ? s.u : s.d)));
      if (b > best[0]) best = [b, j];
    }
    return best[0];
  };
  const topOf = p => { const q = qLin([...p].sort((a, b) => a - b), 0.9); return p.map(v => v >= q); };
  const tU = topOf(pU), tD = topOf(pD);
  const pick = (vals, m) => vals.filter((_, i) => m[i]);
  return { n: test.length, coins: new Set(test.map(s => s.m)).size,
    aucUp: auc(pU, yU), aucDown: auc(pD, yD), baseUp: base('up'), baseDown: base('down'),
    baseRateU: mean(yU), baseRateD: mean(yD), rAll,
    topUp: pick(r, tU).map(x => x - cost), topDown: pick(r, tD).map(x => x + cost), upRate: pick(yU, tU).filter(Boolean).length / Math.max(1, pick(yU, tU).length || 1),
    topDownHits: pick(yD, tD).filter(Boolean).length, topDownPicks: pick(yD, tD).length,
    allUpRate: mean(yU), mu, sd };
}
// Averages over the windows. AUCs and rates are unweighted means (each period counts once); returns are pooled over picks.
function combine(wins) {
  const pool = k => mean(wins.flatMap(b => b[k]));
  const bin = (k) => { const v = wins.flatMap(b => b[k]); return v.filter(x => x > 0).length / Math.max(1, v.length); };
  const hits = wins.reduce((s, b) => s + b.topDownHits, 0), picks = wins.reduce((s, b) => s + b.topDownPicks, 0);
  return { n: wins.reduce((s, b) => s + b.n, 0), coins: wins.reduce((s, b) => s + b.coins, 0), wins: wins.length,
    aucUp: mean(wins.map(b => b.aucUp)), aucDown: mean(wins.map(b => b.aucDown)), baseUp: mean(wins.map(b => b.baseUp)), baseDown: mean(wins.map(b => b.baseDown)),
    baseRateU: mean(wins.map(b => b.baseRateU)), baseRateD: mean(wins.map(b => b.baseRateD)), rAll: pool('rAll'),
    topUpN: wins.reduce((s, b) => s + b.topUp.length, 0), topDownN: picks,
    topDownRate: picks ? hits / picks : NaN, topDownHits: hits,
    avgTopUp: pool('topUp'), avgTopDown: pool('topDown'), upRate: bin('topUp'), allUpRate: mean(wins.map(b => b.allUpRate)) };
}

// Whole coins are dealt into blocks by a stable hash of the mint, so a coin is never in two blocks. Within a block the later
// `testFrac` of its candles is the test window, and training uses only other blocks' candles that end at least `gap` before the
// test window starts. That gives one forward-shifted window per block: no coin appears on both sides, and no training label can
// reach into the test period. (The earlier version bounded each block by its own time span, which was always satisfied, so it
// dropped nothing.)
const hash31 = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) % 1000003; };
export function coinBlocks(mints, k = LEARN.blocks) {
  const map = new Map();
  for (const m of mints) if (!map.has(m)) map.set(m, hash31(String(m)) % k);
  return map;
}
// S must be ordered by time. Each window reports the coins and candle counts on each side so tests can check them directly.
export function evalWindows(S, blk, gap) {
  const out = [];
  for (const b of [...new Set(blk.values())].sort((x, y) => x - y)) {
    const mine = S.filter(s => blk.get(s.m) === b);
    if (!mine.length) continue;
    const cut = mine[Math.floor(mine.length * (1 - LEARN.testFrac))].t;
    const test = mine.filter(s => s.t >= cut);
    const train = S.filter(s => blk.get(s.m) !== b && s.t + gap < cut);   // strictly before the test period
    out.push({ b, testStart: cut, trainMaxT: train.length ? train[train.length - 1].t : null,
      test, train, testCoins: new Set(test.map(s => s.m)), trainCoins: new Set(train.map(s => s.m)) });
  }
  return out;
}

export async function fitGate(samples, { pause = null, cost = LEARN.cost, H = LEARN.horizon } = {}) {
  const S = samples.slice().sort((a, b) => a.t - b.t), n = S.length;
  const no = why => ({ ready: false, why, n, stats: null, model: null });
  if (n < 2) return no('No labelled candles yet');
  const mints = [...new Set(S.map(s => s.m))];
  if (mints.length < LEARN.minMintsTrain + LEARN.minMintsTest) return no(`A model needs candles from ${LEARN.minMintsTrain + LEARN.minMintsTest} different coins, held out by coin`);
  const gap = H * 60, blk = coinBlocks(mints, LEARN.blocks), wins = [];
  for (const w of evalWindows(S, blk, gap)) {
    if (w.test.length < LEARN.minSide || w.train.length < LEARN.minSide) continue;
    wins.push(await winFit(w.train, w.test, H, cost, pause));
  }
  if (wins.length < 2) return no('Too few candles to hold out whole coins across at least two periods');
  const c = combine(wins), sdv = LEARN.aucSe(c.aucUp);
  // The evaluation is the honest number; the panel shows it and the gate reads only it. Costs are in the evTop* figures.
  const st = { coins: c.coins, coinsPerWindow: Math.round(c.coins / c.wins), nTest: c.n, nWindows: c.wins, window: 'whole coins held out, ' + c.wins + ' walk-forward periods',
    baseUp: c.baseRateU, baseDown: c.baseRateD, testBaseDown: c.baseRateD, aucUp: c.aucUp, aucDown: c.aucDown, aucUpSd: sdv, aucDownSd: sdv,
    baseUpAuc: c.baseUp, baseDownAuc: c.baseDown, nTopUp: c.topUpN, nTopDown: c.topDownN, evTopUp: c.avgTopUp, evAll: c.rAll, upRate: c.upRate,
    allUpRate: c.allUpRate, avgTopUp: c.avgTopUp, avgTopDown: c.avgTopDown, downCost: cost, topDownLost: c.avgTopDown,
    topDownRate: c.topDownRate, baseDownRate: c.baseRateD, downLift: LEARN.downLift };
  st.useUp = gateSide('up', st); st.useDown = gateSide('down', st);
  st.why = st.useUp || st.useDown ? `Counted on ${c.wins} walk-forward periods (${c.coins} coins, ${c.n} candles).` : 'Did not clear its checks on held-out coins: not counted.';
  // the live model is retrained on every sample with the same rules; the figures above are what decides whether it counts
  const tr = S, K = FEATS.length;
  const mu = new Array(K).fill(0), sd = new Array(K).fill(0);
  for (const s of tr) for (let j = 0; j < K; j++) mu[j] += s.f[j] / tr.length;
  for (const s of tr) for (let j = 0; j < K; j++) sd[j] += (s.f[j] - mu[j]) ** 2 / tr.length;
  for (let j = 0; j < K; j++) sd[j] = Math.sqrt(sd[j]) + 1e-9;
  const X = tr.map(s => s.f.map((v, j) => (v - mu[j]) / sd[j]));
  const wu = await fitLogistic(X, tr.map(s => s.u), { pause }), wd = await fitLogistic(X, tr.map(s => s.d), { pause });
  return { ready: true, why: '', n, stats: st, model: { version: 3, features: FEATS, horizon_min: H, mean: mu, std: sd, up: wu, down: wd, stats: st } };
}

// One side passes only on all of: enough held-out picks, AUC at least 0.55, its lower edge above both chance and the best
// single feature's upper edge, and an economic claim. Thresholds are never loosened to make the learner look active.
//
// The down side needs the top decile of its own picks to hit the stop at least `downLift` times the base rate. A weaker bar
// let pure noise through: the stop distance comes from the last 14 candles' ATR, so on a random walk the "stop hit first"
// label is itself partly predictable from trailing volatility, at an AUC around 0.62 and a lift around 1.27x. Requiring a
// real concentration of stop-outs (not just a slightly better AUC) is what separates that structural artefact from skill.
export function gateSide(side, st) {
  const up = side === 'up', a = up ? st.aucUp : st.aucDown, b = up ? st.baseUpAuc : st.baseDownAuc;
  const sda = LEARN.aucSe(a), sdb = LEARN.aucSe(b), n = up ? st.nTopUp : st.nTopDown;
  if (!(n >= LEARN.minTop)) return false;
  if (!(a >= LEARN.minAuc)) return false;
  if (!(a - 2 * sda > Math.max(0.5, b + 2 * sdb))) return false;   // it must beat chance and the best single feature, with room to spare
  if (up) return st.evTopUp > 0 && st.evTopUp > st.evAll;           // its top picks must earn after costs, and beat the average sample
  return st.topDownRate >= LEARN.downLift * st.baseDownRate;         // its top picks must concentrate stop-outs, not just rank slightly better
}

// Per side: the learner if it passes its gate, else model.json if it passes, else nothing. Output has the shape modelPredict() returns.
export function pickModel(learnP, fileP) {
  const src = learnP || fileP;
  if (!src) return null;
  const up = learnP?.okUp ? learnP : fileP?.okUp ? fileP : null;
  const dn = learnP?.okDown ? learnP : fileP?.okDown ? fileP : null;
  const u = up || src, d = dn || src, o = up || dn || src;
  const who = x => (x === learnP ? 'learner' : 'model.json');
  return { pUp: u.pUp, baseUp: u.baseUp, pDown: d.pDown, baseDown: d.baseDown, tp: o.tp, sl: o.sl, horizon: src.horizon,
    okUp: !!up, okDown: !!dn, src: { up: up ? who(up) : null, down: dn ? who(dn) : null } };
}

// ---------- pumps and mistakes ----------
// Pumps: each one's features, against every sample, by standardised difference (z). Top three by |z|, each with its count
// in the top (or bottom) fifth of samples, against 20% normal. Shown only with at least 30 pumps.
export function pumpExplain(pumps, samples) {
  const n = pumps.length;
  if (n < LEARN.minPumps || !samples.length) return { n, top: null };
  const out = FEATS.map((_, j) => {
    const all = Float64Array.from(samples, s => s.f[j]).sort();
    const mu = mean(all), sdv = sdOf(Array.from(all), mu);
    const z = (mean(pumps.map(p => p.f[j])) - mu) / sdv;
    const hi = qLin(all, 0.8), lo = qLin(all, 0.2);
    const hit = pumps.filter(p => (z >= 0 ? p.f[j] >= hi : p.f[j] <= lo)).length;
    return { name: FEAT_TEXT[j], dir: z >= 0 ? 'higher' : 'lower', hit, n, share: hit / n, z };
  });
  out.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  return { n, top: out.slice(0, 3) };
}

// Mistakes: a BUY the bot showed is a mistake when its candle's label is "stop first" (samples with d = 1).
// Compares the features of failed BUYs with worked ones (target first, u = 1). Shown only with at least 20 of each.
export function mistakeCard(journal, samples) {
  const idx = new Map(samples.map(s => [s.m + ':' + s.t, s]));
  const failed = [], worked = []; let other = 0, pending = 0;
  for (const e of journal) {
    if (e.kind !== 'BUY' || !e.f || e.ft == null) continue;
    const s = idx.get(e.mint + ':' + e.ft);
    if (!s) { pending++; continue; }   // its 10-candle outcome is not labelled yet
    if (s.d) failed.push(e.f); else if (s.u) worked.push(e.f); else other++;   // other: neither barrier was hit in time
  }
  const all = failed.length + worked.length + other;
  const shown = failed.length >= LEARN.minMistakes && worked.length >= LEARN.minMistakes;
  const out = { all, fail: failed.length, pending, rate: all ? failed.length / all : null, shown, top: null };
  if (!shown) return out;
  out.top = FEATS.map((_, j) => {
    const a = failed.map(f => f[j]), b = worked.map(f => f[j]);
    const ma = mean(a), mb = mean(b), both = a.concat(b), sdv = sdOf(both, mean(both));
    return { name: FEAT_TEXT[j], dir: ma >= mb ? 'higher' : 'lower', z: (ma - mb) / sdv };
  }).sort((x, y) => Math.abs(y.z) - Math.abs(x.z)).slice(0, 3);
  return out;
}

// Store learned data without silently losing what is there: on a quota error keep the smaller half of the samples and try once.
// Returns 'saved', 'trimmed' or 'failed', so the caller can tell the panel instead of the write quietly failing.
export async function saveLearned(bag, samples, trim = 0.5) {
  const write = () => chrome.storage.local.set(bag);
  try { await write(); return 'saved'; }
  catch (e) {
    if (!/quota|QUOTA/i.test(e?.message || '') || samples.length < 200) return 'failed';
    bag.learn_samples = samples.slice(-Math.floor(samples.length * trim));
    try { await write(); return 'trimmed'; } catch (e2) { return 'failed'; }
  }
}
