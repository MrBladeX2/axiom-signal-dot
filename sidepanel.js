// MintPulse v3 - side panel (the display). Renders whatever state the background worker sends.
import { loadCfg, usd, mcFmt, paperStats } from './engine.js';
import { OPEN, SITES, B58 } from './sites.js';
import { LEARN } from './learn.js';

const $ = id => document.getElementById(id);
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const kv = (k, v, cls) => { const r = el('div', 'kv'); r.append(el('span', '', k), el('span', cls || '', v)); return r; };
let state = { status: 'nocoin' }, cfg = loadCfg({}), lastKey = null, lastPx = null, audio;

const price = p => '$' + (p < 0.01 ? p.toPrecision(3) : p.toFixed(4));
const pct = v => (v > 0 ? '+' : '') + Number(v).toFixed(2) + '%';
const age = m => (m < 60 ? Math.round(m) + 'm' : m < 2880 ? (m / 60).toFixed(1) + 'h' : Math.round(m / 1440) + 'd');
function setPct(el_, v) { el_.textContent = v == null ? '-' : pct(v); el_.className = v > 0 ? 'pos' : v < 0 ? 'neg' : ''; }

function pip(id, h, freshMs, label) {
  const e = $(id);
  if (!h || !h.okAt) { e.className = h?.err ? 'bad' : ''; e.title = `${label}: no data yet${h?.err ? ' (' + h.err + ')' : ''}`; return; }
  const a = Date.now() - h.okAt, bad = h.wait > 0 || (h.err && a > freshMs);
  e.className = bad ? 'bad' : a <= freshMs ? (h.lat > 1500 ? 'slow' : 'ok') : 'slow';
  e.title = `${label}: ${h.lat ?? '?'} ms, updated ${Math.round(a / 1000)}s ago${h.wait ? `, paused ${Math.round(h.wait / 1000)}s` : ''}${h.err ? ` (${h.err})` : ''}`;
}

function render() {
  const s = state, d = s.data, colors = { BUY: 'green', SELL: 'red', WAIT: 'amber', HOLD: 'green', WATCH: 'amber', 'BUY MORE': 'green' };
  let cls = 'gray', label = '--', sub = 'Waiting for a coin';
  if (s.status === 'loading') sub = 'Loading market data...';
  else if (s.status === 'nodata') sub = 'No market data for this address';
  else if (s.signal) {
    cls = colors[s.signal]; label = s.signal;
    const context = s.signal === 'SELL' ? 'Bearish exit/avoid signal. ' : s.signal === 'WATCH' ? (s.score < 0 ? 'Bearish setup forming. ' : 'Bullish setup forming. ') : '';
    const bearish = s.score < 0, agreeing = bearish ? (s.agree?.sell ?? s.agree?.neg) : s.agree?.pos;
    const groupCount = bearish ? 3 : 4;
    sub = s.hold ? (s.hold.pnl != null ? `P/L ${pct(s.hold.pnl)} (${s.hold.mult.toFixed(2)}x). Score ${s.score > 0 ? '+' : ''}${s.score}.` : 'Holding. Add your buy market cap for P/L.')
      : `${context}Score ${s.score > 0 ? '+' : ''}${s.score}. ${agreeing ?? 0} of ${groupCount} factor groups agree.${s.dq && s.dq !== 'full' ? ` Data: ${s.dq}.` : ''}`;
  }
  $('dot').className = cls + (label === 'BUY MORE' ? ' add' : '') + (s.status === 'stale' || s.status === 'ratelimited' ? ' stale' : '');
  $('label').textContent = label; $('sub').textContent = sub;
  $('sym').textContent = d ? d.symbol : 'No coin';
  $('meta').textContent = d ? `${d.ageMin != null ? age(d.ageMin) + ' old' : 'age unknown'}${d.dex ? ' on ' + d.dex : ''}` : 'Open a coin on Axiom, GMGN or Terminal';
  const msg = s.paused ? 'Paused: open Axiom, GMGN or Terminal to resume.'
    : s.status === 'ok' && s.pageOnly ? 'The APIs have not indexed this pair yet. The chart and momentum run on your terminal\'s own price; flow, liquidity, market cap and the forecast wait for the indexers. Signals stay WAIT/WATCH until then.'
    : s.status === 'ratelimited' ? 'Rate limited. Retrying shortly. Data may be stale.'
    : s.status === 'stale' ? 'Data stale. Could not reach DexScreener.'
    : s.status === 'ok' && s.priceAge > 30 ? `Price unchanged for ${Math.round(s.priceAge)}s. The coin may be quiet or the feed lagging.` : '';
  $('status').textContent = msg; $('status').hidden = !msg;
  // Header tags: DIP when a confirmed dip entry is on, LIVE/LAG from how old the newest trade and price actually are.
  const dip = s.ind?.dip;
  $('dipTag').hidden = dip == null;
  if (dip != null) $('dipTag').title = `${dip.toFixed(1)}% below the 5m high, buyers stepping back in`;
  const lag = s.flow?.lag, pxAge = s.priceAge ?? null, usesPage = /page/.test(s.ind?.src || '');
  const quiet = usesPage && s.pageAge != null ? Math.max(0, s.pageAge) : Math.max(lag ?? 0, pxAge ?? 0);
  const liveOk = s.status === 'ok' && quiet < 15;
  const lt = $('liveTag');
  lt.hidden = s.status !== 'ok';
  lt.textContent = liveOk ? 'LIVE' : s.status === 'ok' ? `LAG ${Math.round(quiet)}s` : '';
  lt.className = 'tag' + (liveOk ? ' live' : '');
  lt.title = liveOk ? (usesPage ? 'The live price is read from this tab and is under 15s old' : 'Newest trade and price are both under 15s old')
    : 'Trades or price are this old: wait before trusting a seconds-level read';
  renderQuality(s);
  pip('pDex', s.health?.dex, 8000, 'DexScreener price'); pip('pGt', s.health?.gt, 20000, 'GeckoTerminal trades'); pip('pRug', s.health?.rug, 400000, 'RugCheck');

  gauge(s); renderWhy(s); renderPlan(s); drawChart(s); drawLive(s); renderFlow(s); renderRisk(s); renderJournal(s); renderTwins(s); syncHold(); paintHold(); alertOn(s);

  $('mc').textContent = d && d.mc ? mcFmt(d.mc) + (d.mcFromFDV ? ' ≈FDV' : '') : '-';
  $('mc').title = d?.mcFromFDV ? 'DexScreener only publishes FDV (total supply × price) for this token. The real market cap, which counts only the coins actually circulating, is lower. Stops and targets are percentages, so they are unaffected.' : '';
  const hd = s.hold, ok = hd && hd.pnl != null;
  $('pnl').textContent = ok ? `${pct(hd.pnl)} (${hd.mult.toFixed(2)}x)` : '-'; $('pnl').className = ok ? (hd.pnl >= 0 ? 'pos' : 'neg') : '';
  const m = s.model;
  $('fc').textContent = m ? `${Math.round(m.pUp * 100)}% up / ${Math.round(m.pDown * 100)}% down` : '-';
  $('fc').title = m ? `Chance of +${m.tp}% before -${m.sl}% within ${m.horizon} min. Normal: up ${Math.round(m.baseUp * 100)}%, down ${Math.round(m.baseDown * 100)}%. ${m.okUp || m.okDown ? 'Counted in the score, from ' + [...new Set([m.src?.up, m.src?.down].filter(Boolean))].join(' and ') + '.' : 'Did not beat chance in testing, so it is not counted.'}` : 'No model yet: the learner has not passed its tests and there is no model.json. A coin needs 16 minutes of chart. See the README.';
  const pxNow = d ? d.price : null;
  $('price').textContent = pxNow != null ? price(pxNow) : '-';
  if (pxNow != null && pxNow !== lastPx) { const pc = $('price'); pc.classList.remove('tick'); void pc.offsetWidth; if (lastPx != null) pc.classList.add('tick'); lastPx = pxNow; }
  $('liq').textContent = d ? usd(d.liq) : '-';
  $('age').textContent = d && d.ageMin != null ? age(d.ageMin) : '-'; $('vol5').textContent = d ? usd(d.vol5) : '-';
  $('ratio').textContent = d ? `${d.buys} / ${d.sells} (${Math.round(d.buyRatio * 100)}% buys)` : '-';
  setPct($('ch5'), d ? d.ch5 : null); setPct($('ch1h'), d ? d.ch1h : null);
  tickAge();
}
function tickAge() { $('upd').textContent = state.updated ? `Updated ${Math.max(0, Math.round((Date.now() - state.updated) / 1000))}s ago` : 'Not updated yet'; }

function gauge(s) {
  const has = s.status !== 'nocoin' && s.signal && s.score != null; $('gauge').hidden = !has; if (!has) return;
  const sc = Math.max(-100, Math.min(100, s.score)), f = $('gfill');
  f.style.left = (sc >= 0 ? 50 : 50 + sc / 2) + '%'; f.style.width = Math.abs(sc) / 2 + '%'; f.className = sc >= 0 ? 'pos' : 'neg';
  $('gthr').style.left = 50 + (s.thr || 40) / 2 + '%';
  $('gsell').style.left = 50 - (s.hold ? 30 : (s.thr || 40)) / 2 + '%';
  $('gsell').title = s.hold ? 'Score that triggers SELL while holding' : 'Score threshold for a bearish SELL signal';
  $('gsell').hidden = false;
  $('gscore').textContent = (sc > 0 ? '+' : '') + sc;
}
function renderWhy(s) {
  const ul = $('why'); ul.replaceChildren();
  for (const r of s.reasons || []) {
    const li = el('li', r.warn ? 'warn' : r.pts ? '' : 'note');
    if (r.pts) li.append(el('b', r.pts > 0 ? 'pos' : 'neg', (r.pts > 0 ? '+' : '') + r.pts));
    li.append(el('span', '', r.txt)); ul.append(li);
  }
}
function renderPlan(s) {
  const c = $('plan'), p = s.plan, d = s.data; c.replaceChildren();
  const show = s.status === 'ok' && d && (s.hold || (p && s.score >= 15)); c.hidden = !show; if (!show) return;
  if (s.hold) {
    const L = s.levels?.mc || {}, h = s.hold;
    c.append(el('p', '', 'Your exit levels'));
    if (L.stop) c.append(kv('Stop loss', `${mcFmt(L.stop)} market cap`, 'neg'));
    if (L.trail) c.append(kv(`Trailing stop (${h.trail.toFixed(0)}% below peak)`, `${mcFmt(L.trail)}`, 'neg'));
    if (L.be) c.append(kv('Break-even stop (active)', mcFmt(L.be)));
    if (h.exitImp != null) c.append(kv(`Selling $${cfg.posUsd} moves price about`, `${h.exitImp.toFixed(1)}%${h.net != null ? `, net P/L ${pct(h.net)}` : ''}`));
  } else {
    c.append(el('p', '', s.signal === 'BUY' ? 'If you buy now' : 'Plan if it triggers'));
    c.append(kv('Entry', mcFmt(p.entryMc)), kv(`Stop (-${p.stopPct.toFixed(0)}%)`, mcFmt(p.stopMc), 'neg'));
    c.append(kv(`Target 1 (+${p.tp1Pct.toFixed(0)}%)`, mcFmt(p.tp1Mc), 'pos'), kv(`Target 2 (+${p.tp2Pct.toFixed(0)}%)`, mcFmt(p.tp2Mc), 'pos'));
    if (p.impactPct != null) c.append(kv(`Your $${cfg.posUsd} moves price about`, p.impactPct.toFixed(1) + '% each way'));
  }
}
function drawChart(s) {
  const svg = $('chart'), c = s.chart;
  if (!c || c.p.length < 6) { svg.style.display = 'none'; return; }
  svg.style.display = 'block';
  const lv = s.levels?.px || {}; let lo = Math.min(...c.p, ...c.f, ...c.s), hi = Math.max(...c.p, ...c.f, ...c.s);
  const shown = ['entry', 'stop', 'trail', 'be'].filter(k => lv[k] > 0 && lv[k] >= lo * 0.6 && lv[k] <= hi * 1.4);
  for (const k of shown) { lo = Math.min(lo, lv[k]); hi = Math.max(hi, lv[k]); }
  if (!(hi - lo > hi * 1e-6)) { const m = hi * 0.01 || 1e-12; lo -= m; hi += m; }   // a flat chart (quiet coin) is drawn centred, not on the floor
  const r = hi - lo, X = i => (i / (c.p.length - 1)) * 300, Y = v => 90 - ((v - lo) / r) * 82;
  const mk = (tag, a) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in a) e.setAttribute(k, a[k]); return e; };
  svg.replaceChildren();
  for (const k of shown) svg.append(mk('line', { class: 'l-' + k, x1: 0, x2: 300, y1: Y(lv[k]).toFixed(1), y2: Y(lv[k]).toFixed(1) }));
  for (const [cl, arr] of [['es', c.s], ['ef', c.f], ['px', c.p]]) svg.append(mk('polyline', { class: cl, points: arr.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(' ') }));
}
function drawLive(s) {
  const w = $('liveWrap'), svg = $('chartLive'), c = s.chart;
  if (!c || !c.live || c.live.length < 6) { w.hidden = true; return; }
  w.hidden = false;
  let lo = Math.min(...c.live, ...c.liveE), hi = Math.max(...c.live, ...c.liveE);
  if (!(hi - lo > hi * 1e-6)) { const m = hi * 0.01 || 1e-12; lo -= m; hi += m; }
  const r = hi - lo, X = i => (i / (c.live.length - 1)) * 300, Y = v => 50 - ((v - lo) / r) * 44;
  const mk = (tag, a) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in a) e.setAttribute(k, a[k]); return e; };
  svg.replaceChildren();
  svg.append(mk('polyline', { class: 'el', points: c.liveE.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(' ') }));
  svg.append(mk('polyline', { class: 'px', points: c.live.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(' ') }));
}
function renderFlow(s) {
  const c = $('flow'), f = s.flow; c.replaceChildren(); c.hidden = s.status === 'nocoin' || s.status === 'loading' || !s.data;
  if (c.hidden) return;
  if (!f) { c.append(el('p', 'mute', 'Waiting for the first trades from GeckoTerminal...')); return; }
  for (const [lab, w] of [['15s', f.f15], ['1m', f.f60], ['5m', f.f300]]) {
    const tot = w.buyUsd + w.sellUsd, row = el('div', 'frow'), bar = el('div', 'fbar'), b = el('i', 'b'), r = el('i', 's');
    b.style.width = (tot ? (w.buyUsd / tot) * 100 : 50) + '%'; r.style.width = (tot ? (w.sellUsd / tot) * 100 : 50) + '%'; bar.append(b, r);
    row.append(el('span', 'lab', lab), bar, el('span', 'val', `${usd(w.buyUsd)} / ${usd(w.sellUsd)}`)); c.append(row);
  }
  c.append(el('p', 'mute', `${f.f60.buyers} buyers and ${f.f60.sellers} sellers in the last minute. Newest trade ${f.lag == null ? 'unknown' : Math.round(f.lag) + 's'} old.${f.gap ? ' Some trades were missed: flow may be understated.' : ''}${f.on ? '' : ' Trade feed paused: using DexScreener counts.'}${/page/.test(s.ind?.src || '') ? ' The live price is read from this tab.' : f.on ? ' The page tap is not reading this site, so the live price comes from the APIs, which run a few seconds behind the chart. Tell me the page URL if this stays.' : ''}`));
}
function renderRisk(s) {
  const c = $('riskBox'), r = s.risk, h = s.holders; c.replaceChildren(); c.hidden = cfg.risk === 'off' || (!r && !h) || !s.data; if (c.hidden) return;
  if (r) {
    const row = el('div', 'chips'); row.append(el('span', 'chip ' + (r.rugged ? 'danger' : r.level || ''), r.rugged ? 'Rugged' : { good: 'Safety: good', warn: 'Safety: warning', danger: 'Safety: danger' }[r.level] || 'Safety: unknown'));
    for (const f of r.flags || []) row.append(el('span', 'chip', f)); c.append(row);
  }
  if (h?.top10 != null) c.append(el('p', 'mute', `Top 10 holders own ${Number(h.top10).toFixed(0)}%${h.count ? ` of ${Number(h.count).toLocaleString()} holders` : ''}.`));
}
function renderJournal(s) {
  const c = $('journal'), j = s.journal; c.replaceChildren(); c.hidden = !j; if (!j) return;
  const p = v => (v == null ? '-' : Math.round(v * 100) + '%'), a = v => (v == null ? '-' : (v > 0 ? '+' : '') + v.toFixed(1) + '%');
  c.append(el('p', '', 'How past signals did'));
  c.append(kv('BUY, net of cost: price higher after 1m / 5m / 15m', `${p(j.buy.up1)} / ${p(j.buy.up5)} / ${p(j.buy.up15)}`));
  c.append(kv('BUY, net of cost: average move after 5m', `${a(j.buy.avg5)} (${j.buy.n} signals)`));
  c.append(kv('SELL: price fell further within 5m', `${p(j.sell.down5)} (${j.sell.n} signals)`));
  if (j.sell.nAfter) c.append(kv('SELL: pumped +5% within 60s', `${p(j.sell.rev5)} (${j.sell.nAfter} signals)`));
  if (j.add?.n) c.append(kv('BUY MORE: price higher after 5m', `${p(j.add.up5)} (${j.add.n} signals)`));
  if (j.sell.nAfter >= 8 && j.sell.rev5 >= 0.25) c.append(el('p', 'mute', 'Your SELLs are being reversed often. Check the SELL confirmation in Settings.'));
  if (j.buy.n < 20) c.append(el('p', 'mute', 'Keep it running: about 20 BUY signals are needed before these numbers mean much.'));
}

// Pooled learner: learn.js runs in the worker and stores learn_view; the panel only shows it.
const NOTE = 'Price and volume only. Correlation, not cause. Cannot see news, wallets or social.';
const EST = 'Historical estimates on held-out coins, not a forecast or financial advice.';
const fx = (x, d = 3) => (x == null || Number.isNaN(x) ? '-' : Number(x).toFixed(d));
const pct1 = x => (x == null || Number.isNaN(x) ? '-' : (x > 0 ? '+' : '') + (x * 100).toFixed(1) + '%');
let learn = null;
function renderLearn() {
  const c = $('learn'), v = learn; c.replaceChildren(); c.hidden = !v; if (!v) return;
  c.append(el('p', '', 'Pooled learner'));
  c.append(kv('Samples / coins', `${v.n.toLocaleString()} / ${v.coins}`));
  c.append(kv('Last fit', v.fitAt ? age((Date.now() - v.fitAt) / 60000) + ' ago' : 'not yet'));
  if (v.sides) {
    for (const [lab, s] of [['Up side', v.sides.up], ['Down side', v.sides.down]]) {
      c.append(kv(lab, `${s.ok ? 'counted' : 'not counted'}, AUC ${fx(s.auc)} +- ${fx(s.sd)}`));
      c.append(kv(`  against one feature`, `best single feature ${fx(s.base)} (${s.n} picks)`));
      c.append(kv(`  after price impact`, s.ok && s.ev != null ? `${pct1(s.ev)} a pick` : 'not enough to judge'));
    }
    c.append(el('p', 'mute', `${v.window}. ${EST}`));
    c.append(el('p', 'mute', 'A side counts only if it beats chance and its best single feature on coins it never saw, with room for uncertainty. Above 0.50 means no skill shown.'));
  } else c.append(el('p', 'mute', v.why || 'Waiting for the first fit. It needs labelled candles from several coins.'));
  c.append(el('p', 'mute', 'Learns while this panel is open, from every coin you open.'));
}
function renderQuality(s) {
  const q = s.coinQ; if (!q || s.pageOnly) return;   // page-only mode has its own, more urgent status line
  const st = s.status === 'ok' ? (q.enough ? 'Chart has enough real minutes for a model score on this coin.'
    : `Model score off for this coin: ${q.real} of ${q.need} real one-minute candles so far. New pairs and quiet minutes do not count. Every other factor still works.`)
    : null;
  if (st) $('status').textContent = st;
}
// Data controls: export learned samples and the journal, or reset learned data. Settings and the wallet are never exported.
let busy = '';
function setBusy(msg) {
  const b = $('busy'), s = $('clr');
  busy = msg; s.disabled = !!msg;
  b.textContent = msg; b.hidden = !msg;
  b.classList.toggle('bad', !!msg && !/copied|removed/i.test(msg));
}
$('expLearn').onclick = async () => {
  const { learn_samples = [], learn_pumps = [], journal = [] } = await chrome.storage.local.get(['learn_samples', 'learn_pumps', 'journal']);
  const text = JSON.stringify({ kind: 'mintpulse-learn', at: Date.now(), samples: learn_samples, pumps: learn_pumps, journal });
  try { await navigator.clipboard.writeText(text); setBusy(`copied ${learn_samples.length} samples and ${journal.length} journal entries`); }
  catch (e) { setBusy('copy failed: ' + e.message); }
};
$('clr').onclick = async () => {
  if (!$('clr').dataset.armed) { $('clr').dataset.armed = '1'; $('clr').textContent = 'Tap again to delete'; setTimeout(() => { $('clr').dataset.armed = ''; $('clr').textContent = 'Clear learned data'; }, 6000); return; }
  $('clr').dataset.armed = ''; $('clr').textContent = 'Clear learned data';
  await chrome.storage.local.remove(['learn_samples', 'learn_pumps', 'learn_cursors', 'learn_model', 'learn_view']);
  setBusy('learned samples and models removed'); showLearn(null);
};
function renderPumps() {
  const c = $('pumps'), v = learn, p = v?.pumpCard; c.replaceChildren(); c.hidden = !v; if (!v) return;
  c.append(el('p', '', 'What looked different before a pump'));
  c.append(el('p', 'mute', 'A pump is a 30% rise within 10 minutes. The features are those of the candle before it.'));
  if (!p || !p.top) c.append(el('p', 'mute', `${v.pumps} pumps so far. Reasons appear at ${LEARN.minPumps}.`));
  else for (const f of p.top) c.append(kv(`${f.dir === 'higher' ? 'Higher' : 'Lower'} than usual: ${f.name}`, `${f.hit} of ${f.n} pumps in the ${f.dir === 'higher' ? 'top' : 'bottom'} fifth (normal 20%)`));
  c.append(el('p', 'mute', 'These are associations, measured before the pump. They do not show what caused it: news, a wallet or a listing can move a coin and none of that is visible here.'));
  c.append(el('p', 'mute', NOTE));
}
function renderMistakes() {
  const c = $('mistakes'), v = learn, m = v?.mistakes; c.replaceChildren(); c.hidden = !v; if (!v) return;
  c.append(el('p', '', 'Mistakes: BUYs where the stop was hit first'));
  if (!m || !m.all) c.append(el('p', 'mute', 'No BUY has a finished 10-minute outcome yet.'));
  else {
    c.append(kv('Failed BUYs', `${m.fail} of ${m.all} (${Math.round(m.rate * 100)}%)`, 'neg'));
    if (m.pending) c.append(el('p', 'mute', `${m.pending} BUYs still waiting for their 10 minutes.`));
  }
  if (m && m.shown) {
    c.append(el('p', 'mute', 'Features that most separate failed from worked BUYs (z-score):'));
    for (const f of m.top) c.append(kv(`${f.dir === 'higher' ? 'Higher' : 'Lower'} in failed: ${f.name}`, fx(f.z, 2)));
  } else c.append(el('p', 'mute', `Shown with at least ${LEARN.minMistakes} failed and ${LEARN.minMistakes} worked BUYs.`));
  c.append(el('p', 'mute', NOTE));
}
function showLearn(v) { learn = v || null; renderLearn(); renderPumps(); renderMistakes(); }

// Chart twins: the worker scans the pooled learner's candles for moments closest to this chart; informational only.
function renderTwins(s) {
  const c = $('twins'), t = s.twins; c.replaceChildren();
  if (!t || !t.n) { c.hidden = true; return; }
  c.hidden = false;
  c.append(el('p', '', 'Chart twins'));
  c.append(el('p', 'mute', `The ${t.n} closest moments in the candles already watched (from ${t.coins} coins), compared with this chart's last 16 candles.`));
  const pc = v => Math.round(v * 100) + '%';
  c.append(kv('Went up first (target before stop)', `${pc(t.up / t.n)} (${t.up})`, t.up > t.down ? 'pos' : ''));
  c.append(kv('Went down first (stop before target)', `${pc(t.down / t.n)} (${t.down})`, t.down > t.up ? 'neg' : ''));
  if (t.pump) c.append(kv('Pumped soon after', `${pc(t.pump / t.n)} (${t.pump})`));
  c.append(kv('Lean', { bullish: 'bullish', bearish: 'bearish', mixed: 'mixed — no read', 'too few': 'too few twins to read' }[t.lean] || t.lean,
    t.lean === 'bullish' ? 'pos' : t.lean === 'bearish' ? 'neg' : ''));
  c.append(el('p', 'mute', 'Correlation from charts you have opened, not a forecast. Your watched coins are a biased sample. It is deliberately not counted in the score.'));
}

// Paper autopilot: the worker books trades in storage; the panel reads paper_trades and shows the book.
let paperBook = null;
function renderPaper() {
  const c = $('paperBook'), v = paperBook || []; c.replaceChildren();
  if (!(cfg.autopilot || v.length)) { c.hidden = true; return; }
  c.hidden = false;
  const st = paperStats(v);
  c.append(el('p', '', 'Paper autopilot'));
  const open = v.find(t => t.close == null);
  if (open) c.append(kv(`Open paper trade: ${open.sym}`, `${usd(open.sizeUsd)} at ${mcFmt(open.entryMc)}`));
  if (st.n) {
    c.append(kv('Closed trades', `${st.n}, ${Math.round(st.winRate * 100)}% positive`));
    c.append(kv('Average / total net P/L', `${st.avgNet >= 0 ? '+' : ''}${st.avgNet.toFixed(1)}% / ${st.totalNet >= 0 ? '+' : ''}${st.totalNet.toFixed(1)}%`));
  }
  for (const t of v.filter(t => t.close != null).slice(-8).reverse())
    c.append(kv(`${t.sym}, held ${Math.round((t.close - t.t) / 60000)}m`, `${t.net >= 0 ? '+' : ''}${t.net.toFixed(1)}% net`, t.net >= 0 ? 'pos' : 'neg'));
  if (!st.n) c.append(el('p', 'mute', 'No closed paper trades yet. With the setting on, BUY opens one at the current market cap and SELL closes it.'));
  else if (st.n < 10) c.append(el('p', 'mute', 'Under 10 closed trades: these numbers do not mean much yet.'));
  c.append(el('p', 'mute', 'Paper only: no real order, no wallet, and it never clicks anything, including Simora.'));
}

// Pair watcher: background.js writes the newest Solana pools to storage about once a minute while the panel is open. Refresh asks for them now.
let pairsAt = null, pairsBusy = false, pairsNote = '';
function renderNewPairs(v) {
  if (v) { pairsAt = v; pairsNote = ''; }
  const c = $('newPairs'); c.replaceChildren(); c.hidden = false;
  const head = el('div', 'row'), btn = el('button', '', pairsBusy ? 'Refreshing...' : 'Refresh');
  btn.disabled = pairsBusy; btn.onclick = refreshNewPairs;
  head.append(el('span', '', 'New Solana pairs'), btn); c.append(head);
  if (pairsNote) c.append(el('p', 'mute', pairsNote));
  const list = pairsAt?.list?.length ? pairsAt.list : null;
  if (!list) { if (!pairsNote) c.append(el('p', 'mute', pairsAt ? 'No new pairs came back.' : 'Loading the newest pairs...')); return; }
  c.append(el('p', 'mute', `Newest first. Updated ${age((Date.now() - pairsAt.at) / 60000)} ago.`));
  for (const p of list.slice(0, 10)) {
    const row = el('div', 'kv'), open = el('button', '', `${usd(p.liq)} liquidity, ${p.buys}/${p.sells} buys/sells 5m. Open`);
    open.onclick = () => chrome.tabs.create({ url: (OPEN[cfg.openOn] || OPEN.axiom)(p.pair, p.base) });
    row.append(el('span', '', `${p.name.split(' / ')[0] || '?'}, ${p.created ? age((Date.now() - p.created) / 60000) + ' old' : 'age unknown'}`), open);
    c.append(row);
  }
  c.append(el('p', 'mute', 'Open loads the pair on ' + (SITES.find(s => s.id === cfg.openOn)?.name || 'Axiom') + '; the dot then follows it.'));
}
async function refreshNewPairs() {
  if (pairsBusy) return;
  pairsBusy = true; pairsNote = ''; renderNewPairs();
  try {
    const r = await chrome.runtime.sendMessage({ type: 'NEW_PAIRS_NOW' });
    if (!r?.ok) pairsNote = 'Could not refresh now' + (r?.why ? ': ' + r.why : '') + '.';
  } catch (e) { pairsNote = 'Could not refresh now.'; }
  pairsBusy = false; renderNewPairs();
}

// Sound: a rising two-tone on BUY, a three-tone on SELL while holding. Browsers only allow audio after you have clicked in the panel once.
function beep(freqs) {
  try {
    audio ??= new AudioContext(); audio.resume?.(); let t = audio.currentTime;
    for (const f of freqs) { const o = audio.createOscillator(), g = audio.createGain(); o.frequency.value = f; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16); o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.18); t += 0.2; }
  } catch (e) {}
}
function alertOn(s) {
  const key = s.status === 'ok' && s.signal ? s.signal + (s.hold ? ':h' : '') : null, prev = lastKey;
  if (key === lastKey) return; lastKey = key;
  if (!prev || !cfg.sound) return;
  if (key === 'BUY') beep([660, 880]); else if (key === 'BUY MORE:h') beep([660, 880, 1100]); else if (key === 'SELL' || key === 'SELL:h') beep([880, 520, 880]);
}

// Holding mode: the button and buy market cap box tell the worker you own this coin, so it gives exit advice.
const parseMc = t => { const m = String(t).toLowerCase().replace(/[$,\s]/g, '').match(/^(\d*\.?\d+)([kmb])?$/); return m ? +m[1] * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2]] || 1) : null; };
let held = null, heldMint;
function paintHold() { $('hold').classList.toggle('on', !!held); $('hold').setAttribute('aria-pressed', String(!!held)); $('hold').disabled = !state.mint; $('hold').title = held?.auto ? 'Detected from your wallet. Press to turn off for this coin.' : 'Press when you own this coin'; }
async function syncHold() {   // reload the saved hold record whenever the coin changes
  if (state.mint === heldMint) return;
  heldMint = state.mint; const k = 'hold_' + heldMint;
  held = heldMint ? (await chrome.storage.local.get(k))[k] || null : null;
  $('buyMc').value = held?.text || ''; paintHold();
}
function saveHold() {
  const k = 'hold_' + state.mint;
  (held ? chrome.storage.local.set({ [k]: held }) : chrome.storage.local.remove([k, 'peak_' + state.mint])).then(() => chrome.runtime.sendMessage({ type: 'REFRESH_NOW' }));
}
async function reloadHeld() {   // the worker added or removed a wallet holding for this coin: follow it, without touching the typed market cap
  const k = 'hold_' + state.mint; held = state.mint ? (await chrome.storage.local.get(k))[k] || null : null; paintHold();
}
// Turning off a wallet-detected holding by hand: remember it, so the wallet check does not put it back while the wallet still holds the coin.
async function dismissWallet(mint) {
  const { wallet_dismissed = [] } = await chrome.storage.local.get('wallet_dismissed');
  await chrome.storage.local.set({ wallet_dismissed: [...new Set([...wallet_dismissed, mint])] });
}
// Wallet check status, under the wallet field. background.js writes wallet_held once a minute.
function renderWallet(v) {
  const n = $('walletNote'), w = cfg.wallet; n.hidden = !w; if (!w) return;
  n.textContent = v ? `Found ${v.list.length} holding${v.list.length === 1 ? '' : 's'} worth $5 or more, checked ${new Date(v.at).toLocaleTimeString()}. Holdings turn Holding on by themselves.` : 'Checking your wallet...';
}
$('hold').onclick = () => {
  if (!state.mint) return;
  const wasAuto = !!held?.auto;
  held = held ? null : { entryMc: parseMc($('buyMc').value), text: $('buyMc').value, since: Date.now() };
  if (wasAuto && !held) dismissWallet(state.mint);
  paintHold(); saveHold();
};
$('buyMc').onchange = () => {
  const v = $('buyMc').value.trim(); $('buyMc').classList.toggle('bad', !!v && parseMc(v) === null);
  if (held) { held.entryMc = parseMc(v); held.text = v; chrome.storage.local.remove('peak_' + state.mint); saveHold(); }
};

// Long-lived port: tells the worker the panel is open (polling on) and keeps it awake.
function connect() {
  const port = chrome.runtime.connect({ name: 'panel' });
  const ping = setInterval(() => { try { port.postMessage('ping'); } catch (e) {} }, 20000);
  port.onDisconnect.addListener(() => { clearInterval(ping); setTimeout(connect, 1000); });
}
chrome.runtime.onMessage.addListener(m => {
  if (m.type === 'SIGNAL_UPDATE') { state = m.state; render(); }
  else if (m.type === 'LEARN_STORAGE') setBusy(m.msg);
});
$('refresh').onclick = () => chrome.runtime.sendMessage({ type: 'REFRESH_NOW' });

// Settings
const FIELDS = ['minLiq', 'interval', 'need', 'stop', 'trail', 'posUsd', 'flowEvery', 'timeStop', 'rugKey', 'confirm', 'openOn', 'wallet'];
function fillCfg(c) { for (const k of FIELDS) $(k).value = c[k]; $('riskMode').value = c.risk; $('sound').checked = !!c.sound; $('buyMore').checked = !!c.buyMore; $('autopilot').checked = !!c.autopilot; }
chrome.storage.local.get(['cfg', 'wallet_held']).then(({ cfg: saved, wallet_held }) => { cfg = loadCfg(saved); fillCfg(cfg); renderWallet(wallet_held); renderPaper(); });
function saveCfg() {
  const w = $('wallet').value.trim(), okW = !w || B58.test(w);   // an invalid address keeps the last valid one
  $('wallet').classList.toggle('bad', !okW);
  cfg = { v: 5, minLiq: +$('minLiq').value || 0, interval: +$('interval').value, need: +$('need').value, stop: +$('stop').value || 30, trail: +$('trail').value || 20,
    risk: $('riskMode').value, posUsd: +$('posUsd').value || 100, flowEvery: +$('flowEvery').value || 3, timeStop: +$('timeStop').value || 10, rugKey: $('rugKey').value.trim(), sound: $('sound').checked, confirm: +$('confirm').value, buyMore: $('buyMore').checked, openOn: $('openOn').value, wallet: okW ? w : cfg.wallet || '', autopilot: $('autopilot').checked };
  chrome.storage.local.set({ cfg });
  renderPaper();
}
[...FIELDS, 'riskMode', 'sound', 'buyMore', 'autopilot'].forEach(id => ($(id).onchange = saveCfg));
document.addEventListener('click', () => { try { audio ??= new AudioContext(); audio.resume?.(); } catch (e) {} }, { once: true });

chrome.storage.local.get('learn_view').then(({ learn_view }) => showLearn(learn_view));
chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'local' && c.learn_view) showLearn(c.learn_view.newValue);
  if (area === 'local' && c.new_pairs) renderNewPairs(c.new_pairs.newValue);
  if (area === 'local' && state.mint && ('hold_' + state.mint) in c) reloadHeld();
  if (area === 'local' && c.wallet_held) renderWallet(c.wallet_held.newValue);
  if (area === 'local' && c.paper_trades) { paperBook = c.paper_trades.newValue || []; renderPaper(); }
});
chrome.storage.local.get('new_pairs').then(({ new_pairs }) => renderNewPairs(new_pairs));
chrome.storage.local.get('paper_trades').then(({ paper_trades }) => { paperBook = paper_trades || []; renderPaper(); });
// Moving it to a PC: zipper.html reads these files (it runs as an extension page) and builds the zip in the browser.
$('zipPc').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('zipper.html') });
connect();
chrome.runtime.sendMessage({ type: 'GET_STATE' }).then(s => { state = s || state; render(); });
setInterval(tickAge, 1000);
render();
