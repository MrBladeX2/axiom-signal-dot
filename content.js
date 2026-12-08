// Axiom Signal Dot - content script (the "eyes"). It only reports the page address; it never changes the page.
//
// The extension reads the coin from the address bar (see sites.js), so this script has two small jobs:
//  1. Tell the extension whenever the page address changes. These sites swap coins without reloading the page.
//  2. DOM fallback: when a token page has no address in its URL, look for one in the page
//     (data-address / data-mint attributes or a Solscan token link). Edit DOM_SELECTORS if a site restructures its header.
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

// Lets the background re-ask when the user switches back to this tab.
chrome.runtime.onMessage.addListener((m, _s, reply) => { if (m.type === 'GET_COIN') reply({ mint: needsDom() ? domCoin() : null }); });
check(true);
