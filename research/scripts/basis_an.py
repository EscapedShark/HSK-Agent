"""HSKSwap main pools vs exchange reference prices: how far do they drift, who closes the gap,
and how much is the gap-closing worth per day?"""
import sys, os, csv, math, statistics

ONCHAIN = sys.argv[1]; CEX = sys.argv[2]
Q96 = 2**96
FEE = 0.003


def load_cex(name):
    d = {}
    with open(os.path.join(CEX, name + ".csv")) as f:
        for r in csv.reader(f):
            d[int(r[0])] = float(r[1])
    return d


REF = {"WHSK": load_cex("HSK_gate"), "WETH": load_cex("ETH_binance"), "WBTC": load_cex("BTC_binance")}
SCALE = {"WHSK": 1e12, "WETH": 1e12, "WBTC": 1e2}
DEPTH = {"WHSK": 414000.0, "WETH": 41700.0, "WBTC": 44335.0}  # USDT side, current
rows = []
with open(ONCHAIN) as f:
    for r in csv.DictReader(f):
        try:
            rows.append({k: int(v) for k, v in r.items()})
        except Exception:
            pass
rows.sort(key=lambda x: x["ts"])
print("on-chain samples", len(rows), "| days", round((rows[-1]["ts"] - rows[0]["ts"]) / 86400, 2))


def ref_at(asset, ts):
    T = ((ts - 300) // 300) * 300
    for k in range(8):
        v = REF[asset].get(T - 300 * k)
        if v:
            return v
    return None


def pct(v, p):
    s = sorted(v); i = (len(s) - 1) * p; lo = int(i); hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (i - lo)


for asset, col in (("WETH", "sq_weth"), ("WBTC", "sq_wbtc"), ("WHSK", "sq_whsk")):
    ser = []
    for x in rows:
        p = (x[col] / Q96) ** 2 * SCALE[asset]
        q = ref_at(asset, x["ts"])
        if q:
            ser.append((x["ts"], p, q, p / q - 1))
    b = [s[3] for s in ser]
    ab = [abs(z) for z in b]
    days = (ser[-1][0] - ser[0][0]) / 86400
    moves = sum(1 for i in range(1, len(ser)) if ser[i][1] != ser[i - 1][1])
    print(f"\n===== {asset}/USDT pool vs exchange price ({len(ser)} samples, {days:.1f} days) =====")
    print(f"gap (pool/exchange - 1): mean {100 * statistics.mean(b):+.2f}% median {100 * statistics.median(b):+.2f}% | |gap| median {100 * pct(ab, .5):.2f}% p75 {100 * pct(ab, .75):.2f}% p90 {100 * pct(ab, .9):.2f}% p99 {100 * pct(ab, .99):.2f}% max {100 * max(ab):.2f}%")
    print("share of time |gap| exceeds: " + " | ".join(f"{th}%: {100 * sum(z > th / 100 for z in ab) / len(ab):.1f}%" for th in (0.3, 0.6, 1.0, 1.5, 2.0, 3.0)))
    print(f"10-min samples in which the pool price changed: {moves} ({moves / days:.1f} per day)")
    # incumbent trigger: gap just before a sharp closure
    trig = [abs(ser[i - 1][3]) for i in range(1, len(ser)) if abs(ser[i - 1][3]) - abs(ser[i][3]) > 0.004 and ser[i][1] != ser[i - 1][1]]
    if trig:
        print(f"gap size right before someone closes it by >0.4pt: n={len(trig)} ({len(trig) / days:.1f}/day) median {100 * statistics.median(trig):.2f}% p25 {100 * pct(trig, .25):.2f}% p75 {100 * pct(trig, .75):.2f}%")
    for th in (0.008, 0.012):
        eps = []; cur = None
        for ts, p, q, g in ser:
            if abs(g) > th:
                if cur is None:
                    cur = [ts, ts, abs(g)]
                else:
                    cur[1] = ts; cur[2] = max(cur[2], abs(g))
            elif cur is not None:
                eps.append(cur); cur = None
        if cur is not None:
            eps.append(cur)
        if eps:
            durs = [(e[1] - e[0]) / 3600 + 1 / 6 for e in eps]
            print(f"episodes with |gap| > {100 * th:.1f}%: {len(eps)} ({len(eps) / days:.1f}/day) | median duration {statistics.median(durs):.1f} h | median peak {100 * statistics.median(e[2] for e in eps):.2f}%")

    # value of gap-closing for a single arbitrageur, replayed on the exchange path (5-min closes)
    ref = sorted((t, v) for t, v in REF[asset].items() if ser[0][0] <= t + 300 <= ser[-1][0])
    for theta in (0.005, 0.008, 0.012, 0.018):
        p = ser[0][1]
        y = DEPTH[asset]; x = y / p
        k = x * y
        a = 0.0; c = 0.0; prof = 0.0; n = 0; maxinv = 0.0; vol = 0.0
        for t, q in ref:
            if p < q * (1 - theta):
                p2 = q * (1 - FEE)
                x2 = math.sqrt(k / p2); y2 = math.sqrt(k * p2)
                pay = (y2 - y) / (1 - FEE); got = x - x2
                prof += q * got - pay; a += got; c -= pay; vol += pay; n += 1
                x, y, p = x2, y2, p2
            elif p > q / (1 - theta):
                p2 = q / (1 - FEE)
                x2 = math.sqrt(k / p2); y2 = math.sqrt(k * p2)
                give = (x2 - x) / (1 - FEE); got = y - y2
                prof += got - q * give; a -= give; c += got; vol += got; n += 1
                x, y, p = x2, y2, p2
            maxinv = max(maxinv, abs(a) * q)
        q_end = ref[-1][1]
        print(f"   trigger {100 * theta:.1f}%: {n / days:5.1f} trades/day | volume ${vol / days:8,.0f}/day | profit marked at exchange price ${prof / days:7.2f}/day | on-chain only (no hedge) ${(a * q_end + c) / days:7.2f}/day | inventory swing needed up to ${maxinv:,.0f}")

# ---- patient execution on the ACTUAL pool path (small orders, so no feedback on the pool)
print("\n\n===== patient vs immediate execution of a $100 order, measured against the exchange price at fill time =====")
CLIP = 100.0
for asset, col in (("WETH", "sq_weth"), ("WBTC", "sq_wbtc"), ("WHSK", "sq_whsk")):
    ser = []
    for x in rows:
        p = (x[col] / Q96) ** 2 * SCALE[asset]
        q = ref_at(asset, x["ts"])
        if q:
            ser.append((x["ts"], p, q))
    cost = FEE + CLIP / DEPTH[asset]
    step = 24  # new order every 4 hours (10-min samples)
    horizon = 144  # 24 hours to get it done
    for side in ("buy", "sell"):
        def edge(i):
            ts, p, q = ser[i]
            return (q / (p * (1 + cost)) - 1) if side == "buy" else (p * (1 - cost) / q - 1)
        starts_ = list(range(0, len(ser) - horizon, step))
        naive = [edge(i) for i in starts_]
        line = f"{asset} {side:<4} | immediate: avg {100 * statistics.mean(naive):+.2f}% vs exchange (n={len(naive)})"
        for theta in (0.005, 0.010):
            res = []; waits = []; filled = 0
            for i in starts_:
                j_fill = None
                for j in range(i, i + horizon):
                    if edge(j) >= theta:
                        j_fill = j; break
                if j_fill is None:
                    j_fill = i + horizon - 1
                else:
                    filled += 1
                res.append(edge(j_fill)); waits.append((j_fill - i) / 6)
            line += f" | wait for >= {100 * theta:.1f}% better: avg {100 * statistics.mean(res):+.2f}%, hit {100 * filled / len(starts_):.0f}% of orders within 24h, median wait {statistics.median(waits):.1f} h"
        print(line)
