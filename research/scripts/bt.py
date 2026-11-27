"""5-day-window backtest of the proposed BTC/ETH momentum + vol-adjusted strategy and
higher-variance alternatives. Pure stdlib. Hourly Binance spot closes as price proxy."""
import csv, os, sys, math, statistics

DATA = sys.argv[1]
H = 3600_000
START = 1672531200000  # 2023-01-01 00:00 UTC
HOURS = 120
COST_MAJ = 0.0006   # per unit turnover: 4.5 bps taker + ~1.5 bps slippage
COST_ALT = 0.0010


def load(sym):
    d = {}
    with open(os.path.join(DATA, sym + ".csv")) as f:
        for row in csv.reader(f):
            d[int(row[0])] = (float(row[2]), float(row[3]), float(row[4]))  # high, low, close
    return d


syms = sorted(f[:-4] for f in os.listdir(DATA) if f.endswith(".csv"))
raw = {s: load(s) for s in syms}
end = min(max(raw["BTC"]), max(raw["ETH"]))
N = (end - START) // H + 1
C, Hi, Lo = {}, {}, {}
for s in syms:
    c = [None] * N; hi = [None] * N; lo = [None] * N
    last = None
    d = raw[s]
    for i in range(N):
        k = d.get(START + i * H)
        if k:
            hi[i], lo[i], c[i] = k
            last = k[2]
        elif last is not None:
            c[i] = hi[i] = lo[i] = last
    C[s], Hi[s], Lo[s] = c, hi, lo
print("symbols:", len(syms), "| hours:", N, "| last bar (UTC ms):", end)
print("latest closes: BTC", C["BTC"][-1], "ETH", C["ETH"][-1])

W = 72
VOL = {}
for s in syms:
    c = C[s]
    lr = [None] * N
    for i in range(1, N):
        if c[i] is not None and c[i - 1] is not None:
            lr[i] = math.log(c[i] / c[i - 1])
    v = [None] * N
    s1 = s2 = 0.0; cnt = 0
    for i in range(N):
        if lr[i] is not None:
            s1 += lr[i]; s2 += lr[i] ** 2; cnt += 1
        j = i - W
        if j >= 0 and lr[j] is not None:
            s1 -= lr[j]; s2 -= lr[j] ** 2; cnt -= 1
        if cnt == W:
            v[i] = math.sqrt(max(1e-18, (s2 - s1 * s1 / W) / (W - 1)))
    VOL[s] = v

MAJ = ("BTC", "ETH")
SCORE = {}
for s in MAJ:
    c = C[s]; v = VOL[s]
    sc = [None] * N
    for i in range(W, N):
        if v[i]:
            sc[i] = 0.5 * math.log(c[i] / c[i - 24]) / (v[i] * math.sqrt(24)) + 0.5 * math.log(c[i] / c[i - 72]) / (v[i] * math.sqrt(72))
    SCORE[s] = sc

HYST = 0.5
STATE = {}
for a in MAJ:
    st = [0] * N
    cur = 0
    for i in range(N):
        sc = SCORE[a][i]
        if sc is not None:
            if sc > HYST:
                cur = 1
            elif sc < -HYST:
                cur = -1
        st[i] = cur
    STATE[a] = st

# aggregate vol and trailing-90d mean as target (no look-ahead)
PV = [None] * N
for i in range(N):
    if VOL["BTC"][i] and VOL["ETH"][i]:
        PV[i] = 0.5 * (VOL["BTC"][i] + VOL["ETH"][i])
TW = 2160
PVT = [None] * N
s1 = 0.0; cnt = 0
for i in range(N):
    if PV[i] is not None:
        s1 += PV[i]; cnt += 1
    j = i - TW
    if j >= 0 and PV[j] is not None:
        s1 -= PV[j]; cnt -= 1
    if cnt == TW:
        PVT[i] = s1 / TW


def simulate(t0, tf, cost, thresh):
    eq = 1.0; w = {}; paid = 0.0; expo = 0.0
    for step in range(HOURS):
        t = t0 + step
        tgt = tf(t, step)
        if tgt is not None:
            keys = set(w) | set(tgt)
            diff = max((abs(tgt.get(k, 0.0) - w.get(k, 0.0)) for k in keys), default=0.0)
            if diff > thresh:
                turn = sum(abs(tgt.get(k, 0.0) - w.get(k, 0.0)) for k in keys)
                eq *= (1 - cost * turn); paid += cost * turn
                w = {k: v for k, v in tgt.items() if v != 0.0}
        expo += sum(abs(v) for v in w.values())
        if w:
            pnl = 0.0; worst = 0.0
            for k, v in w.items():
                c0 = C[k][t]
                pnl += v * (C[k][t + 1] / c0 - 1)
                worst += v * ((Lo[k][t + 1] / c0 - 1) if v > 0 else (Hi[k][t + 1] / c0 - 1))
            if worst <= -0.85:
                return -0.98, paid, expo / HOURS, True
            w = {k: v * (C[k][t + 1] / C[k][t]) / (1 + pnl) for k, v in w.items()}
            eq *= (1 + pnl)
    return eq - 1, paid, expo / HOURS, False


def hold(wts):
    return lambda t, step: (dict(wts) if step == 0 else None)


def mom(mode, cap=1.0, k=1.0, ls=False, hyst=False):
    def tf(t, step):
        sc = {a: (STATE[a][t] if hyst else SCORE[a][t]) for a in MAJ}
        if ls:
            return {a: (k / 2 if sc[a] > 0 else -k / 2) for a in MAJ}
        pos = [a for a in MAJ if sc[a] > 0]
        if not pos:
            return {}
        if mode == "eq":
            w = {a: 1.0 / len(pos) for a in pos}
        else:
            inv = {a: 1.0 / VOL[a][t] for a in pos}
            tot = sum(inv.values())
            w = {a: inv[a] / tot for a in pos}
        w = {a: min(cap, x) for a, x in w.items()}
        e = 1.0
        if mode == "ivt":
            e = min(1.0, PVT[t] / PV[t])
        return {a: x * e * k for a, x in w.items()}
    return tf


def xs(n, k=1.0, ls=False, only_pos=False):
    def tf(t, step):
        if step % 24:
            return None
        r = []
        for s in syms:
            if C[s][t - 2200] is not None:  # ~90d of history
                r.append((C[s][t] / C[s][t - 72] - 1, s))
        r.sort(reverse=True)
        top = r[:n]
        if only_pos:
            top = [x for x in top if x[0] > 0]
        w = {s: k / n for _, s in top}
        if ls:
            for _, s in r[-n:]:
                w[s] = w.get(s, 0.0) - k / n
        return w
    return tf


FIRST = TW + W + 30
starts = [t for t in range(FIRST, N - HOURS - 1) if (START // H + t) % 24 == 5]  # 05:00 UTC daily
last365 = [t for t in starts if t >= N - 24 * 365]
print("windows:", len(starts), "| last-365d windows:", len(last365))


def pct(xs_, p):
    s = sorted(xs_)
    i = (len(s) - 1) * p
    lo = int(math.floor(i)); hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (i - lo)


RES = {}


def run(name, tf, cost, thresh, sub=None):
    use = sub or starts
    out = [simulate(t, tf, cost, thresh) for t in use]
    r = [o[0] for o in out]
    RES[name] = dict(zip(use, r))
    f = lambda x: f"{100 * x:7.2f}"
    print(f"{name:<34} n={len(r):4d} mean{f(statistics.mean(r))} med{f(statistics.median(r))} sd{f(statistics.pstdev(r))} | p5{f(pct(r, .05))} p95{f(pct(r, .95))} p99{f(pct(r, .99))} max{f(max(r))} min{f(min(r))} | P>0 {100 * sum(x > 0 for x in r) / len(r):5.1f} P>10% {100 * sum(x > .10 for x in r) / len(r):5.1f} P>25% {100 * sum(x > .25 for x in r) / len(r):5.1f} P>50% {100 * sum(x > .50 for x in r) / len(r):5.1f} P>100% {100 * sum(x > 1.0 for x in r) / len(r):5.1f} P<-25% {100 * sum(x < -.25 for x in r) / len(r):5.1f} ruin {100 * sum(o[3] for o in out) / len(r):4.1f} | expo {statistics.mean(o[2] for o in out):4.2f} cost {100 * statistics.mean(o[1] for o in out):5.2f}")


for label, sub in (("ALL WINDOWS since 2023", None), ("LAST 365 DAYS", last365)):
    print(f"\n===== {label} (returns in % over 5 days) =====")
    run("BTC buy&hold", hold({"BTC": 1.0}), COST_MAJ, 0.0, sub)
    run("ETH buy&hold", hold({"ETH": 1.0}), COST_MAJ, 0.0, sub)
    run("BTC/ETH 50/50 hold", hold({"BTC": .5, "ETH": .5}), COST_MAJ, 0.0, sub)
    run("Mom only (equal wt)", mom("eq"), COST_MAJ, 0.05, sub)
    run("Mom + inv-vol (team v1)", mom("iv"), COST_MAJ, 0.05, sub)
    run("Mom + inv-vol, cap 60%", mom("iv", cap=0.6), COST_MAJ, 0.05, sub)
    run("Mom + inv-vol + vol-cut", mom("ivt"), COST_MAJ, 0.05, sub)
    run("H: Mom only (equal wt)", mom("eq", hyst=True), COST_MAJ, 0.05, sub)
    run("H: Mom + inv-vol (team v1)", mom("iv", hyst=True), COST_MAJ, 0.05, sub)
    run("H: Mom + inv-vol + vol-cut", mom("ivt", hyst=True), COST_MAJ, 0.05, sub)
    run("H: Mom long/short 1x", mom("eq", k=1, ls=True, hyst=True), COST_MAJ, 0.05, sub)
    run("H: Mom long/short 3x", mom("eq", k=3, ls=True, hyst=True), COST_MAJ, 0.15, sub)
    run("H: Mom long/short 5x", mom("eq", k=5, ls=True, hyst=True), COST_MAJ, 0.25, sub)
    run("H: Mom long/short 10x", mom("eq", k=10, ls=True, hyst=True), COST_MAJ, 0.5, sub)
    run("Mom long/short 1x", mom("eq", k=1, ls=True), COST_MAJ, 0.05, sub)
    run("Mom long/short 3x", mom("eq", k=3, ls=True), COST_MAJ, 0.15, sub)
    run("Mom long/short 5x", mom("eq", k=5, ls=True), COST_MAJ, 0.25, sub)
    run("Mom long-only 3x", mom("eq", k=3), COST_MAJ, 0.15, sub)
    run("BTC 3x long, set&hold", hold({"BTC": 3.0}), COST_MAJ, 0.0, sub)
    run("BTC 3x short, set&hold", hold({"BTC": -3.0}), COST_MAJ, 0.0, sub)
    run("BTC 5x long, set&hold", hold({"BTC": 5.0}), COST_MAJ, 0.0, sub)
    run("BTC 10x long, set&hold", hold({"BTC": 10.0}), COST_MAJ, 0.0, sub)
    run("BTC 10x short, set&hold", hold({"BTC": -10.0}), COST_MAJ, 0.0, sub)
    run("Alt XS-mom top1 1x", xs(1, 1), COST_ALT, 0.0, sub)
    run("Alt XS-mom top3 1x", xs(3, 1), COST_ALT, 0.0, sub)
    run("Alt XS-mom top1 3x", xs(1, 3), COST_ALT, 0.0, sub)
    run("Alt XS-mom top3 3x", xs(3, 3), COST_ALT, 0.0, sub)
    run("Alt XS-mom L/S top3-bot3 3x", xs(3, 3, ls=True), COST_ALT, 0.0, sub)
    if sub is None:
        ALL = {k: dict(v) for k, v in RES.items()}

# --- the vol-cut rule: paired comparison on identical windows
print("\n===== vol-cut rule vs no vol-cut (paired, all windows) =====")
for A_, B_ in (("Mom + inv-vol (team v1)", "Mom + inv-vol + vol-cut"), ("H: Mom + inv-vol (team v1)", "H: Mom + inv-vol + vol-cut")):
    a = ALL[A_]; b = ALL[B_]
    d = [b[t] - a[t] for t in starts]
    bad = [t for t in starts if a[t] < pct(list(a.values()), 0.10)]
    good = [t for t in starts if a[t] > pct(list(a.values()), 0.90)]
    print(f"[{A_}] mean diff {100 * statistics.mean(d):+.3f}% | better {100 * sum(x > 1e-9 for x in d) / len(d):.1f}% worse {100 * sum(x < -1e-9 for x in d) / len(d):.1f}% same {100 * sum(abs(x) <= 1e-9 for x in d) / len(d):.1f}% | worst-10% windows: {100 * statistics.mean(a[t] for t in bad):+.2f}% -> {100 * statistics.mean(b[t] for t in bad):+.2f}% | best-10% windows: {100 * statistics.mean(a[t] for t in good):+.2f}% -> {100 * statistics.mean(b[t] for t in good):+.2f}%")
a = ALL["Mom + inv-vol (team v1)"]; b = ALL["Mom + inv-vol + vol-cut"]
d = [b[t] - a[t] for t in starts]
print(f"mean diff {100 * statistics.mean(d):+.3f}% | vol-cut better in {100 * sum(x > 1e-9 for x in d) / len(d):.1f}% of windows, worse in {100 * sum(x < -1e-9 for x in d) / len(d):.1f}%, identical in {100 * sum(abs(x) <= 1e-9 for x in d) / len(d):.1f}%")
bad = [t for t in starts if a[t] < pct(list(a.values()), 0.10)]
good = [t for t in starts if a[t] > pct(list(a.values()), 0.90)]
print(f"in the worst-10% windows of v1: v1 mean {100 * statistics.mean(a[t] for t in bad):+.2f}% vs vol-cut {100 * statistics.mean(b[t] for t in bad):+.2f}%")
print(f"in the best-10% windows of v1:  v1 mean {100 * statistics.mean(a[t] for t in good):+.2f}% vs vol-cut {100 * statistics.mean(b[t] for t in good):+.2f}%")

# --- beat-the-benchmark rates
print("\n===== how often each variant beats BTC buy&hold over the same 5 days =====")
bh = ALL["BTC buy&hold"]
for nm in ("Mom only (equal wt)", "Mom + inv-vol (team v1)", "H: Mom only (equal wt)", "H: Mom + inv-vol (team v1)", "H: Mom + inv-vol + vol-cut", "H: Mom long/short 1x", "BTC/ETH 50/50 hold"):
    x = ALL[nm]
    print(f"{nm:<28} beats BTC in {100 * sum(x[t] > bh[t] for t in starts) / len(starts):.1f}% | mean excess {100 * statistics.mean(x[t] - bh[t] for t in starts):+.2f}% | when BTC 5d<0: strat mean {100 * statistics.mean(x[t] for t in starts if bh[t] < 0):+.2f}% vs BTC {100 * statistics.mean(bh[t] for t in starts if bh[t] < 0):+.2f}% | when BTC 5d>0: strat {100 * statistics.mean(x[t] for t in starts if bh[t] > 0):+.2f}% vs BTC {100 * statistics.mean(bh[t] for t in starts if bh[t] > 0):+.2f}%")

# --- does the signal predict? non-overlapping daily samples at 05:00 UTC
print("\n===== signal diagnostic: next-24h return conditional on momentum score sign (daily samples) =====")
for s in MAJ:
    for label, lo_, hi_ in (("2023", 0, 8760), ("2024", 8760, 17544), ("2025", 17544, 26304), ("2026", 26304, N), ("all", 0, N)):
        up, dn = [], []
        for t in range(max(FIRST, lo_), min(hi_, N - 25)):
            if (START // H + t) % 24 != 5 or SCORE[s][t] is None:
                continue
            fwd = C[s][t + 24] / C[s][t] - 1
            (up if SCORE[s][t] > 0 else dn).append(fwd)
        if len(up) > 5 and len(dn) > 5:
            mu, md = statistics.mean(up), statistics.mean(dn)
            se = math.sqrt(statistics.variance(up) / len(up) + statistics.variance(dn) / len(dn))
            print(f"{s} {label:>4}: score>0 n={len(up):4d} next-24h mean {100 * mu:+.3f}% | score<=0 n={len(dn):4d} mean {100 * md:+.3f}% | diff {100 * (mu - md):+.3f}% t={((mu - md) / se):+.2f}")

# --- 5-day horizon, non-overlapping (every 5th day)
print("\n===== next-5-day return conditional on score sign (non-overlapping 5d samples) =====")
for s in MAJ:
    up, dn = [], []
    for t in starts[::5]:
        fwd = C[s][t + 120] / C[s][t] - 1
        (up if SCORE[s][t] > 0 else dn).append(fwd)
    mu, md = statistics.mean(up), statistics.mean(dn)
    se = math.sqrt(statistics.variance(up) / len(up) + statistics.variance(dn) / len(dn))
    print(f"{s}: score>0 n={len(up)} mean {100 * mu:+.2f}% | score<=0 n={len(dn)} mean {100 * md:+.2f}% | diff {100 * (mu - md):+.2f}% t={((mu - md) / se):+.2f}")

# --- recent regime
print("\n===== recent regime =====")
for s in MAJ:
    c = C[s]
    print(s, "now", c[-1], "| 7d", f"{100 * (c[-1] / c[-169] - 1):+.1f}%", "| 30d", f"{100 * (c[-1] / c[-721] - 1):+.1f}%", "| 90d", f"{100 * (c[-1] / c[-2161] - 1):+.1f}%", "| 365d", f"{100 * (c[-1] / c[-8761] - 1):+.1f}%", "| hourly vol now (72h)", f"{100 * VOL[s][-1]:.3f}%", "vs 90d avg", f"{100 * PVT[-1]:.3f}%")
frac = sum(1 for t in last365 for s in MAJ if SCORE[s][t] > 0) / (2 * len(last365))
print(f"share of (asset, day) with positive momentum score in last 365d: {100 * frac:.1f}%")
