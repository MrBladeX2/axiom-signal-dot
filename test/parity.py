#!/usr/bin/env python3
"""Run: python test/parity.py   (needs numpy and node)
1. Feature parity: train.py feats() and engine.js modelFeats() must give the same 14 numbers on the same candles,
   otherwise a trained model.json would be fed the wrong inputs in the browser.
2. Label parity: train.py stop_pct() / label_at() and learn.js labelAt() must agree on the same candles (stop, target,
   up / down / pump labels, realised return), otherwise the pooled learner and the trainer would label different things.
3. Trainer sanity on synthetic charts: pure random walks must NOT pass the "use this model" checks,
   and charts with a planted pattern should be picked up. This tests the gating, not real-world edge."""
import json, os, subprocess, sys, tempfile
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
import train as T


def walk(rng, n, drift=0.0, vol=0.03, start=1e-4):
    c = start * np.exp(np.cumsum(drift + vol * rng.standard_normal(n)))
    o = np.concatenate([[start], c[:-1]])
    h = np.maximum(o, c) * (1 + np.abs(rng.standard_normal(n)) * vol * 0.5)
    l = np.minimum(o, c) * (1 - np.abs(rng.standard_normal(n)) * vol * 0.5)
    v = np.exp(rng.standard_normal(n) * 0.8 + 5)
    return np.stack([o, h, l, c, v], axis=1)


def run_node(script, payload):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(payload, f); path = f.name
    with tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False) as f:
        f.write(script.replace("__ROOT__", ROOT.replace("\\", "/"))); jsp = f.name
    r = subprocess.run(["node", jsp, path], capture_output=True, text=True)
    print(r.stdout.strip(), r.stderr.strip())
    return r


def parity():
    rng = np.random.default_rng(3)
    cases = []
    for k in range(25):
        D = walk(rng, 40, drift=rng.normal(0, 0.01), vol=rng.uniform(0.01, 0.08))
        if k % 5 == 0: D[10:14, 4] = 0.0; D[10:14, 0:4] = D[9, 3]          # quiet minutes (flat candles)
        if k % 7 == 0: D[-1, 1] = D[-1, 3]; D[-1, 2] = D[-1, 3]; D[-1, 0] = D[-1, 3]   # a flat last candle
        rows = [[60 * (1000 + i)] + [float(x) for x in D[i]] for i in range(len(D))]
        cases.append({"rows": rows, "py": [float(x) for x in T.feats(T.densify(rows)[-16:])]})
    js = """import {dense, modelFeats} from '__ROOT__/engine.js'; import fs from 'node:fs';
const cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); let worst = 0;
for (const c of cases) { const x = modelFeats(dense(c.rows)); c.py.forEach((v, i) => { worst = Math.max(worst, Math.abs(v - x[i]) / Math.max(1, Math.abs(v))); if (!(Math.abs(v - x[i]) <= 1e-9 * Math.max(1, Math.abs(v)))) { console.log('MISMATCH feature', i, v, x[i]); process.exitCode = 1; } }); }
console.log('worst relative difference', worst);"""
    r = run_node(js, cases)
    assert r.returncode == 0, "feature mismatch between train.py and engine.js"
    print("PARITY OK: 25 charts x 14 features match between Python and JavaScript")


def labels():
    rng = np.random.default_rng(5)
    cases = []
    for k in range(20):
        D = walk(rng, 120, drift=rng.normal(0, 0.01), vol=rng.uniform(0.01, 0.12))
        rows = [[60 * (1000 + i)] + [float(x) for x in D[i]] for i in range(len(D))]
        if k % 4 == 0: rows = rows[:40] + rows[46:]                         # a gap with no trades (filled as flat candles)
        Dd = T.densify(rows)
        py = []
        for i in range(15, len(Dd) - 10):
            u, d, p, r = T.label_at(Dd, i, 10)
            py.append({"i": i, "u": u, "d": d, "p": p, "r": r, "stop": T.stop_pct(Dd, i)})
        cases.append({"rows": rows, "py": py})
    js = """import {dense} from '__ROOT__/engine.js'; import {labelAt} from '__ROOT__/learn.js'; import fs from 'node:fs';
const cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); let n = 0, bad = 0;
for (const c of cases) { const D = dense(c.rows);
  for (const q of c.py) { n++; const x = labelAt(D, q.i, 10);
    const ok = x.u === q.u && x.d === q.d && x.p === q.p && Math.abs(x.r - q.r) <= 1e-12 && Math.abs(x.stop - q.stop) <= 1e-9;
    if (!ok) { bad++; if (bad < 5) console.log('MISMATCH', JSON.stringify(q), JSON.stringify(x)); } } }
console.log('labels compared', n, 'mismatches', bad); if (bad) process.exitCode = 1;"""
    r = run_node(js, cases)
    assert r.returncode == 0, "label mismatch between train.py and learn.js"
    print("LABEL PARITY OK: stop, target, up / down / pump labels and returns match")


def gating():
    rng = np.random.default_rng(11)
    noise = [walk(rng, 400, drift=0.0, vol=0.04) for _ in range(60)]
    m = T.train(noise, cost=0.02, H=10, step=2)
    s = m["stats"]
    print("noise  : aucUp %.3f (best feature %s %.3f) aucDown %.3f (best feature %s %.3f) useUp %s useDown %s  (nTest %d)"
          % (s["aucUp"], s["baseFeatureUp"], s["baseAucUp"], s["aucDown"], s["baseFeatureDown"], s["baseAucDown"], s["useUp"], s["useDown"], s["nTest"]))
    assert not s["useUp"] and not s["useDown"], "pure noise must not switch the model on"
    assert len(m["mean"]) == 14 and len(m["up"]["w"]) == 14 and m["version"] == 3

    # planted pattern: after a quiet low-volume stretch, a volume burst on an up candle is followed by a run (and the reverse is followed by a drop)
    pl = []
    for _ in range(60):
        D = walk(rng, 400, drift=0.0, vol=0.02)
        i = 20
        while i < 380:
            if rng.random() < 0.08:
                up = rng.random() < 0.5
                D[i, 4] = D[i - 10:i, 4].mean() * 8
                step = 1.03 if up else 0.97
                D[i, 3] = D[i - 1, 3] * step; D[i, 0] = D[i - 1, 3]; D[i, 1] = max(D[i, 0], D[i, 3]) * 1.002; D[i, 2] = min(D[i, 0], D[i, 3]) * 0.998
                for j in range(i + 1, min(i + 11, 399)):
                    D[j, 0] = D[j - 1, 3]; D[j, 3] = D[j - 1, 3] * (1.045 if up else 0.955)
                    D[j, 1] = max(D[j, 0], D[j, 3]) * 1.002; D[j, 2] = min(D[j, 0], D[j, 3]) * 0.998
                i += 14
            i += 1
        pl.append(D)
    m2 = T.train(pl, cost=0.02, H=10, step=1)
    s2 = m2["stats"]
    print("planted: aucUp %.3f (best feature %s %.3f) aucDown %.3f (best feature %s %.3f) useUp %s useDown %s  testEvTopUp %.3f"
          % (s2["aucUp"], s2["baseFeatureUp"], s2["baseAucUp"], s2["aucDown"], s2["baseFeatureDown"], s2["baseAucDown"], s2["useUp"], s2["useDown"], s2["testEvTopUp"]))
    assert s2["aucUp"] > 0.6 and s2["aucDown"] > 0.6, "trainer should detect a planted pattern"
    print("GATING OK")


def auc_ties():
    """Tied scores get average ranks in both languages: the same numbers as learn.test.mjs checks."""
    assert T.auc(np.full(4, 0.5), np.array([0, 0, 1, 1])) == 0.5
    assert abs(T.auc(np.array([0.1, 0.4, 0.4, 0.8]), np.array([0, 0, 1, 1])) - 0.875) < 1e-12
    assert abs(T.auc(np.array([0.1, 0.4, 0.4, 0.8]), np.array([0, 1, 0, 1])) - 0.875) < 1e-12
    print("AUC TIES OK: tied scores give the same AUC in Python and JavaScript")


if __name__ == "__main__":
    parity(); labels(); gating(); auc_ties()
