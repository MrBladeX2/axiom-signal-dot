// Axiom Signal Dot v2.2 - pooled learner, pump explanations and mistake review.
// Pure functions only (no chrome.*, no fetch): background.js and test/learn.test.mjs import the same code.
// Price and volume only. What it finds are associations, not causes.
import { dense, modelFeats, stopPctAt } from './engine.js';

export const LEARN = { cap: 20000, pumpCap: 300, minNew: 100, refitMs: 300000, flushMs: 60000, horizon: 10, cost: 0.02, pumpPct: 1.3,
  minPumps: 30, minMistakes: 20, minAuc: 0.55, minTop: 50, minSide: 300, fitIters: 500, fitLr: 0.5, fitL2: 1e-2 };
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

// Samples and pump events for one coin's closed 1m candles. Only candles after doneTo are labelled, and the pump run state
// carries over, so appending later candles gives the same result as one full pass.
// A pump event is the first candle of a run of pump windows; its features are those of the candle before it (no look-ahead).
export function labelCoin(mint, rows, { doneTo = 0, prevPump = false } = {}) {
  const D = dense(rows), H = LEARN.horizon, samples = [], pumps = [];
  let pp = prevPump, last = doneTo;
  for (let i = 15; i + H < D.length; i++) {
    const t = D[i][0];
    if (t <= doneTo) continue;
    const lb = labelAt(D, i, H);
    if (lb.p && !pp) pumps.push({ m: mint, t, f: modelFeats(D.slice(0, i + 1)).map(rnd) });   // features at the last candle before the run (no look-ahead)
    pp = !!lb.p; last = t;
    let vol = 0; for (let j = i - 4; j <= i; j++) vol += D[j][5];
    if (vol > 0) samples.push({ m: mint, t, f: modelFeats(D.slice(0, i + 1)).map(rnd), u: lb.u, d: lb.d, p: lb.p, r: lb.r });
  }
  return { samples, pumps, doneTo: last, prevPump: pp };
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

// ---------- fit and gate (same logistic update and checks as train.py) ----------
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

// Time-ordered split over all coins: the first 70% of time trains and the last 30% tests. Training stops 10 candles before
// the cut, so no training label reaches into the test period. A side passes only if AUC >= 0.55 and its top-10% test picks clear the bar.
export async function fitGate(samples, { pause = null, cost = LEARN.cost, H = LEARN.horizon } = {}) {
  const S = samples.slice().sort((a, b) => a.t - b.t), n = S.length, K = FEATS.length;
  const no = why => ({ ready: false, why, n, stats: null, model: null });
  if (n < 2) return no('No labelled candles yet');
  const t0 = S[0].t, t1 = S[n - 1].t, cut = t0 + 0.7 * (t1 - t0), gap = H * 60;
  const tr = S.filter(s => s.t < cut - gap), te = S.filter(s => s.t >= cut);
  if (tr.length < LEARN.minSide || te.length < LEARN.minSide) return no('Too few candles on one side of the time split');
  const mu = new Array(K).fill(0), sd = new Array(K).fill(0);
  for (const s of tr) for (let j = 0; j < K; j++) mu[j] += s.f[j] / tr.length;
  for (const s of tr) for (let j = 0; j < K; j++) sd[j] += (s.f[j] - mu[j]) ** 2 / tr.length;
  for (let j = 0; j < K; j++) sd[j] = Math.sqrt(sd[j]) + 1e-9;
  const Z = rows => rows.map(s => s.f.map((v, j) => (v - mu[j]) / sd[j]));
  const Xtr = Z(tr), Xte = Z(te);
  const wu = await fitLogistic(Xtr, tr.map(s => s.u), { pause }), wd = await fitLogistic(Xtr, tr.map(s => s.d), { pause });
  const score = w => Xte.map(x => 1 / (1 + Math.exp(-(w.b + w.w.reduce((a, v, j) => a + v * x[j], 0)))));
  const pU = score(wu), pD = score(wd);
  const topOf = p => { const q = qLin([...p].sort((a, b) => a - b), 0.9); return p.map(v => v >= q); };
  const pick = (vals, m) => vals.filter((_, i) => m[i]);
  const tU = topOf(pU), tD = topOf(pD);
  const yU = te.map(s => s.u), yD = te.map(s => s.d), retC = te.map(s => s.r - cost);
  const aucUp = auc(pU, yU), aucDown = auc(pD, yD);
  const evTopUp = mean(pick(retC, tU)), evAll = mean(retC);
  const baseDown = mean(yD), topDown = mean(pick(yD, tD));
  const stats = { coins: new Set(S.map(s => s.m)).size, nTrain: tr.length, nTest: te.length, baseUp: mean(tr.map(s => s.u)), baseDown: mean(tr.map(s => s.d)),
    testBaseDown: baseDown, aucUp, aucDown, nTopUp: pick(yU, tU).length, nTopDown: pick(yD, tD).length, evTopUp, evAll, topDown };
  stats.useUp = aucUp >= LEARN.minAuc && stats.nTopUp >= LEARN.minTop && evTopUp > 0 && evTopUp > evAll;
  stats.useDown = aucDown >= LEARN.minAuc && stats.nTopDown >= LEARN.minTop && topDown >= 1.25 * baseDown;
  return { ready: true, why: '', n, stats, model: { version: 3, features: FEATS, horizon_min: H, mean: mu, std: sd, up: wu, down: wd, stats } };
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
