// MintPulse v3 - signal engine.
// Pure functions only (no chrome.*, no fetch), so background.js and test/engine.test.mjs import the same code.
// Advisory only: nothing here trades, signs, or touches Simora.

export const DEF = { v: 5, minLiq: 5000, interval: 1, need: 3, stop: 30, trail: 20, risk: 'penalize', posUsd: 100, flowEvery: 3, timeStop: 10, rugKey: '', sound: true, confirm: 6, buyMore: true, openOn: 'axiom', wallet: '', autopilot: false };
export const THRESH = { 2: 25, 3: 30, 4: 55 };   // score (-100..+100) needed for BUY: Aggressive / Balanced / Cautious
export const HZ = [60, 300, 900];                 // journal follow-up horizons, seconds
// Settings saved before v2.6 (cfg.v below 5) with the old 3-second SELL confirmation move to the new 6-second default.
export const loadCfg = s => {
  const c = { ...DEF, ...s, interval: (s?.v >= 2 && s.interval) || DEF.interval };
  if ((s?.v ?? 0) < 5 && c.confirm === 3) c.confirm = DEF.confirm;
  return c;
};

// ---------- small helpers ----------
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const sum = a => a.reduce((s, x) => s + x, 0);
const mean = a => (a.length ? sum(a) / a.length : 0);
const sd = a => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };
export const usd = n => (n >= 1e6 ? '$' + (n / 1e6).toFixed(2) + 'm' : n >= 1e3 ? '$' + (n / 1e3).toFixed(1) + 'k' : '$' + Math.round(n));
const sg = (x, d = 1) => (x > 0 ? '+' : '') + x.toFixed(d);

// ---------- indicators ----------
export function ema(v, n) {
  if (!v.length) return null;
  const k = 2 / (n + 1); let e = v[0];
  for (let i = 1; i < v.length; i++) e = v[i] * k + e * (1 - k);
  return e;
}
const emaSeries = (v, n) => { const k = 2 / (n + 1); let e = v[0]; return v.map((x, i) => (i ? (e = x * k + e * (1 - k)) : e)); };
export function rsi(c, n = 14) {   // Wilder RSI on closes; null until n+1 closes exist
  if (c.length < n + 1) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= n; l /= n;
  for (let i = n + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; }
  return l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l);
}
export function atr(C, n = 14) {   // C rows: [t,o,h,l,c,v]
  if (C.length < 3) return null;
  const tr = [];
  for (let i = 1; i < C.length; i++) tr.push(Math.max(C[i][2] - C[i][3], Math.abs(C[i][2] - C[i - 1][4]), Math.abs(C[i][3] - C[i - 1][4])));
  return mean(tr.slice(-n));
}

// ---------- candles ----------
// rows: [ts_sec,o,h,l,c,v] oldest first. Minutes with no trades are filled with flat candles.
export function dense(rows) {
  if (!rows.length) return [];
  const by = new Map(rows.map(r => [Math.round(r[0] / 60) * 60, r])), ts = [...by.keys()];
  const t0 = Math.min(...ts), t1 = Math.max(...ts), out = []; let prev = null;
  for (let t = t0; t <= t1; t += 60) {
    const r = by.get(t);
    if (r) { prev = r[4]; out.push([t, r[1], r[2], r[3], r[4], r[5]]); } else out.push([t, prev, prev, prev, prev, 0]);
  }
  return out;
}
// ev: [[tMs, price, usd]] oldest first -> fixed-size bars [tSec,o,h,l,c,v]; empty buckets repeat the last close.
export function bars(ev, sec, now, count) {
  const ms = sec * 1000, end = Math.floor(now / ms), start = end - count + 1, out = [];
  let i = 0, prev = null;
  while (i < ev.length && Math.floor(ev[i][0] / ms) < start) prev = ev[i++][1];
  for (let b = start; b <= end; b++) {
    let o = null, h = -Infinity, l = Infinity, c = null, v = 0;
    while (i < ev.length && Math.floor(ev[i][0] / ms) === b) { const e = ev[i++]; if (o === null) o = e[1]; h = Math.max(h, e[1]); l = Math.min(l, e[1]); c = e[1]; v += e[2] || 0; }
    if (o === null) { if (prev === null) continue; out.push([b * sec, prev, prev, prev, prev, 0]); } else { out.push([b * sec, o, h, l, c, v]); prev = c; }
  }
  return out;
}
export function priceAt(ev, tMs) { for (let i = ev.length - 1; i >= 0; i--) if (ev[i][0] <= tMs) return ev[i][1]; return null; }

// ---------- order flow (from real trades) ----------
// trades: [{id,t(ms),s:'b'|'s',usd,p,w}] oldest first.
export function flow(trades, now, sec) {
  const t0 = now - sec * 1000; let bu = 0, su = 0, nb = 0, ns = 0, maxB = 0, maxS = 0;
  const B = new Set(), S = new Set();
  for (let i = trades.length - 1; i >= 0; i--) {
    const x = trades[i]; if (x.t < t0) break;
    if (x.s === 'b') { bu += x.usd; nb++; B.add(x.w); if (x.usd > maxB) maxB = x.usd; } else { su += x.usd; ns++; S.add(x.w); if (x.usd > maxS) maxS = x.usd; }
  }
  const total = bu + su;
  return { sec, buyUsd: bu, sellUsd: su, nBuy: nb, nSell: ns, buyers: B.size, sellers: S.size, maxBuy: maxB, maxSell: maxS, total, n: nb + ns, imb: total > 0 ? (bu - su) / total : 0 };
}
export function mergeTrades(buf, fresh, now = Date.now()) {   // dedupe by id, keep 20 minutes / 4000 trades, flag missed trades
  const seen = new Set(buf.slice(-600).map(x => x.id)), add = fresh.filter(x => !seen.has(x.id));
  const lastT = buf.length ? buf[buf.length - 1].t : 0;
  const gap = buf.length > 0 && fresh.length >= 290 && Math.min(...fresh.map(x => x.t)) > lastT + 2000;
  return { buf: buf.concat(add).sort((a, b) => a.t - b.t).filter(x => x.t >= now - 20 * 60000).slice(-4000), gap, added: add.length };
}

// ---------- chart forecast model (model.json is trained offline by train.py) ----------
// modelFeats() must stay identical to feats() in train.py. test/parity.py checks that.
export function modelFeats(D) {   // D: dense rows [t,o,h,l,c,v], at least 16
  const w = D.slice(-16), O = w.map(x => x[1]), H = w.map(x => x[2]), L = w.map(x => x[3]), C = w.map(x => x[4]), V = w.map(x => x[5]);
  const c0 = Math.max(C[15], 1e-18), r = k => clamp(c0 / Math.max(C[15 - k], 1e-18) - 1, -0.9, 3);
  const rets = []; for (let i = 1; i < 16; i++) rets.push((C[i] - C[i - 1]) / Math.max(C[i - 1], 1e-18));
  const m = mean(rets), sdv = Math.sqrt(mean(rets.map(x => (x - m) ** 2)));
  const hh = Math.max(...H.slice(1)), ll = Math.min(...L.slice(1)), s3 = mean(V.slice(-3)), s15 = mean(V.slice(1));
  let ih = 1, up = 0, wick = 0;
  for (let i = 1; i < 16; i++) { if (H[i] >= H[ih]) ih = i; if (C[i] > O[i]) up++; }
  for (let i = 13; i < 16; i++) wick += (H[i] - Math.max(O[i], C[i])) / Math.max(H[i] - L[i], 1e-18);
  return [r(1), r(3), r(5), r(15), Math.min(2, sdv), c0 / hh - 1, hh > ll ? (c0 - ll) / (hh - ll) : 0.5, s15 > 0 ? Math.min(10, s3 / s15) : 1,
    up / 15, Math.min(1.5, (Math.max(...H.slice(-5)) - Math.min(...L.slice(-5))) / c0), clamp(c0 / mean(C.slice(1)) - 1, -0.9, 3), wick / 3,
    Math.min(8, Math.log10(1 + sum(V.slice(-5)))), (15 - ih) / 15];
}
export function modelPredict(M, rows) {   // rows: finished 1m candles [ts,o,h,l,c,v], oldest first
  if (!M || M.features?.length !== 14 || !rows.length) return null;
  const D = dense(rows); if (D.length < 16) return null;
  const x = modelFeats(D), z = x.map((v, i) => (v - M.mean[i]) / M.std[i]);
  const p = H => 1 / (1 + Math.exp(-(H.b + H.w.reduce((a, w, i) => a + w * z[i], 0))));
  const s = M.stats || {};
  // version 3 (train.py and the pooled learner): each coin's stop comes from its own ATR and the target is 1.5x the stop
  const v3 = M.version >= 3, sl = v3 ? stopPctAt(D, D.length - 1) : M.sl_pct, tp = v3 ? 1.5 * sl : M.tp_pct;
  const r1 = x => (typeof x === 'number' ? +x.toFixed(1) : x);
  return { pUp: p(M.up), pDown: p(M.down), baseUp: s.baseUp, baseDown: s.baseDown, tp: r1(tp), sl: r1(sl), horizon: M.horizon_min, okUp: !!s.useUp && s.baseUp > 0, okDown: !!s.useDown && s.baseDown > 0 };
}
// Stop distance in percent at candle i of dense rows: 2.5 x the 14-candle ATR%, kept between 8 and 30. Labels and predictions use it.
export function stopPctAt(D, i) {
  const a = atr(D.slice(i - 15, i + 1), 14) || 0, c = Math.max(D[i][4], 1e-18);
  return clamp(2.5 * (a / c) * 100, 8, 30);
}

// ---------- token safety (RugCheck) ----------
export function riskPts(rug, mode) {
  const items = [], flags = [];
  if (!rug) return { pts: 0, items, flags, level: null, rugged: false };
  if (rug.rugged) return { pts: -99, items: [[-99, 'RugCheck marks this token as already rugged']], flags: ['rugged'], level: 'danger', rugged: true };
  if (rug.level === 'danger') items.push([-12, 'RugCheck rates this token Danger']); else if (rug.level === 'warn') items.push([-5, 'RugCheck rates this token Warning']);
  if (rug.mintAuth) { items.push([-6, 'mint authority still active (supply can be inflated)']); flags.push('mint authority active'); }
  if (rug.freezeAuth) { items.push([-8, 'freeze authority still active (wallets can be frozen)']); flags.push('freeze authority active'); }
  const conc = (rug.risks || []).find(r => /holder|concentrat|ownership/i.test(r.name) && (r.level === 'danger' || r.level === 'error'));
  if (conc) { items.push([-6, 'holder concentration: ' + conc.name]); flags.push('concentrated holders'); }
  if ((rug.risks || []).some(r => /copycat/i.test(r.name))) flags.push('copycat of another token');
  for (const r of rug.risks || []) if ((r.level === 'danger' || r.level === 'error') && flags.length < 5 && !flags.includes(r.name.toLowerCase())) flags.push(r.name.toLowerCase());
  const pts = mode === 'penalize' ? Math.max(-25, sum(items.map(i => i[0]))) : 0;
  return { pts, items, flags: [...new Set(flags)].slice(0, 5), level: rug.level, rugged: false };
}

// ---------- the live price series ----------
// The series both evaluate() and the chart-twins window run on: real trades when there are enough of them (with
// their USD volume), else the 1 s DexScreener polls. The open tab's own price display (tape.pageTicks) is the
// fastest source we have; its fresh seconds are appended after the API series, so momentum, trend and the chart
// react at the page's speed instead of the poll speed. DexScreener stays the anchor for liquidity, market cap
// and counts, and a page read far from the API price is treated as a wrong element, not a signal.
export function liveSeries(tape, now, apiPrice) {
  const trades = tape.trades || [];
  let n90 = 0; for (let i = trades.length - 1; i >= 0 && trades[i].t >= now - 90000; i--) n90++;
  const t15 = now - 15 * 60000, Et = trades.filter(x => x.p > 0 && x.t >= t15).map(x => [x.t, x.p, x.usd]);
  const useTr = n90 >= 6 && Et.length >= 6;
  const tickBase = useTr ? Et : (tape.ticks || []).filter(k => k[0] >= t15).map(k => [k[0], k[1], 0]);
  const pgEv = (tape.pageTicks || []).filter(k => k[1] > 0 && k[0] >= t15 && k[0] >= now - 5000).map(k => [k[0], k[1], 0]);
  const lastBase = tickBase.length ? tickBase[tickBase.length - 1][0] : 0;
  let E = pgEv.some(p => p[0] > lastBase) ? tickBase.concat(pgEv.filter(p => p[0] > lastBase)) : tickBase;
  let px = E.length ? E[E.length - 1][1] : apiPrice;
  if (pgEv.length && apiPrice > 0 && (px / apiPrice > 1.4 || px / apiPrice < 0.7)) { E = tickBase; px = E.length ? E[E.length - 1][1] : apiPrice; }
  const pageLive = E.length > 0 && pgEv.some(p => p[0] === E[E.length - 1][0]);
  return { E, px, pageLive, useTr, tickBase };
}

// ---------- the signal ----------
// Six factor groups add points (each group is capped), total is -100..+100:
//   flow  (real trades): who is buying vs selling, in dollars, over 15s / 60s, buyer breadth, whale trades
//   trend: micro (5s bars) and 1m EMAs, 60s momentum, 5m breakouts
//   vol:   volume surge or fade against the last 10 minutes
//   ctx:   chasing a stretched move, thin or draining liquidity, price impact of your position size
//   risk:  RugCheck flags (optional)
//   model: trained chart forecast (only when it beat chance on coins it never saw)
// BUY needs the score threshold AND at least two of flow/trend/vol/model positive AND no dump in progress.
// A non-held SELL is a bearish exit/avoid alert, not a short-entry order; hard rug/liquidity events are immediate.
export function evaluate(tape, d, cfg, now = Date.now()) {
  const G = { flow: 0, trend: 0, vol: 0, ctx: 0, risk: 0, model: 0 }, why = [];
  const LIM = { flow: [-40, 40], trend: [-35, 35], vol: [-10, 10], ctx: [-40, 10], risk: [-25, 0], model: [-12, 12] };
  const thr = THRESH[cfg.need] ?? 40;
  const add = (g, pts, txt) => { pts = Math.round(pts); if (pts) { G[g] += pts; why.push({ g, pts, txt }); } };
  const out = x => ({ signal: 'WAIT', score: 0, groups: G, why, thr, agree: { pos: 0, neg: 0 }, dq: 'thin', ind: {}, flow: { haveFlow: false }, plan: null, chart: null, risk: null, ...x });
  if (!d.price) { why.push({ g: 'ctx', pts: 0, txt: 'No price from DexScreener yet' }); return out({}); }

  const trades = tape.trades || [], liqs = tape.liqs || [];
  const liqHigh = Math.max(d.liq, ...liqs.map(x => x[1]));
  if (liqHigh >= 1000 && d.liq <= liqHigh * 0.75) {   // a hard exit alert, even without a marked holding
    why.unshift({ g: 'ctx', pts: -99, txt: `Liquidity down ${Math.round((1 - d.liq / liqHigh) * 100)}% from its recent high. Possible rug.` });
    return out({ signal: 'SELL', score: -99, hard: true });
  }
  const R = riskPts(tape.rug, cfg.risk);
  if (R.rugged && cfg.risk !== 'off') { why.unshift({ g: 'risk', pts: -99, txt: R.items[0][1] }); return out({ signal: 'SELL', score: -99, hard: true, risk: R }); }

  // price series: real trades when there are enough of them, else the 1 s DexScreener polls (shared with the twins scan)
  const { E, px, pageLive, useTr, tickBase } = liveSeries(tape, now, d.price);
  const norm = d.price / px;   // chart is drawn in DexScreener price units
  const B5 = bars(E, 5, now, 120), c5 = B5.map(b => b[4]), micro = B5.length >= 12;
  const eF = micro ? ema(c5, 6) : null, eS = micro ? ema(c5, 18) : null;
  const r5 = []; for (let i = 1; i < c5.length; i++) if (c5[i - 1] > 0) r5.push((c5[i] / c5[i - 1] - 1) * 100);
  const sd5 = sd(r5.slice(-60));

  const cur = Math.floor(now / 60000) * 60, gt = (tape.candles || []).filter(c => c[0] < cur);
  const C1 = gt.length >= 3 ? dense(gt).concat(bars(E, 60, now, 2).filter(b => b[0] >= cur)) : bars(E, 60, now, 60);
  const cl1 = C1.map(c => c[4]), macro = C1.length >= 16;
  const eF1 = macro ? ema(cl1.slice(-30), 5) : null, eS1 = macro ? ema(cl1.slice(-30), 15) : null;
  const rsi1 = rsi(cl1.slice(-40), 14), atr1 = atr(C1.slice(-16), 14), atrPct = atr1 && px ? (atr1 / px) * 100 : null;
  const mom = s => { const p = priceAt(E, now - s * 1000); return p ? (px / p - 1) * 100 : null; };
  const mom15 = mom(15), mom60 = mom(60), mom300 = mom(300);
  const old = B5.slice(0, -2).slice(-60), hi5 = old.length >= 12 ? Math.max(...old.map(b => b[2])) : null, lo5 = old.length >= 12 ? Math.min(...old.map(b => b[3])) : null;

  const haveFlow = !!tape.tradesAt && now - tape.tradesAt < 30000;
  const f15 = flow(trades, now, 15), f30 = flow(trades, now, 30), f60 = flow(trades, now, 60), f300 = flow(trades, now, 300), f600 = flow(trades, now, 600);
  const ageMin = d.created ? (now - d.created) / 60000 : null;
  const cov = trades.length ? (now - trades[0].t) / 60000 : 0;   // minutes of trades we hold

  // --- flow ---
  if (haveFlow && f60.n >= 5) {
    const k = f60.n / (f60.n + 12);   // thin samples are shrunk toward zero so a handful of trades cannot swing the score
    add('flow', clamp((f60.imb * k) / 0.6, -1, 1) * 26, `60s flow ${sg(f60.imb * 100, 0)}% (${usd(f60.buyUsd)} buys vs ${usd(f60.sellUsd)} sells)`);
    if (f15.n >= 3) {
      const acc = f15.imb - f60.imb;
      if (f15.imb > 0.2 && acc > 0.15) add('flow', 6, 'buying is accelerating (last 15s)');
      else if (f15.imb < -0.2 && acc < -0.15) add('flow', -6, 'selling is accelerating (last 15s)');
    }
    const bs = f60.buyers + f60.sellers;
    if (bs >= 6) add('flow', ((f60.buyers - f60.sellers) / bs) * 8, `${f60.buyers} buyers vs ${f60.sellers} sellers (60s)`);
  } else if (d.buys + d.sells >= 10) {
    const b = d.buys / (d.buys + d.sells);
    add('flow', clamp((b - 0.5) * 2, -1, 1) * 10, `${Math.round(b * 100)}% of 5m trades are buys (DexScreener)`);
  }
  if (haveFlow && d.liq) {
    if (f30.maxSell >= 0.015 * d.liq && f30.maxSell >= 150) add('flow', -12, `whale sell ${usd(f30.maxSell)} (${(f30.maxSell / d.liq * 100).toFixed(1)}% of liquidity) in 30s`);
    else if (f30.maxBuy >= 0.015 * d.liq && f30.maxBuy >= 150) add('flow', 5, `whale buy ${usd(f30.maxBuy)} in 30s`);
  }
  // --- trend ---
  if (micro) add('trend', clamp(((eF / eS - 1) * 100) / Math.max(0.4, 1.5 * sd5), -1, 1) * 10, `short trend ${sg((eF / eS - 1) * 100, 2)}% (30s vs 90s average)`);
  if (macro) add('trend', clamp(((eF1 / eS1 - 1) * 100) / Math.max(1, 1.2 * (atrPct ?? 2)), -1, 1) * 8, `1m trend ${sg((eF1 / eS1 - 1) * 100, 1)}% (5 vs 15 candles)`);
  if (mom60 != null) add('trend', clamp(mom60 / Math.max(1.6, 2 * (atrPct ?? 2)), -1, 1) * 8, `60s move ${sg(mom60)}%`);
  else if (d.ch5 != null) add('trend', clamp(d.ch5 / 10, -1, 1) * 6, `5m change ${sg(d.ch5)}%`);
  if (hi5 != null && px > hi5 * 1.002) add('trend', 9, 'breaking above the 5m high');
  else if (lo5 != null && px < lo5 * 0.998) add('trend', -9, 'breaking below the 5m low');
  if (d.ch1h != null && ageMin != null && ageMin >= 60) add('trend', d.ch1h > 0 ? 3 : d.ch1h < 0 ? -3 : 0, `1h change ${sg(d.ch1h)}%`);
  // --- volume ---
  if (haveFlow && cov >= 4 && f60.n >= 5) {
    const avg = (f600.total - f60.total) / Math.max(1, Math.min(9, cov - 1)), ratio = avg > 0 ? f60.total / avg : null;
    if (ratio != null && ratio >= 2 && f60.imb > 0.1) add('vol', 6, `volume surge ${ratio.toFixed(1)}x on buying`);
    else if (ratio != null && ratio >= 2 && f60.imb < -0.1) add('vol', -6, `volume surge ${ratio.toFixed(1)}x on selling`);
    else if (ratio != null && ratio <= 0.35) add('vol', -4, 'volume fading');
  } else if (d.vol1h > 0) {
    const pace = (d.vol5 * 12) / d.vol1h; add('vol', pace >= 1.5 ? 3 : pace <= 0.5 ? -3 : 0, pace >= 1.5 ? 'volume picking up' : 'volume fading');
  }
  // --- context: don't chase, respect liquidity ---
  // No "price is far above its average" penalty: in a real run that only measures how long the run has lasted.
  // Exhaustion is judged by what the money is doing: a huge run-up, buying fading at the high, or a hot RSI on a slowing move.
  if (mom300 != null && mom300 >= 100) add('ctx', mom300 >= 400 ? -18 : mom300 >= 200 ? -12 : -6, `already up ${mom300.toFixed(0)}% in 5m (late to chase)`);
  const slowing = mom60 != null && mom300 != null && mom60 < 0.5 * (mom300 / 5);   // the last minute moved less than half the 5m average pace
  if (hi5 != null && px >= hi5 * 0.985 && f15.n >= 4 && f60.imb > 0.2 && f15.imb < f60.imb - 0.3) add('ctx', -8, 'buying is fading right at the high');
  if (rsi1 != null && rsi1 >= 85 && slowing) add('ctx', -5, `1m RSI ${rsi1.toFixed(0)} and the move is slowing`);
  if (d.liq < cfg.minLiq) add('ctx', -4, `thin liquidity (${usd(d.liq)})`);
  const l60 = liqs.length ? liqs.filter(x => x[0] <= now - 55000).pop() : null;
  if (l60 && l60[1] > 0 && d.liq <= l60[1] * 0.92) add('ctx', -8, `liquidity draining (${Math.round((1 - d.liq / l60[1]) * 100)}% in 1m)`);
  const impactPct = d.liq ? (200 * cfg.posUsd) / d.liq : null;   // constant-product estimate: half the pool value is the buy side
  if (impactPct != null && impactPct >= 6) add('ctx', -12, `your $${cfg.posUsd} would move the price ~${impactPct.toFixed(1)}% each way`);
  else if (impactPct != null && impactPct >= 3) add('ctx', -5, `your $${cfg.posUsd} would move the price ~${impactPct.toFixed(1)}% each way`);
  // --- dip entry: a real pullback that buyers are stepping back into ---
  // It counts only when the pullback is real for this coin's own volatility (at least max(2%, 1.2x ATR%), at most 15%),
  // the price still holds above the 5m low (a crash to a new low is not a dip), it has stopped falling over the last
  // 15 s, and 15 s order flow shows net buying again. Points stay inside ctx's cap; thresholds are untouched.
  let dip = null;
  const offHi = hi5 != null && hi5 > 0 && lo5 != null ? (1 - px / hi5) * 100 : null;
  const dipMin = Math.max(2, 1.2 * (atrPct ?? 2));
  if (offHi != null && offHi >= dipMin && offHi <= 15 && px >= lo5 * 1.002 && mom15 != null && mom15 >= -1.5 && f15.n >= 3 && f15.imb >= 0.1) {
    add('ctx', 7, `Dip entry: ${offHi.toFixed(1)}% below the 5m high and buyers are stepping back in`);
    dip = offHi;
  }
  // --- risk ---
  if (cfg.risk === 'penalize') for (const [p, t] of R.items) add('risk', p, t);
  // --- model ---
  const M = tape.model;
  if (M?.okUp) { const q = M.pUp / M.baseUp; add('model', q >= 2 ? 12 : q >= 1.5 ? 7 : 0, `model: ${Math.round(M.pUp * 100)}% chance of +${M.tp}% before -${M.sl}% (normal ${Math.round(M.baseUp * 100)}%)`); }
  if (M?.okDown) { const q = M.pDown / M.baseDown; add('model', q >= 2 ? -12 : q >= 1.5 ? -7 : 0, `model: ${Math.round(M.pDown * 100)}% chance of -${M.sl}% before +${M.tp}% (normal ${Math.round(M.baseDown * 100)}%)`); }

  for (const g in G) G[g] = clamp(G[g], ...LIM[g]);
  const score = clamp(sum(Object.values(G)), -100, 100);
  const grp = ['flow', 'trend', 'vol', 'model'], pos = grp.filter(g => G[g] > 0).length, neg = grp.filter(g => G[g] < 0).length;
  const sellAgree = ['flow', 'trend', 'vol'].filter(g => G[g] < 0).length;
  const fresh = !tape.okAt || now - tape.okAt < 6000;
  const selling = (f15.n >= 4 && f15.imb < -0.3) || (mom15 != null && mom15 <= -6);   // a 3% dip in 15 s is ordinary memecoin noise
  const sellingNow = (f15.n >= 4 && f15.imb < -0.2) || (mom15 != null && mom15 <= -3);
  let signal = 'WAIT', gate = null;
  if (score >= thr) {
    if (pos < 2) gate = 'Score is high but only one factor group agrees';
    else if (selling) gate = 'Score is high but sellers are hitting it right now (last 15s)';
    else if (!fresh) gate = 'Score is high but the price feed is stale';
    else signal = 'BUY';
  } else if (score <= -thr) {
    if (sellAgree < 2) gate = 'Bearish score is strong but only one non-model factor group agrees';
    else if (!fresh) gate = 'Bearish score is strong but the price feed is stale';
    else if (sellingNow) signal = 'SELL';
    else { signal = 'WATCH'; gate = 'Bearish setup is strong, but current selling is not confirmed'; }
  }
  const setupThr = Math.max(10, Math.ceil(thr * 0.6));
  if (signal === 'WAIT' && fresh && score >= setupThr && pos >= 2 && !selling) {
    signal = 'WATCH'; gate = `Bullish setup forming; score ${score} is below the BUY threshold ${thr}`;
  } else if (signal === 'WAIT' && fresh && score <= -setupThr && sellAgree >= 2) {
    signal = 'WATCH'; gate = `Bearish setup forming; score ${score} is above the SELL threshold -${thr}`;
  }
  const stopPct = clamp(2.5 * (atrPct ?? 3), 8, cfg.stop);
  const plan = d.mc ? { entryMc: d.mc, stopPct, stopMc: d.mc * (1 - stopPct / 100), tp1Pct: 1.5 * stopPct, tp1Mc: d.mc * (1 + 1.5 * stopPct / 100), tp2Pct: 3 * stopPct, tp2Mc: d.mc * (1 + 3 * stopPct / 100), impactPct } : null;
  why.sort((a, b) => Math.abs(b.pts) - Math.abs(a.pts));
  const dq = haveFlow && macro ? 'full' : haveFlow || macro ? 'partial' : 'thin';
  const n = B5.slice(-90);
  // live: the last 60 s at 1 s resolution, so the panel can show the seconds-level move the 5 s chart smooths away
  const c1s = bars(E, 1, now, 60).map(b => b[4]);
  return out({
    signal, score, thr, gate, agree: { pos, neg, sell: sellAgree }, dq, plan, risk: R,
    ind: { atrPct, rsi1, mom15, mom60, mom300, sd5, src: useTr ? (pageLive ? 'trades+page' : 'trades') : pageLive ? (tickBase.length ? 'ticks+page' : 'page') : 'ticks', impactPct, dip },
    flow: { f15, f30, f60, f300, haveFlow, cov, lag: trades.length ? (now - trades[trades.length - 1].t) / 1000 : null },
    chart: { p: n.map(b => b[4] * norm), f: emaSeries(c5, 6).slice(-90).map(v => v * norm), s: emaSeries(c5, 18).slice(-90).map(v => v * norm),
      live: c1s.map(v => v * norm), liveE: emaSeries(c1s, 10).map(v => v * norm) }
  });
}

// ---------- entry timing: confirmation and hysteresis ----------
// A BUY must survive a short confirmation (Aggressive: none, Balanced: 2 s, Cautious: 3 s) so a one-tick spike cannot flash it.
// Once shown it is kept until the score falls 10 points below the bar or something is wrong (selling right now, stale feed, one factor only).
const BUY_WAIT = { 2: 0, 3: 2, 4: 3 };
export function settleBuy(base, cfg, now, mem = {}) {
  const need = BUY_WAIT[cfg.need] ?? 2;
  if (base.signal === 'BUY') {
    mem.since ??= now;
    const waited = (now - mem.since) / 1000;
    if (mem.on || waited >= need - 0.001) { mem.on = true; return { signal: 'BUY', note: null }; }
    return { signal: 'WAIT', note: `Setup is there: confirming for ${Math.ceil(need - waited)}s more before BUY` };
  }
  if (mem.on && !base.hard && !base.gate && base.score >= base.thr - 10 && base.agree.pos >= 2) return { signal: 'BUY', note: null };
  mem.since = null; mem.on = false;
  return { signal: base.signal, note: null };
}

// ---------- holding mode ----------
// Marking a coin as held turns the signal into exit guidance: HOLD (green), WATCH (amber), SELL (red), BUY MORE (green).
// HARD exits fire at once: liquidity pulled or rugged, a 20% crash in 15 s, a whale dump while price is falling, a stop blown through by 50%.
// SOFT exits (stop loss, break-even stop, trailing stop, bearish score, profit exhaustion, a whale sell with no price damage) must last
// `confirm` seconds and are held back while buyers are absorbing the selling right now. That stops a one-second wick, or a 60 s flow
// reading that has not caught up with a recovery, from selling the bottom of a shakeout.
// If a SELL fires and price then pumps while buyers return, the signal becomes BUY MORE (setting): that exit was a shakeout.
// The trailing stop is 3x the 1m ATR, never tighter than 8% or looser than your setting.
// `mem` is a plain object the caller keeps between ticks (confirmation timer, where the last SELL fired).
export const mcFmt = n => (n >= 1e6 ? '$' + (n / 1e6).toFixed(2) + 'm' : n >= 1e3 ? '$' + (n / 1e3).toFixed(1) + 'k' : '$' + Math.round(n));
export function holdEval(base, d, hold, peakPrev, cfg, now = Date.now(), mem = {}) {
  const mc = d.mc || 0, entry = hold.entryMc || null, peak = Math.max(peakPrev || 0, entry || 0, mc);
  const pnl = entry && mc ? (mc / entry - 1) * 100 : null, peakPnl = entry && peak ? (peak / entry - 1) * 100 : null;
  const fromPeak = peak && mc ? (1 - mc / peak) * 100 : 0;
  const trail = base.ind?.atrPct ? clamp(3 * base.ind.atrPct, 8, cfg.trail) : cfg.trail;
  const heldMin = hold.since ? (now - hold.since) / 60000 : null;
  const exitImp = d.liq ? (200 * cfg.posUsd) / d.liq : null;
  const trailOn = !entry || peak >= entry * 1.15, beOn = !!entry && peakPnl >= 25;
  const toPx = x => (x && mc && d.price ? (x * d.price) / mc : null);
  const lv = { stop: entry ? entry * (1 - cfg.stop / 100) : null, trail: trailOn && peak ? peak * (1 - trail / 100) : null, be: beOn ? entry : null };
  const levels = { mc: lv, px: { stop: toPx(lv.stop), trail: toPx(lv.trail), be: toPx(lv.be), entry: toPx(entry) }, trailPct: trail };
  const f = base.flow || {}, ind = base.ind || {}, mom15 = ind.mom15 ?? null;
  const pl = !mc ? 'No market cap data from DexScreener' : entry ? `P/L ${pnl >= 0 ? '+' : ''}${pnl.toFixed(0)}% (${(mc / entry).toFixed(2)}x) from ${mcFmt(entry)}` : 'Add your buy market cap for P/L and stops';
  const info = { entry, pnl, mult: pnl === null ? null : mc / entry, peak, fromPeak, trail, heldMin, exitImp, net: pnl === null || exitImp === null ? null : pnl - exitImp };
  const out = (signal, reasons) => ({ signal, reasons: [pl, ...reasons], levels, hold: info });

  const hard = [], soft = [], watch = [];
  const whale = !!(f.haveFlow && d.liq && f.f30 && f.f30.maxSell >= 0.03 * d.liq && f.f30.maxSell >= 300);
  const whaleTxt = whale ? `${usd(f.f30.maxSell)} sell (${(f.f30.maxSell / d.liq * 100).toFixed(1)}% of liquidity)` : '';
  if (base.hard) hard.push(base.why[0].txt);
  if (mom15 != null && mom15 <= -20) hard.push(`Crash: price down ${Math.abs(mom15).toFixed(0)}% in 15 seconds`);
  if (pnl !== null && pnl <= -cfg.stop * 1.5) hard.push(`Stop loss blown through: down ${Math.abs(pnl).toFixed(0)}% from entry`);
  if (whale && mom15 != null && mom15 <= -6) hard.push(`Whale dump: ${whaleTxt} and price is falling`);
  else if (whale) soft.push(`Whale sell: ${whaleTxt}`);
  if (pnl !== null && pnl <= -cfg.stop && pnl > -cfg.stop * 1.5) soft.push(`Stop loss hit: down ${Math.abs(pnl).toFixed(0)}% from entry`);
  if (beOn && pnl !== null && pnl <= 1) soft.push(`Break-even stop: it ran +${peakPnl.toFixed(0)}% and is back at your entry`);
  if (trailOn && fromPeak >= trail) soft.push(`Trailing stop: ${fromPeak.toFixed(0)}% below the ${mcFmt(peak)} peak (limit ${trail.toFixed(0)}%)`);
  if (!base.hard && base.score <= -30) soft.push(`Chart and order flow turned bearish (score ${base.score})`);
  if (pnl !== null && pnl >= 40 && base.score <= -10 && f.haveFlow && f.f60.imb < -0.15) soft.push('Profit exhaustion: sellers took over after a run');
  const recovering = !!(f.haveFlow && f.f15 && f.f15.n >= 4 && f.f15.imb >= 0.2 && mom15 != null && mom15 >= 1);   // buyers are stepping in right now

  let res;
  if (hard.length) { mem.softSince = null; res = out('SELL', hard); }
  else if (soft.length) {
    const deep = pnl !== null && pnl <= -cfg.stop * 1.25;   // far past the stop: no more benefit of the doubt
    if (recovering && !deep) { mem.softSince = null; res = out('WATCH', [...soft, 'Held back from SELL: buyers are absorbing the selling (last 15s)']); }
    else {
      mem.softSince ??= now;
      const left = cfg.confirm - (now - mem.softSince) / 1000;
      res = left <= 0.001 ? out('SELL', soft) : out('WATCH', [...soft, `Confirming the exit: ${Math.ceil(left)}s more before SELL`]);
    }
  } else {
    mem.softSince = null;
    if (!base.hard && base.score <= -5) watch.push(`Momentum fading (score ${base.score})`);
    if (f.haveFlow && f.f60.n >= 5 && f.f60.imb < -0.2) watch.push(`Sellers lead the last 60s (${Math.round(f.f60.imb * 100)}% net)`);
    if (fromPeak >= trail / 2 && fromPeak < trail) watch.push(`${fromPeak.toFixed(0)}% below the ${mcFmt(peak)} peak (trail ${trail.toFixed(0)}%)`);
    if (pnl !== null) { const m = mc / entry, z = [20, 10, 5, 3, 2].find(x => m >= x); if (z) watch.push(`Take-profit zone at ${m.toFixed(1)}x. ${z === 2 ? 'Selling half now recovers your cost.' : 'Consider scaling out.'}`); }
    if (heldMin != null && heldMin >= cfg.timeStop && pnl !== null && Math.abs(pnl) < 5 && base.score < 15) watch.push(`Held ${Math.round(heldMin)} min with no move: momentum never arrived`);
    res = watch.length ? out('WATCH', watch) : out('HOLD', [`Score ${sg(base.score, 0)}: no exit signal`]);
  }

  // Remember where SELL fired. If price then pumps with buyers behind it, that exit was a shakeout: say BUY MORE.
  if (res.signal === 'SELL' && mem.lastSig !== 'SELL') { mem.sell = { t: now, px: d.price, mc, hard: hard.length > 0 }; mem.addOn = false; }
  if (mem.sell && res.signal !== 'SELL') {
    const s = mem.sell, age = (now - s.t) / 1000, up = s.px > 0 ? (d.price / s.px - 1) * 100 : 0, need = Math.max(5, 1.5 * (ind.atrPct || 0));
    const buyers = !!(f.haveFlow && f.f15 && f.f15.n >= 3 && f.f15.imb >= 0.15) || base.score >= 15;
    const on = mem.addOn ? up >= need / 2 : up >= need && buyers && (mom15 == null || mom15 > -3);
    if (cfg.buyMore && !s.hard && age <= 300 && on && !base.hard) {
      mem.addOn = true;
      res = out('BUY MORE', [`Price is +${up.toFixed(0)}% above where SELL fired ${Math.round(age)}s ago while buyers returned: that exit was a shakeout`]);
    } else if (age > 300 || mem.addOn) { mem.sell = null; mem.addOn = false; }
  }
  mem.lastSig = res.signal;
  return res;
}

// ---------- signal journal: how did past signals actually do? ----------
export function jAdd(list, e) { list.push({ ...e, r: {} }); while (list.length > 300) list.shift(); }
export function jDue(list, now) {   // [entry, horizon] pairs that are due and not recorded yet
  const o = []; for (const e of list) for (const h of HZ) if (e.r[h] === undefined && now - e.t >= h * 1000) o.push([e, h]); return o;
}
export function trackAfter(e, px, now) {   // follow a SELL for 60 s: highest % reached, and % at +10 s, +30 s, +60 s
  const a = (e.after ??= { hi: 0, p10: null, p30: null, p60: null, done: false });
  if (a.done || !e.price || !px) return;
  const age = (now - e.t) / 1000, chg = (px / e.price - 1) * 100;
  a.hi = Math.max(a.hi, chg);
  if (age >= 10 && a.p10 === null) a.p10 = chg;
  if (age >= 30 && a.p30 === null) a.p30 = chg;
  if (age >= 60 && a.p60 === null) { a.p60 = chg; a.done = true; }
}
export function jResolve(e, h, price, now) {   // record % change since the signal; too-late checks are stored as unknown
  e.r[h] = now - e.t > h * 1000 + 120000 || !price || !e.price ? null : (price / e.price - 1) * 100;
}
const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
export function jStats(list, kind) {
  // BUY results are net of the round-trip cost: 2% plus 2x the price impact of your position when the signal fired (e.imp)
  const at = h => list.filter(e => e.kind === kind && typeof e.r[h] === 'number').map(e => e.r[h] - (kind === 'BUY' ? 2 + 2 * (e.imp || 0) : 0));
  const a1 = at(60), a5 = at(300), a15 = at(900);
  const rate = (a, f) => (a.length ? a.filter(f).length / a.length : null);
  const af = list.filter(e => e.kind === kind && e.after?.done);   // SELLs followed for 60 s
  return { nAfter: af.length, rev5: af.length ? af.filter(e => e.after.hi >= 5).length / af.length : null, n: a5.length, n1: a1.length, n15: a15.length, avg5: a5.length ? mean(a5) : null, med5: med(a5), up1: rate(a1, x => x > 0), up5: rate(a5, x => x > 0), up15: rate(a15, x => x > 0), down5: rate(a5, x => x < 0), avg15: a15.length ? mean(a15) : null };
}

// ---------- paper autopilot: the extension's own paper book ----------
// Opt-in. On a BUY with no position on the coin, a paper position opens at the current market cap and the hold
// system runs the exits. On a confirmed SELL of a paper position, the trade is booked with net P/L and the hold
// is freed. Paper only: nothing here places an order, touches a wallet, or clicks anything — including Simora,
// whose panel sits on a live trading page where a stray click could hit a real order button.
export const PAPER_COOLDOWN_MS = 10 * 60000, PAPER_CAP = 200;
export function paperShouldOpen(mint, book, hold, sig, cfg, now) {
  if (!cfg.autopilot || sig !== 'BUY' || hold) return false;
  if (book.some(t => t.close == null)) return false;                                    // one open paper trade at a time
  return !book.some(t => t.mint === mint && t.close != null && now - t.close < PAPER_COOLDOWN_MS);
}
export function paperRecordOpen(book, { mint, sym, entryMc, sizeUsd, why }, now) {
  book.push({ mint, sym, t: now, entryMc, sizeUsd, why: why || '', close: null, exitMc: null, pnl: null, net: null });
  if (book.length > PAPER_CAP) book.shift();   // the open trade is always the newest, so the oldest is closed
  return book[book.length - 1];
}
export function paperClose(book, mint, exitMc, exitImp, now, fallback = {}) {
  let t = book.find(x => x.mint === mint && x.close == null);
  if (!t && !(exitMc > 0)) return null;
  if (!t) {   // an orphan paper hold (no book entry): book it from the hold's own record, so the exit is still recorded
    const entryMc = +fallback.entryMc || 0, since = +fallback.since || now;
    if (!(entryMc > 0) || book.some(x => x.mint === mint && x.close != null && x.t === since)) return null;   // this hold was already booked (a second pass) — never twice
    t = { mint, sym: fallback.sym || '?', t: since, entryMc, sizeUsd: +fallback.sizeUsd || null, why: 'opened outside the book', close: null, exitMc: null, pnl: null, net: null };
    book.push(t);
  }
  t.close = now; t.exitMc = exitMc;
  t.pnl = (exitMc / t.entryMc - 1) * 100;
  t.net = t.pnl - (exitImp || 0);
  return t;
}
export function paperStats(book) {
  const closed = book.filter(t => t.close != null);
  const n = closed.length, wins = closed.filter(t => t.net > 0).length;
  return { n, open: book.length - n, winRate: n ? wins / n : null, avgNet: n ? mean(closed.map(t => t.net)) : null, totalNet: n ? sum(closed.map(t => t.net)) : null };
}

// ---------- chart twins: what happened to the closest historical chart moments ----------
// A k-nearest-neighbour scan over the pooled learner's labelled candles: the current chart's 14 features against
// every stored moment, standardized by the fitted model's spread (or the pool's own when no model is fitted).
// Informational only — it is deliberately not counted in the score; the gated learner remains the only
// chart-history input there. The samples come from coins the user opened, so they are a biased pool.
export const TWINS_K = 40, TWINS_MIN = 40, TWINS_LEAN = 0.15;
export function chartTwins(f, samples, std = null) {
  if (!Array.isArray(f) || f.length !== 14) return null;
  const pool = samples.filter(s => Array.isArray(s.f) && s.f.length === 14);
  if (pool.length < TWINS_MIN) return null;
  let sd = Array.isArray(std) && std.length === 14 ? std.slice() : null;
  if (!sd) {
    const m = new Array(14).fill(0);
    for (const s of pool) for (let i = 0; i < 14; i++) m[i] += s.f[i];
    for (let i = 0; i < 14; i++) m[i] /= pool.length;
    sd = new Array(14).fill(0);
    for (const s of pool) for (let i = 0; i < 14; i++) sd[i] += (s.f[i] - m[i]) ** 2;
    for (let i = 0; i < 14; i++) sd[i] = Math.max(Math.sqrt(sd[i] / pool.length), 1e-6);
  } else for (let i = 0; i < 14; i++) if (!(sd[i] > 1e-9)) sd[i] = 1e-6;
  const d = s => { let e = 0; for (let i = 0; i < 14; i++) { const z = (f[i] - s.f[i]) / sd[i]; e += z * z; } return e; };
  const near = pool.map(s => [d(s), s]).sort((a, b) => a[0] - b[0]).slice(0, TWINS_K);
  const up = near.filter(([, s]) => s.u === 1).length, down = near.filter(([, s]) => s.d === 1).length, pump = near.filter(([, s]) => s.p === 1).length;
  const diff = up - down, n = near.length;
  return { n, up, down, pump, coins: new Set(near.map(([, s]) => s.m)).size,
    lean: n < 20 ? 'too few' : diff >= TWINS_LEAN * n ? 'bullish' : diff <= -TWINS_LEAN * n ? 'bearish' : 'mixed' };
}
