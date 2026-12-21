// MintPulse v3 - data feeds. Every network call lives here.
// Each host has its own request budget and back-off, so a rate limit on one source (say GeckoTerminal)
// never freezes the others. Public limits: DexScreener 300/min, GeckoTerminal 30/min, RugCheck 3/s keyless-friendly.
const H = { dex: { cap: 270 }, gt: { cap: 26 }, rug: { cap: 20 }, rpc: { cap: 20 } };
for (const k in H) Object.assign(H[k], { calls: [], backoff: 0, lat: null, okAt: 0, err: null, fails: 0, bstatus: 429 });
export const health = () => Object.fromEntries(Object.entries(H).map(([k, h]) => [k, { lat: h.lat, okAt: h.okAt, err: h.err, wait: Math.max(0, h.backoff - Date.now()) }]));
export const canCall = k => Date.now() >= H[k].backoff && H[k].calls.filter(t => t > Date.now() - 60000).length < H[k].cap;
// A host that fails is paused 1 s, 2 s, 4 s ... up to 10 s, instead of a timeout on every second. A 429 pauses for its Retry-After.
const holdOff = (h, ms, status) => { h.backoff = Date.now() + ms; h.bstatus = status; };
const backoffMs = h => Math.min(10000, 1000 * 2 ** Math.min(4, h.fails++));

async function http(k, url, headers, body) {
  const h = H[k], now = Date.now();
  if (now < h.backoff) throw Object.assign(new Error('backing off'), { status: h.bstatus, local: true });
  h.calls = h.calls.filter(t => t > now - 60000);
  if (h.calls.length >= h.cap) throw Object.assign(new Error('request budget used'), { status: 429, local: true });
  h.calls.push(now);
  const t0 = performance.now();
  try {
    const r = await fetch(url, { cache: 'no-store', headers, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) });
    h.lat = Math.round(performance.now() - t0);
    if (r.status === 429) { const ra = +r.headers.get('retry-after'); holdOff(h, ra > 0 ? ra * 1000 : 30000, 429); throw Object.assign(new Error('HTTP 429'), { status: 429 }); }
    if (r.status >= 500) { holdOff(h, backoffMs(h), 503); throw Object.assign(new Error('HTTP ' + r.status), { status: 503 }); }
    if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status });
    const j = await r.json(); h.okAt = Date.now(); h.err = null; h.fails = 0; return j;
  } catch (e) { h.err = e.message || String(e);
    if (!e.status) holdOff(h, e.name === 'TimeoutError' ? 2000 : backoffMs(h), 503);   // a timeout is usually a slow network, not an outage: a flat short pause instead of a ramp that ends in long ones
    throw e; }
}

// ---------- DexScreener (price, liquidity, market cap, 5m counts) ----------
const DEX = 'https://api.dexscreener.com';
const pairsOf = j => (Array.isArray(j) ? j : j?.pairs || (j?.pair ? [j.pair] : [])).filter(p => p && (!p.chainId || p.chainId === 'solana'));
const byLiq = ps => ps.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
export async function discover(addr) {   // find the deepest pool for a mint; Axiom /meme/ URLs carry a pair address instead
  let ps = [];
  for (const u of [`${DEX}/token-pairs/v1/solana/${addr}`, `${DEX}/latest/dex/tokens/${addr}`, `${DEX}/latest/dex/pairs/solana/${addr}`]) {
    try { ps = pairsOf(await http('dex', u)); } catch (e) { if (e.status === 429) throw e; }
    if (ps.length) break;
  }
  byLiq(ps); return { best: ps[0] || null, all: ps };
}
export const dexPair = async pair => pairsOf(await http('dex', `${DEX}/latest/dex/pairs/solana/${pair}`))[0] || null;
export const dexTokens = async mints => pairsOf(await http('dex', `${DEX}/tokens/v1/solana/${mints.join(',')}`));
export const parse = p => {
  const mc = +p.marketCap || 0, fdv = +p.fdv || 0;
  return {
    symbol: p.baseToken?.symbol || '?', base: p.baseToken?.address || null, pair: p.pairAddress, dex: p.dexId || '',
    price: +p.priceUsd || 0, liq: p.liquidity?.usd || 0,
    mc: mc || fdv, fdv,   // mc falls back to FDV only when DexScreener publishes no market cap; mcFromFDV says when it did
    mcFromFDV: !(mc > 0) && fdv > 0,
    vol5: p.volume?.m5 || 0, vol1h: p.volume?.h1 || 0, buys: p.txns?.m5?.buys || 0, sells: p.txns?.m5?.sells || 0,
    ch5: p.priceChange?.m5 ?? null, ch1h: p.priceChange?.h1 ?? null, created: p.pairCreatedAt || 0
  };
};

// ---------- GeckoTerminal (individual trades, 1m candles, holder spread) ----------
const GT = 'https://api.geckoterminal.com/api/v2/networks/solana', GTH = { accept: 'application/json;version=20230302' };
export const gtTrades = pair => http('gt', `${GT}/pools/${pair}/trades`, GTH);   // last 300 trades, includes buyer/seller wallet
export function parseTrades(j, base) {   // direction is read from the token addresses, so it holds whichever side GeckoTerminal calls "base"
  return (j?.data || []).map(x => {
    const a = x.attributes || {}, t = Date.parse(a.block_timestamp);
    const toB = base ? a.to_token_address === base : a.kind === 'buy', fromB = base ? a.from_token_address === base : a.kind === 'sell';
    if (!t || !(toB || fromB)) return null;
    const p = +(toB ? a.price_to_in_usd : a.price_from_in_usd);
    return { id: x.id || `${a.tx_hash}:${a.kind}`, t, s: toB ? 'b' : 's', usd: +a.volume_in_usd || 0, p: p > 0 ? p : 0, w: a.tx_from_address || '' };
  }).filter(Boolean);
}
export async function gtCandles(pair, limit = 120) {   // [ts,o,h,l,c,v] oldest first
  const j = await http('gt', `${GT}/pools/${pair}/ohlcv/minute?aggregate=1&limit=${limit}&currency=usd&token=base`, GTH);
  return (j?.data?.attributes?.ohlcv_list || []).map(r => r.map(Number)).sort((a, b) => a[0] - b[0]);
}
export async function gtHolders(mint) {   // optional: only present when GeckoTerminal has holder data for the token
  const hd = (await http('gt', `${GT}/tokens/${mint}/info`, GTH))?.data?.attributes?.holders;
  return hd ? { count: hd.count ?? null, top10: hd.distribution_percentage?.top_10 ?? null } : null;
}

// ---------- new pairs (GeckoTerminal new pools, newest first) for the pair watcher ----------
export async function newPools() { return parseNewPools(await http('gt', `${GT}/new_pools`, GTH)); }
export function parseNewPools(j) {   // fields read leniently; rows without a pair or a token address are dropped
  return (j?.data || []).map(p => {
    const a = p.attributes || {}, rel = p.relationships || {}, tx = a.transactions?.m5 || {}, ch = a.price_change_percentage?.m5;
    return { pair: a.address || null, base: String(rel.base_token?.data?.id || '').replace(/^solana_/, '') || null, name: a.name || '', dex: String(rel.dex?.data?.id || ''),
      created: Date.parse(a.pool_created_at) || 0, liq: +a.reserve_in_usd || 0, fdv: +a.fdv_usd || 0, vol5: +a.volume_usd?.m5 || 0,
      buys: tx.buys || 0, sells: tx.sells || 0, ch5: ch != null && ch !== '' ? +ch : null };
  }).filter(x => x.pair && x.base);
}

// ---------- RugCheck (mint/freeze authority, holder concentration, LP, rugged flag) ----------
export async function rugReport(mint, key) {
  return parseRug(await http('rug', `https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`, key ? { 'X-API-KEY': key } : undefined));
}
export function parseRug(j) {   // defensive: field names are read leniently so a small API change degrades to "unknown", not a crash
  if (!j || typeof j !== 'object') return null;
  const risks = (Array.isArray(j.risks) ? j.risks : []).map(r => ({ name: String(r?.name || ''), level: String(r?.level || '').toLowerCase(), desc: String(r?.description || r?.value || '') }));
  const raw = typeof j.score === 'number' ? j.score : null, norm = typeof j.score_normalised === 'number' ? j.score_normalised : null;
  const level = norm != null ? (norm > 40 ? 'danger' : norm >= 21 ? 'warn' : 'good')
    : raw != null ? (raw > 5000 ? 'danger' : raw >= 1000 ? 'warn' : 'good')
    : risks.some(r => r.level === 'danger' || r.level === 'error') ? 'danger' : risks.some(r => r.level === 'warn') ? 'warn' : 'good';
  const has = re => risks.some(r => re.test(r.name));
  return { level, score: norm ?? raw, rugged: j.rugged === true, mintAuth: has(/mint authority/i), freezeAuth: has(/freeze authority/i), lpLocked: j.lpLockedPct ?? null, risks, at: Date.now() };
}



// ---------- Wallet check: token balances of a public address (read-only; never a key or a seed phrase) ----------
const RPC = 'https://api.mainnet-beta.solana.com', TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];   // classic SPL and Token-2022
export async function walletBalances(owner) {   // Map mint -> amount held (only amounts above zero). Both token programs in one batched call.
  const bal = new Map();
  const body = TOKEN_PROGRAMS.map(programId => ({ jsonrpc: '2.0', id: programId, method: 'getTokenAccountsByOwner', params: [owner, { programId }, { encoding: 'jsonParsed' }] }));
  const j = await http('rpc', RPC, { 'content-type': 'application/json' }, body);
  const replies = Array.isArray(j) ? j : [j];   // a batch comes back as an array; tolerate a single reply
  for (const r of replies) {
    if (r?.error) throw new Error('RPC: ' + (r.error.message || 'error'));
    for (const a of r?.result?.value || []) {
      const info = a.account?.data?.parsed?.info, amt = +info?.tokenAmount?.uiAmount || 0;
      if (info?.mint && amt > 0) bal.set(info.mint, (bal.get(info.mint) || 0) + amt);
    }
  }
  return bal;
}
export async function mintPrices(mints) {   // USD price of each mint from its deepest pool (30 mints per call)
  const px = {}, liq = {};
  for (let i = 0; i < mints.length; i += 30) {
    for (const p of await dexTokens(mints.slice(i, i + 30))) {
      const m = p.baseToken?.address, l = p.liquidity?.usd || 0;
      if (m && l >= (liq[m] ?? -1)) { liq[m] = l; px[m] = +p.priceUsd || 0; }
    }
  }
  return px;
}
