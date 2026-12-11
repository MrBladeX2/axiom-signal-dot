// Run: node test/sites.test.mjs
// Checks which pages count as a coin page on each supported site, and that look-alike or non-coin pages do not.
// GMGN's /sol/token/<address> and DexScreener's /solana/<pair> were confirmed from public pages. For Terminal (trade.padre.gg),
// Photon and BullX the exact token-page paths are not documented anywhere I could find, so detection there is deliberately
// lenient (any Solana address in the path or in an address/token/mint parameter). A wrong guess shows as "no market data", never a crash.
import assert from 'node:assert/strict';
import { siteOf, coinFromUrl, B58, OPEN } from '../sites.js';

let fails = 0;
const test = (name, fn) => { try { fn(); console.log('ok   ' + name); } catch (e) { fails++; console.log('FAIL ' + name + '\n     ' + e.message); } };
const MINT = 'DAauoRhXGTdPEQZvimj81ahwMT54i4QsCXX6aR7fZDWr', PUMP = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump', PAIR = 'A13BWj1t5TfDhmactFFKkBA7cmRUf9ryHbTHzUMJiUdb';
const EVM = '0x22af33fe49fd1fa80c7149773dde5890d3c76f3b';

test('test addresses are valid Solana addresses', () => { for (const a of [MINT, PUMP, PAIR]) assert.ok(B58.test(a), a); assert.ok(!B58.test(EVM)); });
test('siteOf names the supported sites and rejects look-alikes', () => {
  for (const [u, id] of [['https://axiom.trade/', 'axiom'], ['https://www.axiom.trade/pulse', 'axiom'], ['https://gmgn.ai/', 'gmgn'], ['https://trade.padre.gg/', 'terminal'],
    ['https://photon-sol.tinyastro.io/en/discover', 'photon'], ['https://neo.bullx.io/terminal', 'bullx'], ['https://dexscreener.com/solana/' + PAIR, 'dexscreener']]) assert.equal(siteOf(u)?.id, id, u);
  for (const u of ['https://axiom.trade.evil.com/meme/' + PAIR, 'https://evil.com/?u=axiom.trade', 'https://notgmgn.ai/', 'http://padre.gg.attacker.io/', 'chrome://extensions', 'javascript:alert(1)', 'not a url', '', undefined, null])
    assert.equal(siteOf(u), null, String(u));
});
test('Axiom: /meme/<pair> and /t/<mint>', () => {
  assert.equal(coinFromUrl(`https://axiom.trade/meme/${PAIR}`), PAIR);
  assert.equal(coinFromUrl(`https://axiom.trade/t/${MINT}?chain=sol`), MINT);
  assert.equal(coinFromUrl('https://axiom.trade/pulse'), null); assert.equal(coinFromUrl('https://axiom.trade/'), null);
});
test('GMGN: /sol/token/<address> only, invite-code links handled', () => {
  assert.equal(coinFromUrl(`https://gmgn.ai/sol/token/${MINT}`), MINT);
  assert.equal(coinFromUrl(`https://gmgn.ai/sol/token/${PUMP}?tab=chart`), PUMP);
  assert.equal(coinFromUrl(`https://gmgn.ai/sol/token/AbC123xy_${MINT}`), MINT);
  assert.equal(coinFromUrl(`https://www.gmgn.ai/sol/token/${MINT}`), MINT);
  assert.equal(coinFromUrl(`https://gmgn.ai/sol/address/${MINT}`), null, 'wallet pages are not coins');
  assert.equal(coinFromUrl(`https://gmgn.ai/eth/token/${EVM}`), null); assert.equal(coinFromUrl(`https://gmgn.ai/base/token/${EVM}`), null);
  assert.equal(coinFromUrl('https://gmgn.ai/'), null); assert.equal(coinFromUrl('https://gmgn.ai/sol/token/'), null);
});
test('Terminal (Padre): a Solana address in the path, other chains and non-coin pages ignored', () => {
  assert.equal(coinFromUrl(`https://trade.padre.gg/trade/solana/${PAIR}`), PAIR);
  assert.equal(coinFromUrl(`https://trade.padre.gg/trade/solana/${PUMP}`), PUMP);
  assert.equal(coinFromUrl(`https://trade.padre.gg/trade/base/${EVM}`), null);
  assert.equal(coinFromUrl('https://trade.padre.gg/rk/whalemode'), null); assert.equal(coinFromUrl('https://trade.padre.gg/rewards'), null);
});
test('Photon and BullX', () => {
  assert.equal(coinFromUrl(`https://photon-sol.tinyastro.io/en/lp/${PAIR}?handle=abc`), PAIR);
  assert.equal(coinFromUrl('https://photon-sol.tinyastro.io/en/memescope'), null);
  assert.equal(coinFromUrl(`https://neo.bullx.io/terminal?chainId=1399811149&address=${MINT}`), MINT);
  assert.equal(coinFromUrl(`https://neo.bullx.io/terminal?chainId=56&address=${MINT}`), null, 'other chains are not Solana');
  assert.equal(coinFromUrl(`https://neo.bullx.io/terminal?chainId=1&address=${EVM}`), null);
});
test('DexScreener: /solana/<pair> only', () => {
  assert.equal(coinFromUrl(`https://dexscreener.com/solana/${PAIR}`), PAIR);
  assert.equal(coinFromUrl(`https://dexscreener.com/bsc/${EVM}`), null); assert.equal(coinFromUrl('https://dexscreener.com/solana'), null);
});
test('pair watcher links read back as the same coin on the same site', () => {
  for (const id of Object.keys(OPEN)) {
    const u = OPEN[id](PAIR, MINT), want = ['gmgn', 'terminal', 'bullx'].includes(id) ? MINT : PAIR;
    assert.equal(siteOf(u)?.id, id, u); assert.equal(coinFromUrl(u), want, u);
  }
});
test('unsupported pages never produce a coin', () => {
  for (const u of [`https://example.com/meme/${PAIR}`, `https://axiom.trade.evil.com/meme/${PAIR}`, `chrome://extensions/${MINT}`, undefined, '']) assert.equal(coinFromUrl(u), null, String(u));
});

console.log(fails ? `\n${fails} test(s) FAILED` : '\nall site tests passed');
process.exit(fails ? 1 : 0);
