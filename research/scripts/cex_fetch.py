"""Fetch 5-minute exchange closes: Binance ETH/BTC, MEXC + Gate HSK."""
import sys, os, json, time, csv, urllib.request, urllib.error

OUT = sys.argv[1]
DAYS = int(sys.argv[2])
os.makedirs(OUT, exist_ok=True)
now = int(time.time())
start = now - DAYS * 86400


def get(url, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "kline-fetch/1.0", "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            print("HTTP", e.code, url[:90], flush=True)
            time.sleep(2 + 2 * i)
        except Exception as e:
            time.sleep(2 + 2 * i)
    return None


def save(name, rows):
    rows = sorted(set(rows))
    with open(os.path.join(OUT, name + ".csv"), "w", newline="") as f:
        w = csv.writer(f)
        for r in rows:
            w.writerow(r)
    print(name, len(rows), rows[0][0] if rows else None, rows[-1][0] if rows else None, flush=True)


def binance_like(base, sym, name):
    rows = []
    t = start * 1000
    while t < now * 1000:
        d = get(f"{base}?symbol={sym}&interval=5m&startTime={t}&limit=1000")
        if not d:
            break
        rows += [(int(k[0]) // 1000, float(k[4])) for k in d]
        if len(d) < 2:
            break
        t = int(d[-1][0]) + 300_000
        time.sleep(0.15)
    save(name, rows)


binance_like("https://data-api.binance.vision/api/v3/klines", "ETHUSDT", "ETH_binance")
binance_like("https://data-api.binance.vision/api/v3/klines", "BTCUSDT", "BTC_binance")
binance_like("https://api.mexc.com/api/v3/klines", "HSKUSDT", "HSK_mexc")

rows = []
t = start
while t < now:
    to = min(now, t + 300 * 900)
    d = get(f"https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=HSK_USDT&interval=5m&from={t}&to={to}")
    if d:
        rows += [(int(k[0]), float(k[2])) for k in d]
    t = to + 300
    time.sleep(0.2)
save("HSK_gate", rows)
print("DONE", flush=True)
