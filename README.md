# MintPulse v3.6.3

A persistent side-panel dot for the coin you are viewing on **Axiom, GMGN, Terminal (Padre), Photon, BullX or DexScreener**: green BUY, red bearish SELL, amber WAIT / early WATCH, and position-aware HOLD / SELL / BUY MORE.
It reads public market data only. No API key needed, no login, no wallet connection (an optional public address is read for balances only), no trades, and it never reads or touches any paper-trading extension (Simora included).

## Demo page: the engine in any browser (no install)

`index.html` at the repo root runs the same `engine.js` and `feeds.js` the extension runs, on live DexScreener / GeckoTerminal / RugCheck data — enter any Solana mint or pair address, watch the signal, expand `Why`, and mark a fake holding to get the exit levels. It is for testing the signal logic without Chrome's extension plumbing (no notifications, wallet check or trained model). It is not part of the extension and loads no `chrome.*` APIs.

## Install or upgrade
1. Replace the old folder's files with this folder (or load this one fresh). Chrome will ask you to approve the added sites (GMGN, Terminal, Photon, BullX, DexScreener); click Enable.
2. `chrome://extensions` > **Developer mode** > **Load unpacked** (or the reload arrow if upgrading). Chrome 116 or newer.
3. Open a coin on Axiom, click the toolbar icon. Your old settings carry over; new ones start at sensible defaults.
4. **To move it to a PC:** open the panel and tap **Make a zip**. The page it opens reads these files and downloads `mintpulse.zip`; send that file to your PC, unzip it, and load the folder with **Load unpacked**. If your browser cannot save the zip there, the same page offers a single HTML file to open on the PC instead.

## New in 3.6.3: less lag between the page and the panel, and a false rug alert fixed

**Fixes**

- **A brief DexScreener glitch no longer fires a false rug SELL on a live coin.** When a poll failed on a coin that already had market data, the worker fell into the page-only path with liquidity read as zero — against the coin's own liquidity history ($1,000+ a moment before) the engine judged that "Liquidity down 100% — possible rug" and showed a hard SELL (−99) for as long as the glitch lasted, hiding the holding card at the same time. Page-only mode now runs only for a coin that has never been indexed; a coin with data keeps its last state and shows stale / rate-limited instead.
- **No more "No market data" flash while a new pair waits to be indexed.** A clean "not indexed yet" reply set "No market data" first and the page-only state right after, once a second; now it goes straight to the page-only state (or to "No market data" when the page tap is not reading either).
- **A page tick on an unindexed pair no longer falls through to the DexScreener poll.** A lite pass assumed a data base existed; without one it ran the full poll (a discover with three DexScreener requests) up to four times a second. It now runs the page-only pass instead, with no DexScreener request of its own.

**Lag**

- **The panel no longer snaps back to the older API price every second.** After each DexScreener poll the display and the engine now keep the open tab's fresher price (when it is recent and inside the same ±40% sanity window), the same way a lite pass already did.
- **Page ticks keep updating the panel while an API poll is in flight.** Before, a page tick that arrived during a slow DexScreener call waited for the whole call (up to the 5 s timeout); a lite re-price may now run alongside it.
- **The newest page tick is never dropped.** The 250 ms throttle in the worker (and the one in the page script) used to drop a change that landed inside the window; now a trailing call applies / sends the newest value when the window ends.
- **The page script reacts at once when locked.** A locked price element is read on the mutation itself instead of after a 150 ms debounce.

## New in 3.6.2: the chart twins' live window is the 1-minute trend's window

3.6.1 rebuilt the twins' live window by hand and it had drifted from the window the 1-minute trend uses:

- **Trade USD volume was dropped.** The forming minute took trade prices without their USD volume, so its volume read zero every second. Two of the 14 features (the 3-against-15-minute volume speed-up, and 5-minute volume) were therefore always low, pulling the nearest-neighbour match toward historically quiet moments. Trade volume is now kept.
- **The page-read guards were missing.** The trend takes page ticks only from the last 5 s and throws out any read more than 40% from the API price; the twins window took every page tick from the last 130 s unchecked. Both now call one function, `liveSeries()` in engine.js, so the two windows cannot drift apart again.

No change to the score, the thresholds or the twins' read-only card.

## New in 3.6.1: the chart twins scan runs every second, on the live window

The twins scan sat on the candle clock (once a minute) and read only *closed* candles, so its numbers could not change between minute boundaries. It now runs every second, and its window is live: closed minute candles plus the forming minute built from the freshest prices (trades, the open tab's price, the API ticks), the same window the 1-minute trend uses. To be clear about every clock in the bot: the **price and signal loop is and was 1 second** (Settings > Price refresh), the trade feed polls every 3 seconds, and the candles are fetched once a minute because a minute bar only changes once a minute — the per-second readers of them (the 1-minute trend, the twins) add the forming minute from the fresher prices themselves.

## New in 3.6: chart twins — this chart against every candle you have watched

A new **Chart twins** card answers a different question from the model: not "what does a fitted rule say", but "what actually happened, historically, to charts that looked like this one?"

- **How it works.** The pooled learner already stores labelled one-minute candles from every coin you have opened: 14 chart features plus what happened next (target hit first, stop hit first, pumped). Every second the current chart's live last-16-candle window is reduced to the same 14 features, standardized against the fitted model's spread (or the pool's own when no model is fitted), and the **40 closest moments across all stored coins** are found. The card shows how many went up first, down first, pumped soon after, how many distinct coins they came from, and a **lean**: bullish or bearish when the up/down split differs by at least 15 points of the 40, otherwise "mixed — no read".
- **It is deliberately not counted in the score.** The gated learner remains the only chart-history input that moves the score, because it is the only one that has beaten chance on coins it never saw. Twins are a raw read, shown so you can judge; if the journal later shows the lean is informative, gating it into the model group would be the next step — not before.
- **Its limits, stated on the card.** Correlation from charts you have opened, not a forecast; your watched coins are a biased sample (hot coins, mostly); and a fresh install shows nothing until about 40 labelled candles exist.
- **Cost.** One scan per second on the live window (3.6.1) over the stored pool — no extra API calls.

## New in 3.5.4: while the indexers catch up, your terminal's price runs the chart

The worst wait used to be a brand-new pair: DexScreener and GeckoTerminal take a minute or two to index one, and until then the panel said "No market data" and did nothing. Now:

- **The price tap goes into guess mode.** The worker tells the page script "follow this mint, no verified price yet". With no API price to anchor on, the tap only locks onto an element whose whole text is one price-like number it has seen changing — the thing a price display does and other numbers mostly do not. Those prices flow into the chart, momentum and dip/breakout context at the page's speed, so you watch the move while the indexers catch up.
- **It can never BUY or SELL in this state, by construction.** There is no liquidity, market cap, volume or trade flow for an unindexed pair, so at most one factor group can be positive, and the two-group rule blocks BUY (and its mirror blocks SELL) — the panel shows WAIT or a WATCH setup only. RugCheck and holder info still work from the mint alone and are shown.
- **The panel says what is happening**: "The APIs have not indexed this pair yet. The chart and momentum run on your terminal's own price; flow, liquidity, market cap and the forecast wait for the indexers. Signals stay WAIT/WATCH until then." The moment DexScreener indexes the pool, the verified price takes over and the tap revalidates its lock against it.
- **Honest limits of guess mode.** With no API price to check against, a wrong element (say, a fast-changing counter that also looks like a price) could put a wrong number on the chart while waiting. The state is marked page-only and cannot trade, so the worst case is a misleading line on the sparkline for a minute or two, not a signal. Once indexing completes, everything is anchored as usual.

## New in 3.5.3: fewer self-inflicted rate limits, gentler on slow networks

Connection trouble on GeckoTerminal (which the new-pairs list, the trade feed and the candles all share) had two causes this extension could control:

- **The candle poll was half the budget for no gain.** The 1-minute candles were read every 30 s although a minute bar only changes once a minute. They are now read every 60 s, freeing one GeckoTerminal call a minute — the trade feed and the new-pairs list, the two things a rate limit actually hurts, sit further from the cap.
- **A slow network no longer spirals.** A request that timed out used to enter the same 1 s → 2 s → 4 s → … pause ramp as a hard network failure, so a sluggish connection quickly parked the whole source for up to 10 s at a time. A timeout is usually a slow response, not an outage: it now pauses that source for a flat 2 s. Hard failures (connection refused, 5xx) keep the ramp.

What no code can remove: GeckoTerminal's public limit is per IP and shared with everything else on the network, so 429s still happen; when one does, only that source pauses (for its Retry-After) and the card or the status line says so.

## New in 3.5.2: less lag between the page and the dot

Three changes aimed at the gap between what the site's chart shows and what the dot shows:

- **A page tick now re-prices the panel without any API call.** When the open tab's price moves, the worker re-runs the engine on the freshest price immediately — up to about four times a second, at zero rate cost, instead of waiting for the next one-second poll. The substituted price and market cap stay inside the same sanity window the engine applies to page ticks, so the panel never shows a price the engine would reject. The DexScreener poll (1 s) continues unchanged as the anchor for everything the page does not show.
- **A hanging API call can no longer freeze the loop for 8 seconds.** Request timeouts drop from 8 s to 5 s, so the worst-case stall between updates shrinks accordingly.
- **The panel tells you when the tap is not reading.** If the trade feed is live but the page tap is not reading the site's price element, the flow card says so and asks for the page URL. That is the honest lag state: everything then rides the APIs, which run seconds behind the chart you are looking at. If you see that line, send the URL — it is usually a one-line fix in the price reader.

## New in 3.5.1: the pair watcher checks every 30 seconds

The newest-pairs list used to refresh once a minute, so a just-launched pair could wait up to a minute before appearing. The watcher now reads GeckoTerminal's newest pools every 30 seconds — one extra call a minute, which the shared GeckoTerminal budget (26 a minute in code against the API's public 30) covers with room for the trade feed at its 3-second default. The **Refresh** button still asks right away, and two things no setting can remove: GeckoTerminal lists a new pool a little after it is created, and DexScreener takes a minute or two to index one — until it does, a freshly opened coin says "No market data" and the dot keeps retrying every second.

## New in 3.5: paper autopilot (opt-in)

A setting, **Paper autopilot: open a paper trade on BUY, close on SELL**. It is off by default. With it on:

- **BUY opens a paper position** at the current market cap, for your configured position size, as a holding marked as a paper trade. From that moment the ordinary exit engine manages it exactly like a holding you pressed the button for: stop loss, trailing stop, break-even, whale dumps, all of it.
- **A confirmed SELL closes and books it** — on screen or through the background alarm check when the tab is elsewhere — with entry, exit, gross P/L and net P/L (net of the exit price-impact estimate). The hold is freed, a 10-minute cooldown on that coin stops an instant re-entry, and only one paper trade is open at a time.
- **A card shows the book**: the open trade, the last closed trades with how long they were held and their net result, and summary stats. Under 10 closed trades it says the numbers do not mean much yet. Turning the setting off stops new entries; an open position still gets managed to its exit.
- **What it deliberately does not do: drive Simora.** It never clicks anything. Simora's panel lives on a live trading page, its layout is not something this extension can verify, and an auto-clicker on that page could as easily land on the site's real buy button — a real-money risk, not a paper one. The paper book is the extension's own, and the long-standing promise holds: it does not read, click or modify any other extension's panel. Keep Simora open on the tab and mirror the trades by hand if you want them there too.
- **Paper only, end to end.** No wallet, no keys, no order of any kind. A paper trade shows in the panel exactly like a real holding, marked "paper" in the Holding button's tooltip.

## New in 3.4: the open tab is the primary price

The API polls were the price source; the page you are looking at is faster than all of them. Now:

- **The live price is read from the open tab.** A small passive reader in the page script locks onto the element that shows the coin's price — it is anchored once a second against the price the APIs already returned, so only a number within about 30% of the known price, sitting in its own element and changing constantly, can be the lock. Every change it shows is sent to the worker (at most about 4 a second, read-only: the page is never modified). The worker appends those page ticks to the price series, so momentum, trend and the chart react at the page's speed instead of the poll speed, and a page price newer than the newest trade becomes the current price. A page read more than 40% from the API price is rejected as a wrong element, not treated as a signal. A fresh page tick also triggers an extra engine pass, at most about twice a second.
- **What does not change.** Liquidity, market cap, volume counts, the whale maths and the price-impact estimate still come from DexScreener, GeckoTerminal and RugCheck — the page does not show them, so they cannot be read from it. The API price keeps flowing as the anchor and the fallback when the tab cannot be read. If the price element is not found (a site changed its markup, or the number format is not recognised), everything behaves exactly as before.
- **You can see the source.** The LIVE badge says it in its tooltip and the flow card adds "The live price is read from this tab" when the tab is the price source.
- **Not verified against the live sites.** The reader is generic (a price-like number near the anchored price), not per-site selectors, and I could not open Axiom, GMGN, Terminal, Photon or BullX from here. The tests cover the worker and engine wiring on both sides; whether each site's price element is found needs your check on the real pages — if a site never says "read from this tab", send me its URL and coin and I will look at the reader.

## New in 3.3: tester fixes — live chart, dip entries, honest market cap

Three requests from a tester, each small and checkable:

- **A live second-by-second view.** Under the 5-second chart there is now a second sparkline of the **last 60 seconds at 1 s resolution** (price line and a short average). A badge in the header says **LIVE** in green when the newest trade and the DexScreener price are both under 15 s old, and **LAG Ns** in amber with the age when they are not — so you can see whether a seconds-level read is trustworthy before acting on it. The price cell flashes when it changes. This makes the panel's timing honest; it does not make the data faster than the indexers are (see Limits).
- **Dip entries are recognised.** A real pullback that buyers return to now scores +7 in the context group: price at least max(2%, 1.2 x the 1m ATR) and at most 15% below the 5-minute high, still above the 5-minute low, not falling over the last 15 seconds, and net buying over the last 15 seconds. A crash to a new low, or a dip nobody is buying, scores nothing. The panel shows a **DIP** tag and a "Dip entry" reason. Thresholds, the two-group rule and every safety gate are unchanged.
- **Market cap says when it is an estimate.** DexScreener sometimes publishes only FDV (total supply × price). The panel now shows `≈FDV` next to the number in that case, with an explanation on hover: the real market cap, which counts only coins actually circulating, is lower. When DexScreener publishes a real market cap it is used and nothing is added. Stops and targets are percentages, so they are unaffected either way.

## New in 3.2.2: a Refresh during a running fetch rides it

Tapping Refresh while a fetch was already out used to answer "Could not refresh now: a check is already running", which read like a failure even though fresh data was moments away. It now answers at once and the fresh list lands when that fetch completes — two quick taps cost one GeckoTerminal call, not two.

## New in 3.2.1: the two pair-watcher loose ends

- **A Refresh pushes the minute clock out.** Once a manual Refresh succeeds, the watcher's next automatic GeckoTerminal call is 60 seconds away instead of firing on its old schedule seconds later (one wasted call). A Refresh tapped while a check is already running is declined: the card says "Could not refresh now: a check is already running."
- **A failed first Refresh no longer contradicts itself.** With no list yet, a failed Refresh now shows only its reason, instead of sitting above "Loading the newest pairs...".

## New in 3.2: a Refresh button on the pair watcher

The **New Solana pairs** card now has a **Refresh** button. It asks the worker for GeckoTerminal's newest Solana pools right away — the same single call the watcher makes every minute — instead of waiting for the next minute. While the call is out the button reads "Refreshing..."; the card keeps its last list and says why if the call fails.

- The card no longer hides before the first list arrives: it says "Loading the newest pairs...", and "No new pairs came back." when GeckoTerminal answers with no rows.
- A Refresh is one call from the GeckoTerminal budget the trades and candles share (26 a minute in code, against the API's public 30); if that budget is spent, the card says so.
- No change to signals, thresholds or the learner.

## New in 3.1.2: the wallet check halves its RPC calls

The balance lookup now asks for both token programs (classic SPL and Token-2022) in **one batched request** instead of two, halving the check's calls to the public Solana RPC. This also fixed the test suite: the simulation's rapid wallet syncs were exhausting the request budget, so the last syncs of a run silently aborted. No change to signals or thresholds.

## New in 3.1.1: holdings survive a price-feed miss, SELL notices survive a restart

Two fixes in the background worker, both covered by the simulation tests:

- **A missing price no longer drops your holdings.** The wallet check priced a token whose pool was missing from DexScreener (rate limit, outage, unindexed pool) at $0 and deleted its automatic hold and peak, switching off its exit alerts while the wallet provably still held it. It also forgot any manual dismissal during the outage, so the hold snapped back on when the price returned. Now an unpriced balance is uncounted but kept: the hold stays, the panel count does not claim it is verified, and a dismissal is not forgotten.
- **A worker restart no longer replays a SELL notification.** Chrome restarts the background worker at will, and the "already notified" flag lived only in memory, so the same exit could notify you twice. The flag now lives in storage and is cleared only when the exit episode ends (HOLD or the shakeout BUY MORE); a confirming WATCH keeps it.

## New in 3.1: the trainer no longer counts noise

The extension's own code is unchanged in 3.1. What changed is the optional chart-forecast trainer (`train.py`) and the tests that guard it.

- **`train.py` used to count a noise model.** On pure random walks it switched the down side on (AUC around 0.62-0.64), and its top decile really did hit the stop 1.9x as often as its average sample. That looks like skill and is not: the stop distance comes from trailing ATR, so "stop hit first" is itself partly predictable from volatility. Raising the lift bar from 1.25x to 1.75x changed nothing, because the artefact clears every threshold.
- **It now uses the same rule as the in-panel learner.** A side counts only when the model's AUC, minus two standard errors, is above both chance and the best single feature of the same 14, also plus two errors. The uncertainty width is pinned at 300 samples, so one lucky period cannot shrink it. On the parity data that rejects both noise sides and still detects a planted pattern.
- **Fixed test harnesses.** The background simulation's fake `chrome.storage.local` had no `set` or `remove`, so six wallet and holding tests threw instead of running; they pass now. A learner test fixture claimed a 0.60 AUC cleared a 0.52 baseline, which the gate's two-standard-error margin has never allowed.
- **No change to signals, thresholds or the model group.** If you do not run `train.py`, nothing about the extension behaves differently.

## Renamed in 3.0: Axiom Signal Dot is now MintPulse

The same extension under a new name, because it reads more than Axiom. Nothing about its behaviour changed in the rename.

- **What moves.** The panel title, the notification icon's folder, the downloaded zip (`mintpulse.zip`) and the learner export's `kind` field all say MintPulse now.
- **Keep your settings: replace the files, do not move the folder.** An unpacked extension's ID comes from its folder path, and Chrome keys its storage to that ID. Overwrite the files in the folder you already load and tap the reload arrow: the ID stays, so your settings, holdings, journal and learner samples are still there. Load a folder at a different path instead and it is a new extension with empty storage.
- **Do not keep both.** Two copies both reading the same tab each show their own dot state.

## New in 2.8.5: bearish SELL and early WATCH signals

- **Bearish SELL when not holding.** A confirmed bearish score needs at least two agreeing flow, trend or volume groups, fresh data, and current selling pressure. This is exit/avoid guidance, not a short-entry signal. Rug and major liquidity-pull alerts remain immediate.
- **Early setups show WATCH.** Bullish or bearish setups below the full signal threshold are surfaced as WATCH, without changing the BUY threshold or treating them as confirmed signals.
- **Signal journal and alerts.** Non-held SELLs are journaled and followed for 60 seconds; sound alerts now include bearish SELLs.

## New in 2.8: wallet check, holding alerts for every coin, notification icon

- **Wallet check (optional): no need to tell the bot what you hold.** Paste your wallet's **public** address in Settings. Once a minute the worker asks the public Solana RPC (`api.mainnet-beta.solana.com`) for that address's token balances, prices them with DexScreener, and treats any coin worth $5 or more as held. Holding turns on by itself, so exit alerts work without pressing it. Chrome asks you to approve `api.mainnet-beta.solana.com` once after you update.
  - **Public address only.** Never paste a seed phrase or a private key. The extension cannot use them and never asks for them.
  - **Reads balances, nothing else.** No signing, no trades, no keys. Only tokens with a DexScreener pool are priced. Classic SPL and Token-2022 tokens are both read.
  - **Turning one off.** Press Holding on a coin your wallet holds and it stays off for that coin until the wallet no longer holds it. When the balance is gone, the automatic holding is removed.
  - **Detection is up to a minute late.** A buy or sale shows within about a minute.
  - **Entry is still needed for P/L.** A detected holding shows "Add your buy market cap" until you type the market cap you bought at.
  - **Paper trading is not covered.** Paper positions are not on-chain, so there is no balance to read. Use the Holding button for paper demos. There is no reader for other extensions' paper positions.
  - **Privacy.** The public RPC sees the address and your IP. DexScreener is sent only token addresses.
  - **Not verified live.** I could not call the public RPC from here. Public RPC endpoints sometimes refuse browser or extension origins; if the wallet line says "Checking your wallet..." for long, that is the likely cause.
- **Holding alerts for every held coin.** The alarm checks each held coin from storage, so changing tabs no longer stops the checks. A coin that is not on screen gets a DexScreener price check (stop loss, break-even, trailing stop, a stop blown through by 50%). It cannot see liquidity pulls or order flow, so those are judged only while the coin is on screen. Each SELL is notified once.
- **Notification icon.** `icons/icon128.png` is generated, not stored: `tools/make_icon.py` in `zip.yml`, and the Make a zip page in the browser. Both check the size before packing. A plain clone has no icon until you run `python3 tools/make_icon.py icons/icon128.png`.
- **Learner gate.** Tied scores now get average ranks in both `learn.js` and `train.py`. The noise test is unchanged; its log line shows the sample counts and the volatility and return AUCs for the down label.

## New in 2.6: pairs open on your site, slower SELLs

- **Pair watcher opens on your site.** **Open** on a new pair now opens it on the site you pick under Settings > **Open new pairs on** (Axiom by default; GMGN, Terminal, Photon, BullX or DexScreener). The dot then follows that tab. The links use the same address formats the panel already reads. They are checked against those formats in tests, but I could not open the live sites to confirm each one loads the pair.
- **SELL waits 6 seconds by default** (was 3). A soft exit must stay true for 6 s before SELL, so a dip that bounces within that time no longer sells. Saved settings from before 2.6 that still had 3 s move to 6 s; pick Instant or 3 s in Settings to change it. Hard exits (liquidity pulled, rug, crash, whale dump) still fire at once. Check the journal's "SELL: pumped +5% within 60s" line to see whether it helped.

## New in 2.5: fewer disconnects, a pair watcher, more BUYs
- **DexScreener no longer drops out on errors.** A network error, timeout or 5xx pauses that source for 1 s, then 2 s, 4 s and so on up to 10 s. Before, it retried every second, each try waiting up to 8 s. A 429 still pauses for the Retry-After time.
- **A blank reply keeps the last data.** If DexScreener returns nothing for a coin you already follow, the panel shows "stale" with the last numbers instead of "No market data".
- **Pair watcher.** While the panel is open, the worker reads GeckoTerminal's newest Solana pools once a minute. The **New Solana pairs** card lists the 10 newest with liquidity and 5-minute buys and sells. **Open** loads that pair on the site you chose in Settings, and the dot follows it.
- **More BUYs.** Balanced now needs a score of 30 (was 40). The "selling right now" gate waits for a 6% drop in 15 seconds (was 3%), since a 3% dip is ordinary memecoin noise. Aggressive and Cautious are unchanged. The journal shows whether 30 is too loose for you.

## New in 2.2: one pooled learner, pump explanations, mistake review
- **One learner for every coin.** When you open a coin, its last 1000 one-minute candles are labelled once (stop = 2.5 x its 1m ATR%, kept 8-30%; target = 1.5 x the stop; 10 candles to act; pump = a 30% rise within 10 minutes). The samples from all coins you open are pooled in `learn_samples` (rolled at 20,000) and a logistic model is refitted every 5 minutes while the panel is open, when 100 or more samples are new. It is the same fit as `train.py`, in JavaScript.
- **It only counts while it passes the held-out gate.** The first 70% of time trains, the last 30% tests, with a 10-candle gap at the cut. Same bar as `train.py`: AUC at least 0.55, and the top-10% picks must clear the cost bar on the test period. A side that fails is ignored. If the learner does not pass a side, `model.json` is used for it if it passes; otherwise nothing.
- **It learns from being wrong.** Each BUY and SELL journal entry stores the 14-feature snapshot at signal time, and once the following 10 candles are labelled, a BUY whose label is "stop first" counts as a mistake. The mistake card shows failed BUYs out of all BUYs and the features that most separate failed from worked BUYs (at least 20 of each). Bot BUYs are deliberately **not** up-weighted: they are a biased subset, so weighting them would train the learner on the bot's own choices and contaminate the test.
- **Pump explanations, not predictions.** Each pump run gets one event, described by the 14 features on the candle before it: how far above (or below) the normal level they are, and how many pumps fall in the top (or bottom) fifth against 20% normal. Shown only with 30 pumps pooled; before that the card counts them.
- **The model group only.** The learner still moves only the `model` group (+/-12), never the BUY threshold. The per-coin model is gone: it could only ever see one coin's chart.
- **Journal BUY results are net of cost**: 2% round trip plus 2x the price-impact estimate for your position size.
- **Holding alerts with the panel closed.** While a coin is held, a `chrome.alarms` check runs every 30 s (Chrome 120+; on older versions Chrome stretches it to a minute) and notifies a SELL. Every held coin is checked, even when another coin or an unsupported page is on screen: the coin on screen gets the full check, and the others get a DexScreener price check (stop loss, break-even, trailing stop, and a stop blown through by 50%). Each SELL is notified once. The price check cannot see liquidity pulls or order flow, so those are judged only while the coin is on screen. Hard exits can be about 30 s late in the background, and a soft SELL needs two checks. The notification icon is `icons/icon128.png`. The zip from `zip.yml` and the Make a zip page both include it. A plain clone loaded with Load unpacked has no icon until you run `python3 tools/make_icon.py icons/icon128.png`; without it the notification simply has no icon.

## New in 2.1: fixes for SELL-then-pump, BUY MORE, more sites
**Why SELL could fire right before a pump.** Three things in 2.0 could sell the bottom of a shakeout: one-tick spikes triggered exits at once, the 60-second flow reading stayed negative for a minute after buyers had already stepped back in, and one big sell counted as a dump even when price barely moved. 2.1 changes that:
- **Hard vs soft exits.** Hard exits still fire instantly: liquidity pulled or rugged, a 20% crash in 15 s, a whale dump while price is falling, a stop blown through by 50%. Soft exits (stop loss, break-even, trailing stop, bearish score, profit exhaustion, a whale sell with no price damage) must last the **SELL confirmation** time (Settings: Instant / 3 s / 6 s, default 6 s since 2.6). While it counts down the dot is amber and says so.
- **Absorption check.** A soft SELL is held back (amber, with the reason) while buyers are stepping in over the last 15 s and price is ticking up. It stops holding back once the loss reaches 1.25x your stop distance.
- **BUY MORE (option, on by default).** If a SELL fired and, within 5 minutes, price is up at least 5% from where it fired (or 1.5x the coin's 1m ATR, whichever is larger) with buyers behind it, the dot says **BUY MORE** and explains why. It never appears after a hard exit (a rug is not a shakeout). Turn it off in Settings.
- **The journal now follows every SELL for 60 s.** The panel shows how often a SELL was followed by a +5% pump, and suggests the 6-second confirmation if that happens often (8+ SELLs, 25%+ reversed). That gives you the real number for "it pumps right after SELL" instead of a feeling.
- **BUY is steadier.** A BUY must hold for 2 s (Aggressive: none, Cautious: 3 s) and, once shown, stays through small dips (10 points below the bar) instead of flickering. Sellers hitting it right now, a stale feed or one lone factor still cancel it at once.
- **More sites.** Axiom, GMGN (`/sol/token/...`), Terminal (`trade.padre.gg`), plus Photon, BullX NEO and DexScreener, the sites the main paper-trading extensions run on. The coin is read from the address bar by the background worker, so it also works on pages that were open before the extension loaded. Chrome will ask you to approve the new sites once after you update.

## What was new in v2
| Before | Now |
|---|---|
| One source: DexScreener 5-minute counts | Three sources on their own clocks (below), each with its own rate-limit budget and back-off |
| Buy share from trade *counts* | Real trades from GeckoTerminal: dollars bought vs sold over 15s / 1m / 5m, unique buyers vs sellers, whale sells and buys |
| The chart factors needed about a minute of polling and the forecast 16 minutes of history | 120 one-minute candles are loaded the moment you open a coin, so EMAs, RSI, ATR and the forecast work straight away |
| Fixed score of about +/-14 | Score -100..+100 from six capped factor groups; BUY needs the threshold **and** two groups agreeing **and** no dump in progress |
| Fixed stop and trailing stop | Volatility-aware trailing stop, break-even stop after a +25% run, whale-dump exit, profit-exhaustion exit, take-profit zones, dead-trade warning |
| No way to know if signals work | **Signal journal**: every BUY and SELL is re-priced 1, 5 and 15 minutes later and the hit rates are shown in the panel |
| Rug check = liquidity drop only | Plus RugCheck: mint and freeze authority, holder concentration, overall Good / Warning / Danger, rugged flag |
| Forecast: price at +5m | Forecast: +TP before -SL within 10 minutes, switched on only if it passes held-out checks (see below) |

## Data sources (all public, keyless)
| Source | What it gives | How often | Public limit |
|---|---|---|---|
| The open tab (3.4) | the live price from the site's own display, anchored against the API price | with every change, up to ~4/s | none: it reads the page you already have open |
| DexScreener | price (anchor and fallback), liquidity, market cap, 5m volume and counts | every 1 s (setting) | 300 / min |
| GeckoTerminal trades | last 300 trades with side, USD size, wallet | every 3 s (setting) | 30 / min, shared |
| GeckoTerminal candles and holders | 1m candles (1000 on the first look at a coin, for the learner; 120 after), top-10 holder share if available | 60 s / 3 min (3.5.3: candles went 30 s → 60 s, since minute bars change once a minute) | (same 30 / min) |
| GeckoTerminal new pools | newest Solana pools for the pair watcher | every 30 s (3.5.1, was 60 s) | (same 30 / min) |
| RugCheck | token safety report | every 2 min | free tier, optional key in Settings |
| Solana public RPC | token balances of your wallet, only if you set a public address | every 60 s | public RPC limits |

The deepest pool is re-checked every 20 s and followed if another pool gets 1.5x the liquidity (for example after a migration).
The three dots at the top of the panel show each feed's health (hover for latency). "Newest trade Ns old" shows how far behind the trade feed is.
The header's LIVE / LAG badge and the 60-second, 1-second-resolution sparkline (3.3) show the same thing at a glance: how fresh the newest trade and price actually are before you act on a seconds-level read.
These indexers lag the chain by a few seconds, so this is near real time, not tick-by-tick. Since 3.4 the seconds-level price comes from the open tab's own display, which updates the moment the site's feed does; the indexers still supply everything else. A 429 pauses only the source that returned it; a network error or 5xx pauses that source for 1 s, then backs off to 10 s.

## How the score works
Six groups add points (each group is capped):
- **flow** (up to +/-40): net dollar buying over 60 s (thin samples are shrunk toward zero), buying or selling accelerating over 15 s, buyers vs sellers, whale trades above 1.5% of liquidity.
- **trend** (+/-35): 30s vs 90s average, 1m EMA 5 vs 15, 60 s move, break of the 5-minute high or low, 1h change for older coins.
- **vol** (+/-10): volume surge or fade against the last 10 minutes, signed by who is trading.
- **ctx** (down to -40, up to +10): already up 100%+ in 5 minutes, buying fading at the high, hot RSI on a slowing move, thin or draining liquidity, the price impact of **your position size** (Settings) on this pool — and, since 3.3, the **dip entry**: +7 for a real pullback below the 5-minute high that buyers have stepped back into.
- **risk** (down to -25): RugCheck flags. Settings: lower the score / show only / off. A rugged flag or a 25% liquidity drop is the only hard stop.
- **model** (+/-12): the pooled learner (or `model.json`), only for a side that beat chance on data it never trained on.

BUY thresholds: Aggressive 25, Balanced 30, Cautious 55. A BUY needs two positive signal groups, fresh data, and no sharp sell pressure. When the score is high but BUY is withheld, the panel says why.
A strong bearish score can produce SELL when at least two non-model flow/trend/volume groups agree and current selling is confirmed; this means exit/avoid, not short. When token safety is enabled, a rug warning or major liquidity pull is an immediate SELL alert. WATCH surfaces early bullish or bearish setups below the full signal threshold; it is not a BUY/SELL confirmation. These rules do not guarantee profitable signals.
When a bullish setup is forming the panel shows a plan: entry, stop (2.5x the 1m ATR, kept between 8% and your stop setting), two targets, and the price impact of your size.

## Holding mode
Press **Holding** when you own the coin and type the market cap you bought at (for example `45k`, `1.2m`). If you set a wallet (see Wallet check), coins it holds turn Holding on by themselves.
- **SELL** (red). Instant: liquidity pulled or rugged, a 20% crash in 15 s, a whale sell of 3%+ of liquidity while price is falling, a stop blown through by 50%. After the confirmation time: stop loss, break-even stop after a +25% run, trailing stop, score of -30 or worse, sellers taking over after a +40% run, a big sell with no price damage.
- **WATCH** (amber): confirming an exit, held back because buyers are absorbing, momentum fading, sellers leading the last minute, halfway to the trailing stop, a take-profit zone (2x, 3x, 5x, 10x, 20x), or no move after the dead-trade minutes in Settings.
- **BUY MORE** (green with a ring): a SELL was followed by a pump with buyers behind it (see above). A rising three-tone sounds if sound is on.
- The trailing stop is 3x the 1m ATR, never tighter than 8% and never looser than your Settings value. The panel shows the exact levels and your P/L after the estimated exit price impact.
- The badge on the toolbar icon mirrors the signal (ADD for BUY MORE), and the panel can play a tone on BUY, bearish SELL, BUY MORE or held SELL (click once in the panel first: browsers block audio until then).

## Is it any good? Read the journal
Open the panel and let it run. After about 20 BUY signals the journal card shows how often price was higher 1, 5 and 15 minutes later and the average 5-minute move, and for SELL signals how often price fell further.
That is the only honest measure of whether the settings suit the way you trade. If the numbers are poor, raise Sensitivity to Cautious or stay out. The journal is stored locally.

## The pooled learner, pumps and mistakes
The learner card in the panel shows how many candles it has learned from, across how many coins, when it last refitted, and
each side's status with its AUC. Three cards sit under it: the learner, the pump card and the mistake card. Each carries the
same note, because it is the honest description of what they are: **"Price and volume only. Correlation, not cause. Cannot
see news, wallets or social."**

- **Samples.** Each closed candle with 10 candles after it becomes one sample: the 14 chart features, whether the target or
  the stop came first, and whether a pump followed. The stop is that candle's own (2.5 x its 1m ATR%, 8-30%) and the target
  is 1.5 x the stop, so a quiet coin and a violent one are judged on their own volatility. Each coin is labelled once, from
  where it was left off, so opening the same coin again only appends new candles.
- **Storage.** `learn_samples` in `chrome.storage.local`, rolled at 20,000 rows and written at most once a minute. The export
  button in the panel copies them as JSON if you want to look at them yourself.
- **The gate is the only reason to believe it.** Time-ordered, across all coins: the first 70% of time trains and the last 30%
  tests, with a 10-candle gap so no training label reaches into the test period. A side counts only with AUC at least 0.55
  and its top-10% picks clearing the cost bar on that test period. If the learner fails a side, `model.json` is used for it
  if it passes; otherwise that side contributes nothing.
- **Pumps.** A pump is a close from which a high within 10 minutes is 30% or more above it, counted once per run. The
  explanation is the 14 features on the candle before it, compared with all samples: how far above (or below) normal, and
  how many pumps sat in the top (or bottom) fifth against 20% normal. That is an association. It is not a forecast, and
  there is deliberately no separate pump-probability model: the up label already rewards pump-type setups.
- **Mistakes.** A BUY the bot showed whose label is "stop first" is a mistake. The card shows the failure rate and the
  features that most separate failed from worked BUYs, once there are 20 of each. Bot BUYs are not up-weighted on purpose:
  they are a biased subset, and weighting them would teach the learner the bot's own habits and spoil the test.

## Chart forecast (optional, `train.py`)
`train.py` downloads minute charts of many recent Solana pools from GeckoTerminal and learns how likely the **target is hit
before the stop within 10 minutes** is after a chart like this, and the reverse for the down side. Stop and target are per
candle, exactly as in the learner above, and `python test/parity.py` checks that the two label candles the same way.
1. `pip install numpy requests`, then `python train.py` in this folder (about 10 minutes; options: `--horizon --cost --pools --step`).
2. It keeps 30% of the coins unseen and reports AUC, the average return of its top 10% picks after costs, and the stop-hit rate. A side is switched on only if it clears the bar on those unseen coins: AUC at least 0.55 and a lower edge, minus two standard errors, above both chance and the best single feature of the same 14. Without that baseline test, pure noise switched the down side on (AUC around 0.62-0.64), because the stop distance comes from trailing ATR, so "stop hit first" is itself partly predictable from volatility.
3. Put `model.json` next to `manifest.json` and reload the extension. The learner does not need it: it trains itself from the coins you open.

On price and volume alone most runs will switch **nothing** on. That is the correct result, not a bug: the extension then ignores the model. It cannot see rugs, bundled wallets or social hype. Retrain now and then, because meme coin behaviour drifts. It needs 16 minutes of chart on a coin.

## Tests
- `node test/engine.test.mjs`: signal engine on synthetic markets (BUY on a clean trend, bearish SELL and early WATCH setups, quiet on noise, every exit rule, confirmation, absorption, BUY MORE, buy hysteresis, dip entries, the market cap vs FDV fallback, the 1-second live series, the shared live series (trade USD volume kept, stale and divergent page reads rejected), the page price tap: fresh ticks drive momentum and mark the source, stale and divergent ticks are ignored, the paper autopilot's open rules, close maths and stats (and that one exit is never booked twice), and the chart twins scan: neighbour maths, lean thresholds, pump counts and guards).
- `node test/learn.test.mjs`: the learner on synthetic prices (stop-first labels, features that do not change when later candles are removed, labelling in two passes equals one pass, one pump event per run, noise failing the gate, a planted pattern passing it, mistakes, the rolling store, the per-side model choice).
- `node test/sites.test.mjs`: which pages count as a coin on each site, and that wallet pages, other chains and look-alike domains do not.
- `node test/background.sim.mjs`: the real service worker against a fake Chrome and fake APIs (detection on GMGN, Terminal and Axiom pages, polling clocks, holding, SELL confirmation, outages, coin switching, a background refit that does not block the 1-second loop, page price ticks: a tick from the open tab lands on the tape and the state, a tick for another coin does not, the lite re-price, a DexScreener blip on an indexed coin staying stale instead of a false page-only rug alert, the page-only state for unindexed pairs without API calls from page ticks, the newest page tick landing through the 250 ms throttle, the chart twins scan reaching the panel, and the paper autopilot: a paper holding that SELLs is booked and freed, a manual holding is never booked or freed).
- `python test/parity.py`: the Python and JavaScript chart features match, the Python and JavaScript labels match (stop, target, up / down / pump, return), and the trainer rejects pure noise while still detecting a planted pattern. Both gates use the same rule as the in-panel learner: a model's AUC must clear chance and the best single feature by two standard errors.

These use synthetic data. They show the wiring and rules work; they do not show profit.

## Works next to paper-trading extensions
Simora, Tackers, UNREALIZED, Tracer and similar extensions add trading panels to the same pages. This extension adds nothing to the page: the dot lives in Chrome's side panel, and the page script only reports the address bar. It does not read, click or modify any other extension's panel, so the two should not interfere. I could not install those extensions here to test side by side.
It also means it cannot see your paper positions. Press Holding and type your entry market cap yourself.

## If detection stops working
`sites.js` holds the address rules per site (`coinFromUrl`). GMGN (`/sol/token/<address>`) and DexScreener (`/solana/<pair>`) match their documented pages. For Terminal, Photon and BullX the exact coin-page paths are not documented anywhere I could find, so those rules accept any Solana address in the path or in an `address`/`token`/`mint` parameter. If the panel says "No market data" or "no coin" on a coin page, send me that page's URL (swap the address for XXX if you like) and it is a one-line fix. `content.js` has a small DOM fallback for pages with no address in the URL.

## Limits to keep in mind
- The learner trains on the coins you open, which leans toward coins hot enough to look at. The gate does not correct that, so treat its AUC as an upper bound on a random coin.
- It learns only while the panel is open, plus alert bursts for held coins. Close the panel and nothing new is labelled.
- A coin needs 16 one-minute candles before the model can score it. The pooled learner trains on older coins, but a coin younger than 16 minutes still gets no model output.
- The 20,000-sample cap is an estimate of what fits the 10 MB local quota without `unlimitedStorage`, not a measurement.
- The reasons shown are associations among 14 price and volume features, not causes.
- Public indexers see a trade a few seconds after it lands. Bots and snipers act faster than any browser panel.
- It does not see who bundled or sniped a launch, dev wallet history or social data. RugCheck's holder-concentration flags are the closest it gets.
- Position-size price impact uses a constant-product estimate, and launchpad curves differ, so treat it as a rough guide.
- Advisory only, not financial advice. After you see the dot, paper trade manually in Simora's own panel.



## Tester poster
`marketing/tester-poster.html` is a 9:16 poster (1080 x 1920) recruiting 15 free testers for TikTok. Open it in a browser and screenshot it at that size. It is not part of the extension and is not in the zip.
