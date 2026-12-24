// MintPulse - content script (the "eyes"). It reports the page address and, since 3.4, reads the live price
// from the page's own display. It never changes the page.
//
// The extension reads the coin from the address bar (see sites.js), so this script has three small jobs:
//  1. Tell the extension whenever the page address changes. These sites swap coins without reloading the page.
//  2. DOM fallback: when a token page has no address in its URL, look for one in the page
//     (data-address / data-mint attributes or a Solscan token link). Edit DOM_SELECTORS if a site restructures its header.
//  3. Price tap: the worker anchors it once a second with the price it already has; an element whose whole text is
//     one price-like number within 30% of that anchor, and that keeps changing, is the coin's price display. Every
//     change is sent to the worker, so the signal reacts at the page's speed instead of the poll speed. Read-only.
//
// It is passive: no overlays, no clicks, and it never reads or touches other extensions' panels, so it can sit next to
// paper-trading extensions (Simora, Tackers, UNREALIZED, Tracer ...) on the same page.
//
// SPA navigation: this script lives in an isolated world, so it cannot intercept the page's own history.pushState calls.
// It combines the Navigation API, popstate/hashchange and a cheap 500 ms address check. The background worker also
// listens to tab URL changes, so detection still works if this script has not loaded yet.
const ANY_B58 = /[1-9A-HJ-NP-Za-km-z]{32,44}/, B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TOKEN_PATH = /^\/(t|meme|token|coin|pair|trade)(\/|$)/;
const DOM_SELECTORS = ['[data-address]', '[data-mint]', 'a[href*="solscan.io/token/"]'];

const needsDom = () => TOKEN_PATH.test(location.pathname) && !ANY_B58.test(location.pathname + location.search);
function domCoin() {
  for (const sel of DOM_SELECTORS)
    for (const el of document.querySelectorAll(sel)) {
      const hit = [el.dataset?.address, el.dataset?.mint, ...String(el.href || '').split(/[/?#]/)].find(v => v && B58.test(v));
      if (hit) return hit;
    }
  return null;
}

let last;
function check(force) {
  const dom = needsDom() ? domCoin() : null, key = location.href + '|' + dom;
  if (!force && key === last) return;
  last = key;
  try { chrome.runtime.sendMessage({ type: 'PAGE', url: location.href, dom }).catch(() => {}); } catch (e) {}
}

// Throttle (not debounce): a page that updates prices all day must still get checked. Only needed for the DOM fallback.
let pending = 0;
new MutationObserver(() => { if (!pending && needsDom()) pending = setTimeout(() => { pending = 0; check(); }, 400); })
  .observe(document.documentElement, { childList: true, subtree: true });
window.navigation?.addEventListener('currententrychange', () => check());
addEventListener('popstate', () => check());
addEventListener('hashchange', () => check());
setInterval(check, 500);

// ---------- price tap: the open tab's own price display ----------
const PRICE_RE = /^\$?\s?(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)$/;
const TICK_MS = 250;   // at most ~4 ticks a second; a change inside the window is sent when it ends (a trailing call), never dropped
let anchor = null, locked = null, lastSent = 0, lastVal = null, scanPending = 0, queued = 0;
const cand = new Map();   // guess mode: elements seen changing, until one qualifies as the price
const val = t => { const m = PRICE_RE.exec(String(t).trim()); if (!m) return null; const n = +m[0].replace(/[$,\s]/g, ''); return n > 0 ? n : null; };
const near = (n, a) => a > 0 && n >= 0.7 * a && n <= 1.4 * a;
const guessOk = n => n > 0 && !!anchor && anchor.price === 0 && Date.now() - anchor.at < 15000;

function tap(el) {   // read the locked element again; unlock when it stops holding a plausible price
  const n = val(el.textContent), a = anchor?.price || 0;
  if (n == null || (a > 0 ? !near(n, a) : !guessOk(n))) { locked = null; lastVal = null; return; }
  if (n === lastVal) return;
  const now = Date.now(), wait = lastSent + TICK_MS - now;
  if (wait > 0) {   // inside the throttle window: send the newest value when it ends instead of dropping it
    if (!queued) queued = setTimeout(() => { queued = 0; try { tapEl(); } catch (e) {} }, wait);
    return;
  }
  lastVal = n; lastSent = now;
  try { chrome.runtime.sendMessage({ type: 'PAGE_TICK', mint: locked.mint, price: n, t: now }).catch(() => {}); } catch (e) {}
}
function tapEl() {   // the locked element: drop the lock if it left the page, else read it
  if (!locked) return;
  if (!document.contains(locked.el)) { locked = null; lastVal = null; return; }
  tap(locked.el);
}
function consider(el) {
  if (locked || !el || el.nodeType !== 1 || !document.contains(el)) return;
  const n = val(el.textContent);
  if (n == null) return;
  const a = anchor?.price || 0;
  if (a > 0) {   // verified anchoring: only a value near the API price can be the coin
    if (!near(n, a)) return;
    locked = { el, mint: anchor.mint }; tap(el); return;
  }
  // guess mode (the APIs have not indexed this pair yet): no price to anchor on, so only trust an element
  // whose whole text is one price-like number that has been seen changing. The worker marks the result
  // page-only: it drives the chart and momentum, never a BUY or SELL.
  if (!guessOk(n)) return;
  const c = cand.get(el) || { last: n, changes: 0 };
  if (c.last !== n) { c.changes++; c.last = n; }
  cand.set(el, c);
  if (cand.size > 80) cand.clear();
  if (c.changes >= 2) { locked = { el, mint: anchor.mint, guess: true }; tap(el); }
}
function scanFrom(records) {
  if (!anchor || Date.now() - anchor.at > 15000) { locked = null; return; }   // no fresh anchor: do not guess
  if (locked) { tapEl(); return; }
  const els = new Set();
  for (const r of records || []) {
    if (r.type === 'characterData' && r.target?.parentElement) els.add(r.target.parentElement);
    if (r.target?.nodeType === 1) els.add(r.target);
    for (const n of r.addedNodes || []) { if (n.nodeType === 1) els.add(n); else if (n.parentElement) els.add(n.parentElement); }
  }
  let seen = 0;
  for (const el of els) { if (++seen > 300 || locked) break; consider(el); }
}
const priceObs = new MutationObserver(rs => {
  if (locked) {   // a locked price is read the moment its own text changes: tap() throttles sends and carries the newest value with a trailing call
    if (rs.some(r => locked.el.contains(r.target))) { try { tapEl(); } catch (e) {} }
    else if (!document.contains(locked.el)) { locked = null; lastVal = null; }
    if (locked) return;
  }
  if (scanPending) return;
  scanPending = setTimeout(() => { scanPending = 0; try { scanFrom(rs); } catch (e) {} }, 150);
});
priceObs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
setInterval(() => { try { scanFrom([]); } catch (e) {} }, 1000);   // catch-up when mutations were missed or after an unlock

// Lets the background re-ask when the user switches back to this tab.
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m.type === 'GET_COIN') reply({ mint: needsDom() ? domCoin() : null });
  else if (m.type === 'PAGE_ANCHOR' && m.price >= 0) {   // the worker's own price; 0 means "follow, not verified yet" (guess mode)
    const p = +m.price || 0;
    if (!anchor || anchor.mint !== m.mint) { locked = null; lastVal = null; cand.clear(); }
    anchor = { mint: m.mint, price: p, at: Date.now() };
    if (p > 0 && locked) { const n = val(locked.el.textContent); if (n == null || !near(n, p)) { locked = null; lastVal = null; cand.clear(); } }
    scanFrom([]); reply({});
  }
});
check(true);
