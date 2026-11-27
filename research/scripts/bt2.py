"""Right-tail odds of plain levered directional bets held for 5 days, with a proper
maintenance-margin liquidation rule (Hyperliquid-style: MMR = 1 / (2 * max leverage))."""
import csv, os, sys

DATA = sys.argv[1]
H = 3600_000
START = 1672531200000
HOURS = 120
MMR = {"BTC": 1 / 80, "ETH": 1 / 50, "SOL": 1 / 40}
FEE = 0.0006


def load(sym):
    d = {}
    with open(os.path.join(DATA, sym + ".csv")) as f:
        for row in csv.reader(f):
            d[int(row[0])] = (float(row[2]), float(row[3]), float(row[4]))
    return d


S = {}
for s in ("BTC", "ETH", "SOL"):
    raw = load(s)
    end = max(raw)
    N = (end - START) // H + 1
    hi = [None] * N; lo = [None] * N; c = [None] * N
    last = None
    for i in range(N):
        k = raw.get(START + i * H)
        if k:
            hi[i], lo[i], c[i] = k; last = k[2]
        else:
            hi[i] = lo[i] = c[i] = last
    S[s] = (hi, lo, c)
N = min(len(v[2]) for v in S.values())
starts = [t for t in range(2300, N - HOURS - 1) if (START // H + t) % 24 == 5]
last365 = [t for t in starts if t >= N - 24 * 365]


def bet(sym, k, side, t0):
    hi, lo, c = S[sym]
    p0 = c[t0]; m = MMR[sym]
    if side > 0:
        liq = p0 * (k - 1) / (k * (1 - m))
        for t in range(t0 + 1, t0 + HOURS + 1):
            if lo[t] <= liq:
                return -1.0
        return k * (c[t0 + HOURS] / p0 - 1) - FEE * k
    liq = p0 * (k + 1) / (k * (1 + m))
    for t in range(t0 + 1, t0 + HOURS + 1):
        if hi[t] >= liq:
            return -1.0
    return -k * (c[t0 + HOURS] / p0 - 1) - FEE * k


for label, use in (("ALL since 2023-04", starts), ("LAST 365d", last365)):
    print(f"\n== {label}: n={len(use)} daily-start 5-day windows; % of windows")
    print(f"{'bet':<14} {'liq long':>8} {'liq short':>9} | long: >25% >50% >100% >200% | short: >25% >50% >100% >200% | either side: >25% >50% >100% >200%")
    for sym, ks in (("BTC", (3, 5, 10, 20, 40)), ("ETH", (5, 10, 25)), ("SOL", (5, 10, 20))):
        for k in ks:
            L = [bet(sym, k, 1, t) for t in use]
            Sh = [bet(sym, k, -1, t) for t in use]
            f = lambda xs, th: 100 * sum(x > th for x in xs) / len(xs)
            e = [max(a, b) for a, b in zip(L, Sh)]
            print(f"{sym} {k:>2}x        {100 * sum(x <= -1 for x in L) / len(L):7.1f}% {100 * sum(x <= -1 for x in Sh) / len(Sh):8.1f}% | " + " ".join(f"{f(L, th):5.1f}" for th in (.25, .5, 1, 2)) + " | " + " ".join(f"{f(Sh, th):5.1f}" for th in (.25, .5, 1, 2)) + " | " + " ".join(f"{f(e, th):5.1f}" for th in (.25, .5, 1, 2)))

# how big are 5-day moves?
hi, lo, c = S["BTC"]
mv = sorted(abs(c[t + HOURS] / c[t] - 1) for t in starts)
print("\nBTC |5-day move|: median", round(100 * mv[len(mv) // 2], 2), "% | p75", round(100 * mv[int(len(mv) * .75)], 2), "% | p90", round(100 * mv[int(len(mv) * .9)], 2), "%")
mv = sorted(abs(c[t + HOURS] / c[t] - 1) for t in last365)
print("BTC |5-day move| last 365d: median", round(100 * mv[len(mv) // 2], 2), "% | p75", round(100 * mv[int(len(mv) * .75)], 2), "% | p90", round(100 * mv[int(len(mv) * .9)], 2), "%")
