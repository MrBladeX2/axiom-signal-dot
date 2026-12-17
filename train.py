#!/usr/bin/env python3
"""Train the chart-forecast model for MintPulse on old Solana meme coin charts (GeckoTerminal public API).

Run:  pip install numpy requests  &&  python train.py        (about 10 minutes: the free API allows ~30 calls a minute)
Options: --pools 150  --horizon 10  --cost 0.02  --step 2  --pools-file my_pools.txt  --out model.json
Put the resulting model.json next to manifest.json and reload the extension.

What it learns: from the last 16 one-minute candles, how likely is a target move to be hit BEFORE a stop move within HORIZON
minutes (the "up" model), and how likely is the stop to be hit first (the "down" model). That is the question a trader faces.
Each candle has its own stop: 2.5 x its 14-candle ATR%, kept between 8% and 30%. The target is 1.5 x the stop. If both
sit inside one candle, the stop counts first (the cautious call). label_at() must match labelAt() in learn.js (test/parity.py checks it).
The extension only counts a side when it passes the checks below on coins the model never saw:
  up   : AUC >= 0.55, its edge clear of both chance and the best single feature's, and the model's top 10% picks earn a
         positive average return AFTER costs and beat the average sample
  down : the same AUC and baseline checks, and its top 10% picks hit the stop at least 1.25x as often as normal
The baseline is the best of the same 14 features, sign-fixed on training and measured on the test coins: a model that cannot
beat one feature has learned no combination worth counting. Without it, pure noise passed the down side (AUC 0.62-0.64),
because the stop distance comes from trailing ATR, so "stop hit first" is itself partly predictable from volatility.
Price and volume only: it cannot see rugs, bundled wallets or social hype. Most of the time, on pure price data, a side will
NOT pass. That is the honest result, and the extension then ignores the model."""
import argparse, json, random, time
import numpy as np

API = "https://api.geckoterminal.com/api/v2/networks/solana"
FEATS = ["r1", "r3", "r5", "r15", "vol15", "dd15", "pos15", "vacc", "upfrac", "rng5", "ext15", "wick3", "logvol5", "sinceHigh"]  # must match modelFeats() in engine.js
STOP_MIN, STOP_MAX, STOP_K, TARGET_K, PUMP_PCT = 8.0, 30.0, 2.5, 1.5, 1.3   # must match stopPctAt() and labelAt() in engine.js / learn.js
MIN_SIDE = 300                      # the gate's uncertainty width is fixed at this sample size, as LEARN.minSide in learn.js
MIN_AUC, DOWN_LIFT = 0.55, 1.25     # the same bar the extension's own learner uses


def densify(rows):
    """rows: [ts,o,h,l,c,v] oldest first. The API skips minutes with no trades, so fill them with flat candles. Returns columns o,h,l,c,v."""
    by = {int(np.floor(r[0] / 60.0 + 0.5)) * 60: [float(x) for x in r[1:6]] for r in rows}
    out, prev = [], None
    for t in range(min(by), max(by) + 60, 60):
        if t in by:
            prev = by[t][3]; out.append(by[t])
        else:
            out.append([prev, prev, prev, prev, 0.0])
    return np.array(out)


def feats(w):
    """w: the last 16 one-minute candles (columns o,h,l,c,v). Returns the 14 features the extension also computes live."""
    o, h, l, c, v = w[:, 0], w[:, 1], w[:, 2], w[:, 3], w[:, 4]
    c0 = max(c[-1], 1e-18)
    r = lambda k: float(np.clip(c0 / max(c[-1 - k], 1e-18) - 1, -0.9, 3))
    rets = np.diff(c) / np.maximum(c[:-1], 1e-18)
    hh, ll, s3, s15 = h[1:].max(), l[1:].min(), v[-3:].mean(), v[1:].mean()
    ih = 1 + int(np.where(h[1:] >= hh)[0][-1])                      # latest candle that set the high
    wick = float(np.sum((h[-3:] - np.maximum(o[-3:], c[-3:])) / np.maximum(h[-3:] - l[-3:], 1e-18))) / 3.0
    return [r(1), r(3), r(5), r(15), float(min(2, rets.std())), c0 / hh - 1,
            float((c0 - ll) / (hh - ll)) if hh > ll else 0.5, float(min(10, s3 / s15)) if s15 > 0 else 1.0,
            float((c[1:] > o[1:]).sum()) / 15.0, float(min(1.5, (h[-5:].max() - l[-5:].min()) / c0)),
            float(np.clip(c0 / c[1:].mean() - 1, -0.9, 3)), wick, float(min(8, np.log10(1 + v[-5:].sum()))), (15 - ih) / 15.0]


def stop_pct(D, i):
    """Stop distance in percent at candle i: 2.5 x the 14-candle ATR%, kept between 8 and 30. Same as stopPctAt() in engine.js:
    atr() there takes the mean of the last 14 true ranges, each from a candle and the close before it."""
    h, l = D[i - 13:i + 1, 1], D[i - 13:i + 1, 2]
    pc = D[i - 14:i, 3]                                                          # previous closes for those 14 candles
    tr = np.maximum(h - l, np.maximum(np.abs(h - pc), np.abs(l - pc)))
    a = float(tr.mean())
    return float(np.clip(STOP_K * a / max(D[i, 3], 1e-18) * 100, STOP_MIN, STOP_MAX))


def label_at(D, i, H):
    """Entry at the close of candle i; the next H candles are the time to act. Returns (up, down, pump, realised return).
    Stop and target are per candle (stop_pct, target = 1.5 x stop). Walk forward: whichever barrier is touched first decides.
    If both sit inside one candle the stop counts first. Same as labelAt() in learn.js."""
    sp = stop_pct(D, i) / 100.0; tp = TARGET_K * sp
    c0 = max(D[i, 3], 1e-18); up_px, dn_px = c0 * (1 + tp), c0 * (1 - sp)
    u, d, r = 0, 0, None
    for j in range(i + 1, i + H + 1):
        if r is None:
            if D[j, 2] <= dn_px: d, r = 1, -sp
            elif D[j, 1] >= up_px: u, r = 1, tp
    if r is None: r = float(np.clip(D[i + H, 3] / c0 - 1, -sp, tp))
    p = 1 if D[i + 1:i + H + 1, 1].max() >= c0 * PUMP_PCT else 0
    return u, d, p, float(r)


def samples(D, step, H):
    X, U, Dn, R = [], [], [], []
    for i in range(15, len(D) - H, step):
        if D[i - 4:i + 1, 4].sum() <= 0: continue                    # skip dead charts: nobody buys a coin with no trades in 5 minutes
        u, d, _, r = label_at(D, i, H)
        X.append(feats(D[i - 15:i + 1])); U.append(u); Dn.append(d); R.append(r)
    return X, U, Dn, R


def fit(X, y, l2=1e-2, it=500, lr=0.5):
    b = np.log((y.mean() + 1e-9) / (1 - y.mean() + 1e-9)); w = np.zeros(X.shape[1])
    for _ in range(it):
        g = 1 / (1 + np.exp(-(X @ w + b))) - y
        w -= lr * (X.T @ g / len(y) + l2 * w); b -= lr * g.mean()
    return w, b


def auc(p, y):
    """Rank AUC with average ranks for tied scores, as auc() in learn.js. nan if one class is missing."""
    p = np.asarray(p, dtype=float); y = np.asarray(y).astype(int)
    order = np.argsort(p, kind="stable"); sp = p[order]
    _, start, counts = np.unique(sp, return_index=True, return_counts=True)
    r = np.empty(len(p)); r[order] = np.repeat(start + (counts + 1) / 2.0, counts)
    n1 = int(y.sum()); n0 = len(y) - n1
    return float((r[y == 1].sum() - n1 * (n1 + 1) / 2) / (n1 * n0)) if n1 and n0 else float("nan")


def auc_se(a):
    """The uncertainty width around one measured AUC, fixed at MIN_SIDE samples so it never shrinks to nothing on one lucky
    period. Same constant as aucSe() in learn.js."""
    return float(np.sqrt(max(a * (1 - a), 0) * (2.0 / 3.0) / MIN_SIDE))


def train(pools, cost=0.02, H=10, step=2, seed=7, min_top=50):
    """Holds out 30% of the coins, so every score below is on coins the model never saw. (The learner in the extension splits by time instead.)"""
    pools = list(pools); random.Random(seed).shuffle(pools)
    cut = int(len(pools) * 0.7)

    def pack(ps):
        X, U, Dn, R = [], [], [], []
        for D in ps:
            if len(D) > 15 + H + 5:
                x, u, d, r = samples(D, step, H); X += x; U += u; Dn += d; R += r
        return np.array(X), np.array(U), np.array(Dn), np.array(R)

    Xtr, Utr, Dtr, Rtr = pack(pools[:cut]); Xte, Ute, Dte, Rte = pack(pools[cut:])
    if len(Xtr) < 300 or len(Xte) < 300: raise SystemExit("Too little chart data to train and test. Add more pools.")
    mu, sd = Xtr.mean(0), Xtr.std(0) + 1e-9
    z = lambda X: (X - mu) / sd
    out = {"version": 3, "features": FEATS, "horizon_min": H, "cost_pct": cost * 100,
           "mean": mu.tolist(), "std": sd.tolist(), "trained_at": int(time.time())}
    st = {"coins": len(pools), "nTrain": int(len(Xtr)), "nTest": int(len(Xte)), "baseUp": float(Utr.mean()), "baseDown": float(Dtr.mean()),
          "testEvAll": float((Rte - cost).mean())}
    for name, ytr, yte in (("up", Utr, Ute), ("down", Dtr, Dte)):
        w, b = fit(z(Xtr), ytr)
        p = 1 / (1 + np.exp(-(z(Xte) @ w + b)))
        top = p >= np.quantile(p, 0.9)
        N = name.title()
        st["auc" + N] = auc(p, yte)                                     # 0.5 = no better than chance
        st["testBase" + N] = float(yte.mean())                          # how often it really happened on unseen coins
        st["nTop" + N] = int(top.sum())
        st["testTop10" + N] = float(yte[top].mean()) if top.any() else float("nan")   # ...when the model was in its top 10% most confident
        if name == "up":
            st["testEvTopUp"] = float((Rte[top] - cost).mean()) if top.any() else float("nan")
        # the best single feature of the same 14, sign-fixed on training and measured on the test coins (as winFit() in learn.js)
        base, base_j = 0.5, -1
        for j in range(Xtr.shape[1]):
            if not (auc(Xtr[:, j], ytr) >= 0.5): continue
            bte = auc(Xte[:, j], yte)
            if bte > base: base, base_j = bte, j
        st["baseAuc" + N] = base
        st["baseFeature" + N] = FEATS[base_j] if base_j >= 0 else None
        out[name] = {"w": w.tolist(), "b": float(b)}
    # A side counts only when its lower edge clears both chance and the best single feature's upper edge, two standard
    # errors either way: the same rule as gateSide() in learn.js.
    def edge(side):
        a, b = st["auc" + side.title()], st["baseAuc" + side.title()]
        return a >= MIN_AUC and a - 2 * auc_se(a) > max(0.5, b + 2 * auc_se(b))
    st["useUp"] = bool(edge("up") and st["nTopUp"] >= min_top and st["testEvTopUp"] > 0 and st["testEvTopUp"] > st["testEvAll"])
    st["useDown"] = bool(edge("down") and st["nTopDown"] >= min_top and st["testTop10Down"] >= DOWN_LIFT * st["testBaseDown"])
    out["stats"] = st
    return out


def get(path, **params):
    import requests
    for wait in (0, 15, 45, 90):
        time.sleep(wait)
        r = requests.get(API + path, params=params, headers={"accept": "application/json;version=20230302"}, timeout=30)
        if r.status_code != 429:
            r.raise_for_status(); time.sleep(3); return r.json()
    raise RuntimeError("rate limited")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pools", type=int, default=150)
    ap.add_argument("--horizon", type=int, default=10); ap.add_argument("--cost", type=float, default=0.02)
    ap.add_argument("--step", type=int, default=2); ap.add_argument("--pools-file"); ap.add_argument("--out", default="model.json")
    a = ap.parse_args()
    addrs = [l.strip() for l in open(a.pools_file) if l.strip()] if a.pools_file else []
    for page in range(1, 11):   # newest pools: includes the ones that already died, so it is not only winners
        if len(set(addrs)) >= a.pools: break
        try: addrs += [p["attributes"]["address"] for p in get("/new_pools", page=page)["data"]]
        except Exception as e: print("pool list stopped:", e); break
    try: addrs += [p["attributes"]["address"] for p in get("/trending_pools")["data"]]
    except Exception as e: print("no trending list:", e)
    addrs = list(dict.fromkeys(addrs))[:a.pools]
    pools = []
    for n, ad in enumerate(addrs, 1):
        try: rows = get(f"/pools/{ad}/ohlcv/minute", aggregate=1, limit=1000, currency="usd", token="base")["data"]["attributes"]["ohlcv_list"]
        except Exception as e: print("\nskip", ad[:8], e); continue
        if len(rows) >= 40: pools.append(densify(sorted(rows)))
        print(f"{n}/{len(addrs)} coins fetched, {len(pools)} usable", end="\r")
    if len(pools) < 10: raise SystemExit("\nToo few coins fetched. Try again later or add --pools-file.")
    model = train(pools, a.cost, a.horizon, a.step)
    json.dump(model, open(a.out, "w"), indent=1)
    print("\n" + json.dumps(model["stats"], indent=1))
    s = model["stats"]
    print(f"\nUp model counted:   {s['useUp']}   (AUC {s['aucUp']:.3f}, top-10% average return after costs {s['testEvTopUp']*100:+.2f}% vs {s['testEvAll']*100:+.2f}% for all samples)")
    print(f"Down model counted: {s['useDown']}   (AUC {s['aucDown']:.3f}, top-10% stop-hit rate {s['testTop10Down']:.2f} vs normal {s['testBaseDown']:.2f})")
    print("A side that is not counted is simply ignored by the extension. Newest pools favour dead coins, so retrain now and then.")


if __name__ == "__main__":
    main()
