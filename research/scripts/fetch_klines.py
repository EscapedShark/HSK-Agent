import json, sys, time, urllib.request, urllib.error, os, csv

BASE = "https://data-api.binance.vision/api/v3/klines"
OUT = sys.argv[1]
START_MS = int(sys.argv[2])
SYMS = sys.argv[3:]
os.makedirs(OUT, exist_ok=True)

def get(url, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "kline-fetch/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            if e.code in (400, 404):
                return None
            time.sleep(1.5 * (i + 1))
        except Exception:
            time.sleep(1.5 * (i + 1))
    return None

now_ms = int(time.time() * 1000)
for s in SYMS:
    sym = s + "USDT"
    rows = []
    t = START_MS
    while t < now_ms:
        d = get(f"{BASE}?symbol={sym}&interval=1h&startTime={t}&limit=1000")
        if not d:
            break
        rows.extend(d)
        last = d[-1][0]
        if len(d) < 1000:
            break
        t = last + 3600_000
        time.sleep(0.08)
    if not rows:
        print(sym, "NO DATA", flush=True)
        continue
    with open(os.path.join(OUT, s + ".csv"), "w", newline="") as f:
        w = csv.writer(f)
        for k in rows:
            w.writerow([k[0], k[1], k[2], k[3], k[4], k[5]])
    print(sym, len(rows), rows[0][0], rows[-1][0], flush=True)
print("DONE", flush=True)
