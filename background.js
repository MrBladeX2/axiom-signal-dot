// MintPulse v3 - service worker (the "brain").
// Polls DexScreener every second for price, plus GeckoTerminal trades (every few seconds), 1m candles and RugCheck on slower
// clocks, runs the engine, and sends the result to the side panel. No trading, no wallet, no Simora access.
// The pooled learner learns while the panel is open. While a coin is held, an alarm checks it in the background for SELL.
import { loadCfg, evaluate, holdEval, settleBuy, mergeTrades, modelPredict, modelFeats, dense, bars, liveSeries, jAdd, jDue, jResolve, jStats, trackAfter, paperShouldOpen, paperRecordOpen, paperClose, chartTwins } from './engine.js';
import { LEARN, labelCoin, closed, snapshot, addRows, fitGate, pickModel, pumpExplain, mistakeCard, coinQuality, saveLearned } from './learn.js';
import * as F from './feeds.js';
import { siteOf, coinFromUrl, B58 } from './sites.js';

const ports = new Set();                 // open side panels (a long-lived port keeps the worker alive)
let timer = null, busy = false, cfg = loadCfg({}), cfgLoaded = false, S = { status: 'nocoin' }, T = null, J = null, model, persistAt = 0, lastBadge;
const activeTabId = { id: null };        // the tab the panel is following, for the page price tap
let lastTickAt = 0, lastLiteAt = 0;      // when the last 1 s loop and the last lite re-price ran
let fetching = false, liteBusy = false, liteAgain = false, liteTimer = null;   // a lite re-price may run while a full pass waits on the network
const holdCache = {}, peakCache = {};    // hold records and peaks kept in memory; storage.onChanged keeps them current

async function ensureCfg() { if (!cfgLoaded) { cfg = loadCfg((await chrome.storage.local.get('cfg')).cfg); cfgLoaded = true; } return cfg; }
function setState(patch, replace) {
  S = replace ? patch : { ...S, ...patch };
  chrome.runtime.sendMessage({ type: 'SIGNAL_UPDATE', state: S }).catch(() => {});
  if (Date.now() - persistAt > 5000) { persistAt = Date.now(); chrome.storage.session.set({ state: S }).catch(() => {}); }
}
let restored = false;
async function getState() {   // after a worker restart the last state is restored from session storage (once, never after a real "no coin")
  if (!restored) { restored = true; if (S.status === 'nocoin' && !S.mint) { const s = (await chrome.storage.session.get('state')).state; if (s) S = s; } }
  return S;
}
const BADGE = { BUY: ['BUY', '#22d36b'], SELL: ['SELL', '#ff4d4d'], HOLD: ['HOLD', '#22d36b'], WATCH: ['!', '#ffb629'], 'BUY MORE': ['ADD', '#22d36b'] };
function badge(sig) {
  if (sig === lastBadge) return; lastBadge = sig;
  const b = BADGE[sig]; chrome.action.setBadgeText({ text: b ? b[0] : '' }).catch(() => {});
  if (b) chrome.action.setBadgeBackgroundColor({ color: b[1] }).catch(() => {});
}

// ---------- per-coin data held in memory ----------
const newTape = mint => ({ mint, pair: null, base: mint, ticks: [], pageTicks: [], trades: [], candles: [], liqs: [], rug: null, holders: null, model: null, learned: false, lastD: null, twins: null,
  tradesAt: 0, okAt: 0, priceChangedAt: 0, lastPrice: 0, lastLiq: 0, gap: 0, sig: null, mem: { buy: {}, hold: {} }, watchSell: null, due: {}, run: {} });
const tapeFor = mint => (T && T.mint === mint ? T : (T = newTape(mint)));
function maybe(tape, name, every, fn) {   // run a slow task on its own clock, never two at once, never blocking the 1 s price loop
  const now = Date.now();
  if (tape.run[name] || now < (tape.due[name] || 0)) return;
  tape.run[name] = true; tape.due[name] = now + every;
  Promise.resolve().then(fn).catch(() => {}).finally(() => { tape.run[name] = false; });
}
async function pullTrades(tape) {
  if (!tape.pair) return;
  const m = mergeTrades(tape.trades, F.parseTrades(await F.gtTrades(tape.pair), tape.base));
  tape.trades = m.buf; tape.tradesAt = Date.now(); if (m.gap) tape.gap = Date.now();
}
async function loadModel() {   // model.json is trained offline by train.py; absent = no forecast, everything else still works
  if (model === undefined) { try { const r = await fetch(chrome.runtime.getURL('model.json')); model = r.ok ? await r.json() : null; } catch (e) { model = null; } }
  return model;
}
async function pullCandles(tape) {
  if (!tape.pair) return;
  const first = !tape.learned;                       // the first pull for a coin also reads 1000 candles for the learner (one call)
  const rows = await F.gtCandles(tape.pair, first ? 1000 : 120);
  tape.learned = true;
  tape.candles = rows.slice(-120);
  await learnFrom(tape, rows);
  const c = closed(tape.candles);
  tape.model = pickModel(L.model ? modelPredict(L.model, c) : null, modelPredict(await loadModel(), c));
}
// Chart twins need the learner's samples in memory; the result lands on the tape and reaches the panel with the next state.
// The window is live: closed minute candles plus the forming minute built from the freshest prices, so the scan
// changes every second, not once a minute. It is the same liveSeries() and forming minute evaluate() builds for the
// 1-minute trend: trade USD volume kept, fresh page reads only, a page read far from the API price ignored.
function liveRows(tape, now) {
  const cur = Math.floor(now / 60000) * 60, gt = (tape.candles || []).filter(c => c[0] < cur);
  if (gt.length < 16) return null;
  const { E } = liveSeries(tape, now, tape.lastD?.price || 0);
  return dense(gt).concat(bars(E, 60, now, 2).filter(b => b[0] >= cur));
}
async function scanTwins(tape, now) {
  await loadLearn();
  const rows = liveRows(tape, now);
  tape.twins = rows && rows.length >= 16 ? chartTwins(modelFeats(rows), L.samples, L.model ? L.model.std : null) : null;
}
const pullRug = async tape => { tape.rug = (await F.rugReport(tape.base, cfg.rugKey)) || tape.rug; };
const pullInfo = async tape => { tape.holders = (await F.gtHolders(tape.base).catch(() => null)) || tape.holders; };

// ---------- hold records and peaks (memory first, storage on a miss) ----------
async function holdOf(mint) { if (!(mint in holdCache)) { const k = 'hold_' + mint; holdCache[mint] = (await chrome.storage.local.get(k))[k] || null; } return holdCache[mint]; }
async function peakOf(mint) { if (!(mint in peakCache)) { const k = 'peak_' + mint; peakCache[mint] = (await chrome.storage.local.get(k))[k] || 0; } return peakCache[mint]; }

// ---------- pooled learner: learn.js does the maths; this part stores it and schedules the work ----------
const L = { samples: [], keys: new Set(), pumps: [], cursors: {}, model: null, stats: null, why: '', fitAt: 0, newSince: 0, dirty: false, pumpCard: null, mistakes: null };
const clocks = {};
function every(name, ms, fn) {   // like maybe(), but for the whole worker: one run of each task at a time
  const now = Date.now(), c = (clocks[name] ??= { due: 0, busy: false });
  if (c.busy || now < c.due) return;
  c.busy = true; c.due = now + ms;
  Promise.resolve().then(fn).catch(() => {}).finally(() => { c.busy = false; });
}
const pause = () => new Promise(r => setTimeout(r, 0));   // yields to the 1 s price loop between chunks of fitting
async function loadLearn() {   // one read of storage, shared by every caller (a second caller waits for the first)
  return (loading ??= (async () => {
    const s = await chrome.storage.local.get(['learn_samples', 'learn_pumps', 'learn_cursors', 'learn_model']);
    L.samples = s.learn_samples || []; L.pumps = s.learn_pumps || []; L.cursors = s.learn_cursors || {};
    for (const r of L.samples) L.keys.add(r.m + ':' + r.t);
    const m = s.learn_model;   // the last fit survives a worker restart, so only new candles trigger another
    if (m) { L.model = m.model; L.stats = m.stats; L.why = m.why; L.fitAt = m.fitAt; L.pumpCard = m.pumpCard; L.mistakes = m.mistakes; }
    L.newSince = Math.max(0, L.samples.length - (m?.n || 0));
  })());
}
let loading = null;

async function learnFrom(tape, rows) {   // label the closed candles of a coin and append what is new (each coin only from where it was done to)
  await loadLearn();
  const mint = tape.base, cur = L.cursors[mint] || { doneTo: 0, prevPump: false };
  const r = labelCoin(mint, closed(rows), cur);
  const added = addRows(L.samples, L.keys, r.samples, LEARN.cap);
  for (const p of r.pumps) L.pumps.push(p);
  if (L.pumps.length > LEARN.pumpCap) L.pumps.splice(0, L.pumps.length - LEARN.pumpCap);
  L.cursors[mint] = { doneTo: r.doneTo, prevPump: r.prevPump };
  L.newSince += added;
  if (added || r.pumps.length) L.dirty = true;
}
function learnView() {
  const st = L.stats;
  return { n: L.samples.length, coins: new Set(L.samples.map(s => s.m)).size, pumps: L.pumps.length, fitAt: L.fitAt, why: L.why, window: st?.window ?? null,
    sides: st ? { up: { ok: st.useUp, auc: st.aucUp, sd: st.aucUpSd, base: st.baseUpAuc, n: st.nTopUp, ev: st.evTopUp },
      down: { ok: st.useDown, auc: st.aucDown, sd: st.aucDownSd, base: st.baseDownAuc, n: st.nTopDown, ev: st.avgTopDown } } : null,
    pumpCard: L.pumpCard, mistakes: L.mistakes, updated: Date.now() };
}
async function saveLearn() {   // at most once a minute while the panel is open
  if (!L.dirty) return;
  L.dirty = false;
  const bag = { learn_samples: L.samples, learn_pumps: L.pumps, learn_cursors: L.cursors, learn_view: learnView() };
  const how = await saveLearned(bag, L.samples);
  if (how === 'saved') return;
  const msg = how === 'trimmed' ? 'Storage was full: kept the newest half of the learner samples and said so here.' : 'Could not save the learner samples: Chrome storage is full. Clear learned data in the panel to make room.';
  if (how === 'trimmed') L.samples = bag.learn_samples;
  chrome.runtime.sendMessage({ type: 'LEARN_STORAGE', level: how, msg }).catch(() => {});
}
async function refitLearn() {   // every 5 minutes, and only if 100 or more samples arrived since the last fit
  await loadLearn();
  if (L.newSince < LEARN.minNew) return;
  const res = await fitGate(L.samples, { pause });
  L.fitAt = Date.now(); L.why = res.why; L.stats = res.stats; L.model = res.model;
  L.pumpCard = pumpExplain(L.pumps, L.samples);
  L.mistakes = mistakeCard(await jLoad(), L.samples);
  L.newSince = 0;
  await chrome.storage.local.set({ learn_model: { model: L.model, stats: L.stats, why: L.why, fitAt: L.fitAt, n: L.samples.length, pumpCard: L.pumpCard, mistakes: L.mistakes },
    learn_view: learnView() }).catch(() => {});
}

// ---------- signal journal ----------
let jLoading = null;
function jLoad() {   // one read of storage, shared by callers (a lite and a full pass can overlap)
  return (jLoading ??= (async () => { if (!J) J = (await chrome.storage.local.get('journal')).journal || []; return J; })().catch(e => { jLoading = null; throw e; }));
}

// ---------- paper autopilot: the extension's own paper book (see engine.js for the rules) ----------
let P = null;   // the book; the open trade lives in it as close:null and as a hold marked paper:true
let paperLoading = null;
function ensurePaper() {   // one read of storage, shared by callers (a lite and a full pass can overlap)
  return (paperLoading ??= (async () => { if (P === null) P = (await chrome.storage.local.get('paper_trades')).paper_trades || []; return P; })().catch(e => { paperLoading = null; throw e; }));
}
const savePaper = () => chrome.storage.local.set({ paper_trades: P }).catch(() => {});
const jSave = () => chrome.storage.local.set({ journal: J }).catch(() => {});
async function logSignal(kind, tape, d, base) {
  const list = await jLoad(), now = Date.now();
  if (list.some(e => e.kind === kind && e.mint === tape.base && now - e.t < 60000)) return null;
  const snap = snapshot(tape.candles, now);   // the 14 features at signal time, for the mistake card and pump explanations
  jAdd(list, { kind, mint: tape.base, sym: d.symbol, t: now, price: d.price, mc: d.mc, score: base.score, imp: base.ind?.impactPct ?? 0, f: snap?.f ?? null, ft: snap?.t ?? null });
  jSave();
  return list[list.length - 1];
}
async function resolveJournal(tape, d) {   // price the open follow-ups: the coin on screen from this tick, other coins in one batched call
  const list = await jLoad(), now = Date.now(), due = jDue(list, now);
  if (!due.length) return;
  const px = { [tape.base]: d.price }, others = [...new Set(due.map(([e]) => e.mint).filter(m => m !== tape.base))].slice(0, 30);
  if (others.length && F.canCall('dex')) for (const p of await F.dexTokens(others).catch(() => [])) if (p.baseToken?.address) px[p.baseToken.address] ??= +p.priceUsd || 0;
  for (const [e, h] of due) if (px[e.mint] !== undefined || now - e.t > h * 1000 + 120000) jResolve(e, h, px[e.mint], now);
  jSave();
}

// ---------- pair watcher: the newest Solana pools, for the panel's "New Solana pairs" list ----------
async function watchNewPairs() {
  const list = await F.newPools();
  await chrome.storage.local.set({ new_pairs: { at: Date.now(), list } });
  (clocks.newpairs ??= { due: 0, busy: false }).due = Date.now() + 30000;   // a refresh now pushes the clock out, so it does not fire right behind it
  return list.length;
}

// ---------- holding alerts with the panel closed ----------
// While a coin is held, an alarm runs every 30 s (Chrome's minimum). Every held coin is checked, even when another coin or an unsupported
// page is on screen (see checkHeld). A hard exit can be about 30 s late, and a soft SELL needs two checks.
// Only SELL is notified, and only when the panel is closed.
const heldMem = {};   // per held coin between checks: the SELL confirmation timer, and whether SELL was already notified
async function syncAlarm() {
  try {
    const all = await chrome.storage.local.get(null);
    if (Object.keys(all).some(k => k.startsWith('hold_') && all[k]) || all.cfg?.wallet) chrome.alarms.create('hold', { periodInMinutes: 0.5 });
    else chrome.alarms.clear('hold');
  } catch (e) {}
}
// Wallet check: the token balances of the public address in Settings become holds, so Holding turns on by itself. Balances are read only.
// A priced balance worth less than WALLET_MIN_USD is dust, not a holding. A failed lookup throws before anything is written, so the last result stays.
// A token whose price could not be read keeps an existing auto hold (a price-feed miss is not an exit); it is just not counted or created here.
// A hold this adds is marked auto. One the user turned off by hand is remembered in wallet_dismissed until the wallet stops holding the coin.
const WALLET_MIN_USD = 5;
async function syncWallet() {
  await ensureCfg();
  const owner = cfg.wallet || '';
  const { wallet_dismissed = [] } = await chrome.storage.local.get('wallet_dismissed');
  let held = [], unknown = [];
  if (owner) {
    const bal = await F.walletBalances(owner);
    const mints = [...bal.keys()], px = await F.mintPrices(mints);
    held = mints.filter(m => px[m] > 0 && px[m] * bal.get(m) >= WALLET_MIN_USD);
    unknown = mints.filter(m => !px[m]);   // no usable price: the balance cannot be sized, so keep what is already held rather than guess
  }
  const all = await chrome.storage.local.get(null), set = {}, rm = [], keep = new Set([...held, ...unknown]);
  for (const k of Object.keys(all)) if (k.startsWith('hold_') && all[k]?.auto && !keep.has(k.slice(5))) rm.push(k, 'peak_' + k.slice(5), 'sellnot_' + k.slice(5));
  for (const m of held) if (!all['hold_' + m] && !wallet_dismissed.includes(m)) set['hold_' + m] = { entryMc: null, text: '', since: Date.now(), auto: true };
  set.wallet_held = { at: Date.now(), list: held };
  set.wallet_dismissed = wallet_dismissed.filter(m => keep.has(m));
  if (rm.length) await chrome.storage.local.remove(rm);
  await chrome.storage.local.set(set);
  await syncAlarm();
}

// Every held coin, not only the one on screen. The keys come from storage, so a coin stays checked after you change tabs.
async function heldKeys() {
  const all = await chrome.storage.local.get(null);
  return Object.keys(all).filter(k => k.startsWith('hold_') && all[k]).map(k => k.slice(5));
}
async function checkHeld() {
  await ensureCfg(); await getState();
  every('wallet', 60000, syncWallet);
  const keys = await heldKeys();
  for (const k of Object.keys(heldMem)) if (!keys.includes(k)) delete heldMem[k];
  for (const key of keys) {
    if (key === S.mint && !S.paused) { if (!ports.size) await refresh().catch(() => {}); continue; }   // on screen: the panel's own loop checks it while open
    await checkOffScreen(key).catch(() => {});
  }
  await saveLearn();   // the panel may be closed, so the learner is saved here too
}
// A held coin that is not on screen (another coin, or an unsupported page): DexScreener price only, so only price-based exits.
// Its SELL is notified once. The notification flag lives in storage, so a worker restart cannot replay it. The panel's state is left alone.
async function checkOffScreen(key) {
  const hold = await holdOf(key);
  if (!hold) return;
  const { best } = await F.discover(key).catch(() => ({}));
  if (!best) return;
  const d = F.parse(best), now = Date.now(), mem = (heldMem[key] ??= {});
  if (mem.notified === undefined) mem.notified = !!(await chrome.storage.local.get('sellnot_' + key))['sellnot_' + key];   // first check after a restart
  const base = { hard: false, score: 0, why: [], flow: { haveFlow: false }, ind: {} };
  const prevPeak = await peakOf(key), h = holdEval(base, d, hold, prevPeak, cfg, now, mem);
  if (h.hold.peak > prevPeak) { peakCache[key] = h.hold.peak; chrome.storage.local.set({ ['peak_' + key]: h.hold.peak }).catch(() => {}); }
  const paperGone = !!(hold.paper && h.signal === 'SELL');
  if (paperGone) {   // a paper position closes off screen too, then the hold is freed
    await ensurePaper(); paperClose(P, key, d.mc, h.hold.exitImp, now, hold); await savePaper();
    holdCache[key] = null;
    await chrome.storage.local.remove(['hold_' + key, 'peak_' + key, 'sellnot_' + key]);
  }
  if (h.signal === 'SELL') {
    if (!mem.notified) { mem.notified = true; if (!paperGone) chrome.storage.local.set({ ['sellnot_' + key]: now }).catch(() => {}); notifyExit(d, h.reasons.map(txt => ({ txt })), false); }
  } else if ((h.signal === 'HOLD' || h.signal === 'BUY MORE') && mem.notified) {   // the exit episode is over; WATCH may be mid-confirmation, so it keeps the flag
    mem.notified = false; chrome.storage.local.remove('sellnot_' + key).catch(() => {});
  }
}
function notifyExit(d, reasons, onScreen = true) {
  if (onScreen && ports.size) return;   // the panel is open on this coin and shows the exit itself
  try {
    Promise.resolve(chrome.notifications.create('exit-' + Date.now(), { type: 'basic', iconUrl: 'icons/icon128.png', title: 'SELL ' + d.symbol,
      message: reasons.slice(0, 2).map(r => r.txt).join(' ') || 'Exit signal while holding' })).catch(() => {});
  } catch (e) {}
}

// ---------- one pass of the 1 s loop (lite = re-run the engine on the freshest page price, no API call) ----------
// ---------- page-only pass: the APIs have not indexed this pair yet ----------
// The open terminal's own price (page ticks in guess mode) drives the chart and momentum. There is no liquidity,
// market cap or flow, so by the two-group rule this state can only show WAIT or WATCH, never BUY or SELL, and the
// panel says so. RugCheck and holder info work from the mint alone, so they are pulled as usual.
// Only for a coin that has never been indexed: a coin WITH market data that hits a feed glitch keeps its last state
// (stale / ratelimited) instead, because a zero liquidity / zero market cap read on a live coin is a false rug alert
// against the liquidity history it already has.
function pageOnlyPass(tape, mint) {
  const now = Date.now(), last = tape.pageTicks.length ? tape.pageTicks[tape.pageTicks.length - 1] : null;
  if (!last || now - last[0] > 5000 || S.mint !== mint) return false;   // the tap is not reading either: keep the "no market data" state
  const d = { symbol: '?', dex: '', base: mint, pair: null, price: last[1], liq: 0, mc: 0, fdv: 0, mcFromFDV: false, vol5: 0, vol1h: 0, buys: 0, sells: 0, ch5: null, ch1h: null, created: 0, ageMin: null, buyRatio: 0 };
  if (d.price !== tape.lastPrice) { tape.lastPrice = d.price; tape.priceChangedAt = now; }
  tape.okAt = now;
  if (cfg.risk !== 'off') maybe(tape, 'rug', 120000, () => pullRug(tape));
  maybe(tape, 'info', 180000, () => pullInfo(tape));
  const base = evaluate(tape, d, cfg, now);
  tape.mem.buy = {};   // BUY is impossible here (one factor group at most), so keep the confirmation timer clean
  badge(base.signal);
  const R = base.risk;
  setState({
    status: 'ok', pageOnly: true, signal: base.signal, score: base.score, thr: base.thr, agree: base.agree, dq: base.dq,
    reasons: [...(base.gate ? [{ txt: base.gate, warn: true }] : []), ...base.why.slice(0, 8)], data: d, plan: null,
    risk: R ? { level: R.level, flags: R.flags, rugged: R.rugged } : tape.rug ? { level: tape.rug.level, flags: [], rugged: false } : null,
    holders: tape.holders, hold: null, levels: null, chart: base.chart, model: null, ind: base.ind, flow: null,
    priceAge: (now - tape.priceChangedAt) / 1000, pageAge: (now - last[0]) / 1000, health: F.health(), journal: null, updated: now
  });
  return true;
}

// The open tab's own price read, when it is recent (5 s) and inside the same ±40% sanity window the engine applies:
// the panel and the engine then use that price with the market cap scaled to it, instead of the API price a poll
// behind. Used by a lite pass and by the full pass after each API poll, so the display never snaps back to the older
// API price each second.
function pagePriced(base0, tape, now) {
  const pt = tape.pageTicks.length ? tape.pageTicks[tape.pageTicks.length - 1] : null, fresh = pt ? pt[1] : 0;
  if (pt && now - pt[0] <= 5000 && fresh > 0 && base0.price > 0 && fresh / base0.price <= 1.4 && fresh / base0.price >= 0.7)
    return { ...base0, price: fresh, mc: base0.mc ? base0.mc * fresh / base0.price : base0.mc };
  return base0;
}

// one DexScreener poll: the parsed data; null when no pool is indexed yet (the caller may run a page-only pass or
// show "no data"); false when a failure state was set (the last data stays) or the user switched coins mid-request.
async function fetchTick(tape, mint) {
  let raw = null;
  try {
    if (!tape.pair || Date.now() >= (tape.due.discover || 0)) {   // re-check the deepest pool every 20 s so a migration (e.g. to PumpSwap) is followed
      tape.due.discover = Date.now() + 20000;
      const { best } = await F.discover(mint).catch(e => { if (!tape.pair) throw e; return {}; });
      if (best) {
        if (!tape.pair || (best.pairAddress !== tape.pair && (best.liquidity?.usd || 0) > 1.5 * tape.lastLiq)) {
          if (tape.pair) Object.assign(tape, { trades: [], candles: [], liqs: [], model: null, tradesAt: 0, learned: false }, { due: { discover: tape.due.discover } });
          tape.pair = best.pairAddress; tape.base = best.baseToken?.address || mint; raw = best;
        } else if (best.pairAddress === tape.pair) raw = best;
      }
    }
    raw ??= tape.pair ? await F.dexPair(tape.pair) : null;
  } catch (e) {
    if (S.mint === mint) setState({ status: e.status === 429 ? 'ratelimited' : 'stale', health: F.health() });
    return false;
  }
  if (S.mint !== mint) return false;   // user switched coins mid-request
  if (!raw && tape.pair && S.data) { setState({ status: 'stale', health: F.health() }); return false; }   // a blank reply for a coin we already follow: keep the last data
  if (!raw) {
    // Not indexed yet: put the price tap in guess mode, so the open terminal can still drive the chart while we wait.
    if (activeTabId.id != null) chrome.tabs.sendMessage(activeTabId.id, { type: 'PAGE_ANCHOR', mint, price: 0 }).catch(() => {});
    return null;
  }
  const d = F.parse(raw), now = Date.now();
  d.ageMin = d.created ? (now - d.created) / 60000 : null; d.buyRatio = d.buys + d.sells ? d.buys / (d.buys + d.sells) : 0;
  return d;
}
async function refresh(lite = false) {
  // A lite re-price may run while a full pass is waiting on the network, so the panel keeps following the open tab
  // during a slow poll; never two of the same kind at once. A request that lands while the other kind is evaluating
  // is kept (`liteAgain`) and runs as soon as that pass ends, so the newest page tick is never dropped.
  if (lite) {
    if (liteBusy || (busy && !fetching)) { liteAgain = true; return; }
    liteBusy = true;
  } else {
    if (busy) return;
    busy = true;
  }
  try {
    const mint = S.mint, tape = tapeFor(mint);
    let d = null, now = 0;
    if (lite) {
      // The page's own price moved: re-price without touching the APIs (before the first index the page-only pass runs instead).
      now = Date.now();
      if (!tape.lastD) { pageOnlyPass(tape, mint); return; }
      d = pagePriced(tape.lastD, tape, now);
      if (d.price !== tape.lastPrice) { tape.lastPrice = d.price; tape.priceChangedAt = now; }   // keep the quiet-price warning honest
    } else {
      fetching = true;
      try { d = await fetchTick(tape, mint); } finally { fetching = false; }
      if (!d) {   // null: no pool indexed yet; false: a failure state was set and the last data stays
        if (d === null && S.mint === mint && !tape.pair && !tape.lastD) {
          if (pageOnlyPass(tape, mint)) return;   // the terminal's own price can still run the chart while the indexers catch up
          setState({ status: 'nodata', signal: null, data: null, reasons: [], health: F.health() });
        }
        return;
      }
      now = Date.now();
      tape.lastD = d;
      tape.okAt = now;
      const lt = tape.ticks[tape.ticks.length - 1];
      if (!lt || lt[1] !== d.price || now - lt[0] >= 4000) { tape.ticks.push([now, d.price]); if (tape.ticks.length > 900) tape.ticks.splice(0, tape.ticks.length - 900); }
      const ll = tape.liqs[tape.liqs.length - 1];
      if (!ll || now - ll[0] >= 5000) { tape.liqs.push([now, d.liq]); if (tape.liqs.length > 180) tape.liqs.shift(); }
      tape.lastLiq = d.liq;
      d = pagePriced(d, tape, now);   // the open tab's fresher read drives the panel, as in a lite pass (no snap back to the older API price)
      if (d.price !== tape.lastPrice) { tape.lastPrice = d.price; tape.priceChangedAt = now; }
    }
    maybe(tape, 'trades', cfg.flowEvery * 1000, () => pullTrades(tape));
    maybe(tape, 'candles', 60000, () => pullCandles(tape));   // minute bars polled once a minute: no information lost, one GT call a minute freed
    if (cfg.risk !== 'off') maybe(tape, 'rug', 120000, () => pullRug(tape));
    maybe(tape, 'info', 180000, () => pullInfo(tape));
    maybe(tape, 'journal', 15000, () => resolveJournal(tape, d));
    maybe(tape, 'twins', 1000, () => scanTwins(tape, now));   // chart twins: rescan every second on the live window

    const base = evaluate(tape, d, cfg, now);
    const hold = await holdOf(mint);
    let sig, reasons, holdInfo = null, levels = null;
    if (hold) {
      tape.mem.buy = {};
      const prevPeak = await peakOf(mint), h = holdEval(base, d, hold, prevPeak, cfg, now, tape.mem.hold);
      if (h.hold.peak > prevPeak) { peakCache[mint] = h.hold.peak; chrome.storage.local.set({ ['peak_' + mint]: h.hold.peak }); }
      sig = h.signal; reasons = [...h.reasons.map(txt => ({ txt })), ...base.why.slice(0, 4)]; holdInfo = h.hold; levels = h.levels;
      if (hold.paper && sig === 'SELL' && holdCache[mint] === hold) {   // the autopilot's own position: book the trade and free the hold
        holdCache[mint] = null;   // freed before any await, so an overlapping lite pass cannot book the same exit twice
        await ensurePaper(); paperClose(P, mint, d.mc, h.hold.exitImp, now, hold); await savePaper();
        chrome.storage.local.remove(['hold_' + mint, 'peak_' + mint]).catch(() => {});
      }
    } else {
      tape.mem.hold = {};
      const b = settleBuy(base, cfg, now, tape.mem.buy);   // BUY must last a moment and is kept through small dips
      sig = b.signal; reasons = [...(b.note ? [{ txt: b.note, warn: true }] : []), ...(base.gate ? [{ txt: base.gate, warn: true }] : []), ...base.why.slice(0, 8)];
      if (sig === 'BUY' && d.mc > 0) {   // paper autopilot (opt-in): open at this market cap; the exit engine takes over next tick
        await ensurePaper();
        if (paperShouldOpen(mint, P, hold, cfg, now)) {
          paperRecordOpen(P, { mint, sym: d.symbol, entryMc: d.mc, sizeUsd: cfg.posUsd, why: base.why.slice(0, 2).map(w => w.txt).join('; ') }, now);
          const rec = { entryMc: d.mc, text: 'paper ' + cfg.posUsd, since: now, paper: true };
          holdCache[mint] = rec; chrome.storage.local.set({ ['hold_' + mint]: rec }).catch(() => {});
          await savePaper();
        }
      }
    }
    if (S.mint !== mint) return;
    const prev = tape.sig; tape.sig = sig + (hold ? ':h' : '');
    if (!hold && sig === 'BUY' && prev !== 'BUY') logSignal('BUY', tape, d, base);
    if (!hold && sig === 'SELL' && prev !== 'SELL') logSignal('SELL', tape, d, base).then(e => { if (e) tape.watchSell = e; });
    if (hold && sig === 'SELL' && prev !== 'SELL:h') { logSignal('SELL', tape, d, base).then(e => { if (e) tape.watchSell = e; }); notifyExit(d, reasons); }
    if (hold && sig === 'BUY MORE' && prev !== 'BUY MORE:h') logSignal('ADD', tape, d, base);
    if (tape.watchSell) { trackAfter(tape.watchSell, d.price, now); if (tape.watchSell.after.done) { jSave(); tape.watchSell = null; } }   // did price pump after the SELL?
    badge(sig);
    // Anchor the page price tap: the content script locks onto the element whose text sits near this price.
    if (activeTabId.id != null && d.price > 0) chrome.tabs.sendMessage(activeTabId.id, { type: 'PAGE_ANCHOR', mint, price: d.price }).catch(() => {});
    const f = base.flow, list = await jLoad();
    if (S.mint !== mint) return;   // the user switched coins while we were reading storage: drop this result
    setState({
      status: 'ok', pageOnly: false, signal: sig, score: base.score, thr: base.thr, agree: base.agree, dq: base.dq, reasons, data: d, plan: base.plan,
      risk: base.risk ? { level: base.risk.level, flags: base.risk.flags, rugged: base.risk.rugged } : tape.rug ? { level: tape.rug.level, flags: [], rugged: false } : null,
      holders: tape.holders, hold: holdInfo, levels, chart: base.chart, model: tape.model, ind: base.ind, coinQ: coinQuality(tape.candles, now), twins: tape.twins,
      flow: f.f60 ? { f15: f.f15, f60: f.f60, f300: f.f300, on: f.haveFlow, lag: f.lag, gap: !!tape.gap && now - tape.gap < 120000 } : null,
      priceAge: (now - tape.priceChangedAt) / 1000, pageAge: tape.pageTicks.length ? (now - tape.pageTicks[tape.pageTicks.length - 1][0]) / 1000 : null,
      health: F.health(), journal: { buy: jStats(list, 'BUY'), sell: jStats(list, 'SELL'), add: jStats(list, 'ADD') }, updated: now
    });
  } finally {
    if (lite) {
      liteBusy = false;
      if (liteAgain && !busy) { liteAgain = false; refresh(true).catch(() => {}); }
    } else {
      busy = false;
      if (liteAgain) { liteAgain = false; refresh(true).catch(() => {}); }
    }
  }
}

async function tick() {
  clearTimeout(timer);
  if (!ports.size) return;                          // panel closed: stop polling and learning
  const t0 = Date.now();
  await ensureCfg();
  await loadLearn();
  every('save', LEARN.flushMs, saveLearn);          // background tasks: never block the price loop below
  every('fit', LEARN.refitMs, refitLearn);
  every('wallet', 60000, syncWallet);
  every('newpairs', 30000, watchNewPairs);            // the pair watcher: one GeckoTerminal call every 30 s (budget: ~24 of 26/min with trades at 3 s)
  const s = await getState();
  lastTickAt = Date.now();
  if (s.mint && !s.paused) await refresh().catch(() => {});
  clearTimeout(timer);                              // other ticks may have queued one meanwhile: keep a single chain
  if (ports.size) timer = setTimeout(tick, Math.max(0, cfg.interval * 1000 - (Date.now() - t0)));
}

// ---------- coin / tab tracking ----------
async function setMint(mint) {
  const s = await getState();
  if ((s.mint || null) === (mint || null)) return tick();
  T = null; lastBadge = undefined; badge(null); persistAt = 0;   // persist the switch at once so a worker restart cannot bring the old coin back
  setState({ status: mint ? 'loading' : 'nocoin', mint: mint || null, signal: null, data: null, reasons: [], paused: false }, true);
  tick();
}
async function checkTab(tabId) {
  activeTabId.id = tabId;   // the page price tap is anchored to this tab only
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !siteOf(tab.url)) return setState({ paused: true });   // not a supported trading site: pause polling
  setState({ paused: false });
  let mint = coinFromUrl(tab.url);   // the address bar is the main source (sites.js)
  if (!mint) mint = (await chrome.tabs.sendMessage(tabId, { type: 'GET_COIN' }).catch(() => null))?.mint || null;   // fallback: ask the page
  setMint(mint);
}

chrome.action.onClicked.addListener(t => chrome.sidePanel.open({ tabId: t.id }));
chrome.tabs.onActivated.addListener(({ tabId }) => checkTab(tabId));
// coin changes inside a single-page app, and pages that were open before this worker started
chrome.tabs.onUpdated.addListener((id, info, tab) => { if (tab.active && ports.size && (info.url || info.status === 'complete')) checkTab(id); });
chrome.storage.onChanged.addListener((c, area) => {
  if (area !== 'local') return;
  if (c.cfg) { cfg = loadCfg(c.cfg.newValue); cfgLoaded = true; tick(); syncWallet().catch(() => {}); }
  for (const k in c) {
    if (k.startsWith('hold_')) {
      holdCache[k.slice(5)] = c[k].newValue || null;
      if (!c[k].newValue) chrome.storage.local.remove('sellnot_' + k.slice(5)).catch(() => {});   // the hold is gone: its SELL-notified flag goes with it
    }
    else if (k.startsWith('peak_')) peakCache[k.slice(5)] = c[k].newValue || 0;
  }
  if (Object.keys(c).some(k => k.startsWith('hold_'))) syncAlarm();
});
chrome.runtime.onConnect.addListener(port => {
  ports.add(port);
  port.onMessage.addListener(() => {});             // pings from the panel keep the worker awake
  port.onDisconnect.addListener(() => { ports.delete(port); if (!ports.size) { clearTimeout(timer); clearTimeout(liteTimer); liteTimer = null; saveLearn(); } });
  chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([t]) => (t ? checkTab(t.id) : null)).finally(tick);
});
// A page tick re-prices the panel at most ~4 times a second — and never drops the newest tick: while the 250 ms
// window is still open a trailing call runs at its end and reads whatever is on the tape then. A lite pass may run
// while a full pass waits on the network, so the panel keeps following the page during a slow poll.
function queueLite() {
  if (!ports.size) return;
  const wait = 250 - (Date.now() - lastLiteAt);
  if (wait > 0) { if (!liteTimer) liteTimer = setTimeout(() => { liteTimer = null; queueLite(); }, wait); return; }
  lastLiteAt = Date.now();
  refresh(true).catch(() => {});
}
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.type === 'PAGE' && sender.tab?.active && siteOf(m.url)) { setState({ paused: false }); setMint(coinFromUrl(m.url) || (B58.test(m.dom || '') ? m.dom : null)); }
  else if (m.type === 'COIN_DETECTED' && sender.tab?.active) setMint(m.mint);   // older page script
  else if (m.type === 'GET_STATE') { getState().then(reply); return true; }
  else if (m.type === 'REFRESH_NOW') { if (T) T.due = {}; tick(); }
  else if (m.type === 'PAGE_TICK') {   // the open tab's own price display, via the content script's read-only tap
    if (!S.paused && m.mint === S.mint && m.price > 0 && sender.tab?.id === activeTabId.id) {
      const tape = T && T.mint === m.mint ? T : null;
      if (tape) {
        const pt = tape.pageTicks ??= [], t = Math.min(+m.t || Date.now(), Date.now());
        if (!pt.length || t > pt[pt.length - 1][0]) { pt.push([t, +m.price]); if (pt.length > 90) pt.splice(0, pt.length - 90); }
        queueLite();   // a lite re-price: up to ~4 a second, with a trailing call so the newest tick always lands
      }
    }
  }
  else if (m.type === 'NEW_PAIRS_NOW') {   // Refresh on the pair watcher: do not wait for the minute. One check at a time: one already running IS the refresh
    const c = (clocks.newpairs ??= { due: 0, busy: false });
    if (c.busy) reply({ ok: true, running: true });   // a fetch is already out (the clock's or an earlier tap): it writes the fresh list in a moment
    else { c.busy = true; watchNewPairs().then(n => reply({ ok: true, n }), e => reply({ ok: false, why: e?.message || '' })).finally(() => { c.busy = false; }); }
    return true;
  }
});
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'hold') checkHeld(); });
syncAlarm();   // a hold saved before this update, or after a worker restart, still gets its background check
