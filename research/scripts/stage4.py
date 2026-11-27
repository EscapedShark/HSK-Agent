"""Analyse sampled historical pool states: was a net-positive round trip ever available?"""
import sys, csv, math, statistics

PATH = sys.argv[1]
Q96 = 2**96
GAS_HSK = 0.156  # observed cost of the incumbents' two-pool flash arbs
FEES = {"HSKSwap": 0.003, "DODO": 0.003, "Woof": 0.002, "HyperIndex": 0.003}
rows = []
with open(PATH) as f:
    r = csv.DictReader(f)
    for x in r:
        try:
            rows.append({k: int(v) for k, v in x.items()})
        except Exception:
            pass  # partially written last line
rows.sort(key=lambda x: x["block"])
print("samples", len(rows), "| blocks", rows[0]["block"], "..", rows[-1]["block"], "| span days", round((rows[-1]["block"] - rows[0]["block"]) * 2 / 86400, 2))


def best(x):
    sq = x["sqrtP"] / Q96
    pools = {
        "HSKSwap": (x["L"] * sq, x["L"] / sq),
        "DODO": (x["dodoQ"] + x["dodoB0"] / 1e18, x["dodoB"]),
        "Woof": (x["woofQ"], x["woofB"]),
        "HyperIndex": (x["hypQ"], x["hypB"]),
    }
    px = {k: (q / 1e6) / (b / 1e18) for k, (q, b) in pools.items()}
    out = []
    for a in pools:
        for b in pools:
            if a == b:
                continue
            qa, ba = pools[a]; qb, bb = pools[b]
            fa, fb = FEES[a], FEES[b]
            A = qb * ba * (1 - fa) * (1 - fb); B = bb * qa; C = (bb + (1 - fb) * ba) * (1 - fa)
            if A > B:
                out.append(((math.sqrt(A) - math.sqrt(B)) ** 2 / C / 1e6, (math.sqrt(A * B) - B) / C / 1e6, a, b))
    out.sort(reverse=True)
    return px, out


def episodes(thr):
    """Runs of consecutive samples where the best route's net (after gas) exceeds thr."""
    eps = []; cur = None
    for x in rows:
        px, out = best(x)
        gas = GAS_HSK * px["HSKSwap"]
        ok = [(g - gas, a, b) for g, s, a, b in out if g - gas > thr]
        if ok:
            n, a, b = max(ok)
            if cur is None:
                cur = [x["block"], x["block"], n, a + "->" + b]
            else:
                cur[1] = x["block"]
                if n > cur[2]:
                    cur[2] = n; cur[3] = a + "->" + b
        elif cur is not None:
            eps.append(cur); cur = None
    if cur is not None:
        eps.append(cur)
    return eps


for thr in (0.0, 0.002, 0.005):
    eps = episodes(thr)
    if eps:
        durs = [(e[1] - e[0]) * 2 / 3600 + 1 / 6 for e in eps]
        byroute = {}
        for e in eps:
            byroute[e[3]] = byroute.get(e[3], 0) + 1
        print(f"episodes with net > ${thr}: {len(eps)} | median duration {statistics.median(durs):.1f} h | longest {max(durs):.1f} h | sum of peak nets ${sum(e[2] for e in eps):.4f} | by route {byroute}")
    else:
        print(f"episodes with net > ${thr}: none")

gross = []; nets = []; top = []
gaps = {"DODO": [], "Woof": [], "HyperIndex": []}
prices = []
for x in rows:
    px, out = best(x)
    prices.append(px["HSKSwap"])
    for k in gaps:
        gaps[k].append(px[k] / px["HSKSwap"] - 1)
    g = out[0][0] if out else 0.0
    gas = GAS_HSK * px["HSKSwap"]
    gross.append(g); nets.append(g - gas)
    if out:
        top.append((g - gas, g, out[0][1], out[0][2], out[0][3], x["block"]))


def pct(v, p):
    s = sorted(v); i = (len(s) - 1) * p; lo = int(i); hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (i - lo)


print(f"WHSK price on HSKSwap: min {min(prices):.5f} max {max(prices):.5f} last {prices[-1]:.5f}")
print(f"best gross profit per sample (USDT): median {statistics.median(gross):.5f} | p90 {pct(gross, .9):.5f} | p99 {pct(gross, .99):.5f} | max {max(gross):.5f}")
print(f"gas per two-pool arb ~ {GAS_HSK} HSK = ${GAS_HSK * prices[-1]:.4f}")
print(f"samples with gross > gas: {sum(n > 0 for n in nets)} of {len(nets)} ({100 * sum(n > 0 for n in nets) / len(nets):.2f}%) | gross > 0.5*gas: {100 * sum(g > 0.5 * GAS_HSK * p for g, p in zip(gross, prices)) / len(nets):.2f}%")
print(f"sum over samples of positive net (upper bound if you won every one, 10-min sampling): ${sum(n for n in nets if n > 0):.4f}")
top.sort(reverse=True)
print("top samples by net:")
for n, g, s, a, b, blk in top[:6]:
    print(f"   block {blk}: {a}->{b} optimal in {s:.3f} USDT gross ${g:.5f} net ${n:+.5f}")
for k, v in gaps.items():
    av = [abs(z) for z in v]
    resets = sum(1 for i in range(1, len(v)) if abs(v[i - 1]) - abs(v[i]) > 0.008)
    print(f"{k} vs HSKSwap gap: median |gap| {100 * statistics.median(av):.2f}% | p90 {100 * pct(av, .9):.2f}% | max {100 * max(av):.2f}% | now {100 * v[-1]:+.2f}% | sharp gap closures (>0.8pt between samples): {resets}")
