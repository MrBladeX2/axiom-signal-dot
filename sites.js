// Axiom Signal Dot - which trading sites it runs on, and how the coin is read from each page address.
// Pure functions: background.js uses them on the active tab's URL, test/sites.test.mjs checks them.
// To add a site: add a line to SITES, add its address to manifest.json (host_permissions and content_scripts), and add a test.
export const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;     // Solana addresses (mints and pair/pool accounts)
const SOLANA_CHAIN_ID = '1399811149';                   // BullX tags Solana pages with this chainId

export const SITES = [
  { id: 'axiom', name: 'Axiom', host: /(^|\.)axiom\.trade$/ },
  { id: 'gmgn', name: 'GMGN', host: /(^|\.)gmgn\.ai$/ },
  { id: 'terminal', name: 'Terminal', host: /^trade\.padre\.gg$/ },                 // Terminal is Padre, renamed after Pump.fun bought it
  { id: 'photon', name: 'Photon', host: /(^|\.)photon-sol\.tinyastro\.io$/ },
  { id: 'bullx', name: 'BullX', host: /(^|\.)bullx\.io$/ },
  { id: 'dexscreener', name: 'DexScreener', host: /^(www\.)?dexscreener\.com$/ }
];

const parseUrl = u => { try { return new URL(u); } catch (e) { return null; } };
export function siteOf(url) {
  const u = parseUrl(url);
  return u && /^https?:$/.test(u.protocol) ? SITES.find(s => s.host.test(u.hostname)) || null : null;
}
const segs = u => u.pathname.split('/').filter(Boolean);
const lastB58 = s => s.split('_').reverse().find(x => B58.test(x)) || null;     // GMGN invite links look like <code>_<address>
const fromParams = u => { for (const k of ['address', 'token', 'mint', 'ca', 'pair']) { const v = u.searchParams.get(k); if (v && B58.test(v)) return v; } return null; };

// Returns the Solana address of the coin on screen (a mint, or a pair address: the data layer accepts both), or null.
export function coinFromUrl(url) {
  const u = parseUrl(url), site = siteOf(url);
  if (!u || !site) return null;
  const p = segs(u);
  switch (site.id) {
    case 'gmgn':          // /sol/token/<address>. Wallet pages (/sol/address/...) and other chains are not coins.
      return p[0] === 'sol' && p[1] === 'token' && p[2] ? lastB58(p[2]) : null;
    case 'dexscreener':   // /solana/<pair>
      return p[0] === 'solana' && p[1] && B58.test(p[1]) ? p[1] : null;
    case 'bullx': {       // /terminal?chainId=1399811149&address=<mint>
      const c = u.searchParams.get('chainId');
      if (c && c !== SOLANA_CHAIN_ID) return null;
      return fromParams(u) || p.map(lastB58).find(Boolean) || null;
    }
    default:              // axiom, terminal, photon: the address sits in the path. Ethereum/Base/BNB addresses are not base58, so they never match.
      return p.map(lastB58).find(Boolean) || fromParams(u);
  }
}



// Where the pair watcher opens a coin: the page of the site you chose in Settings. Built from the same address formats coinFromUrl reads;
// test/sites.test.mjs checks each one reads back as the coin. Whether each site then loads that page is not verified here.
export const OPEN = {
  axiom: pair => `https://axiom.trade/meme/${pair}`,
  gmgn: (pair, mint) => `https://gmgn.ai/sol/token/${mint}`,
  terminal: (pair, mint) => `https://trade.padre.gg/trade/solana/${mint}`,
  photon: pair => `https://photon-sol.tinyastro.io/en/lp/${pair}`,
  bullx: (pair, mint) => `https://neo.bullx.io/terminal?chainId=${SOLANA_CHAIN_ID}&address=${mint}`,
  dexscreener: pair => `https://dexscreener.com/solana/${pair}`
};
