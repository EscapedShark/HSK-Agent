import json, urllib.request, urllib.error, time, sys, os
DATA = sys.argv[1]
BS = "https://hsk.blockscout.com/api/v2"
def get(url, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "pool-explorer/1.0"})
            with urllib.request.urlopen(req, timeout=40) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            print("HTTP", e.code, url); 
            if e.code in (404, 400, 422): return None
            time.sleep(3)
        except Exception as e:
            print("ERR", e, url); time.sleep(3)
    return None
pools = json.load(open(os.path.join(DATA, "gt_hsk_pools.json")))
toks = {}
for x in pools:
    a = x["attributes"]; r = x["relationships"]
    b = r["base_token"]["data"]["id"].split("_")[1]; q = r["quote_token"]["data"]["id"].split("_")[1]
    print(a["name"], "base", b, "quote", q, "price_usd base", a.get("base_token_price_usd"), "quote", a.get("quote_token_price_usd"))
    n = a["name"].split(" / ")
    toks[n[0].strip()] = b; toks[n[1].strip().split(" ")[0]] = q
print(toks)
for sym, addr in toks.items():
    t = get(f"{BS}/tokens/{addr}")
    if t:
        print("\n==", sym, addr, "| name", t.get("name"), "| symbol", t.get("symbol"), "| dec", t.get("decimals"), "| holders", t.get("holders_count") or t.get("holders"), "| supply", t.get("total_supply"), "| rate", t.get("exchange_rate"), "| mcap", t.get("circulating_market_cap"))
    h = get(f"{BS}/tokens/{addr}/holders")
    if h:
        dec = int((t or {}).get("decimals") or 18)
        for it in h.get("items", [])[:50]:
            ad = it["address"]
            if ad.get("is_contract"):
                print("   C", ad["hash"], "|", ad.get("name"), "| verified", ad.get("is_verified"), "| bal", round(int(it["value"]) / 10**dec, 4))
        eoa = [it for it in h.get("items", [])[:50] if not it["address"].get("is_contract")]
        print("   (top-50 EOAs:", len(eoa), "; largest EOA bal", round(int(eoa[0]["value"]) / 10**dec, 2) if eoa else None, ")")
# other tokens named USDT / USDC / WETH / WBTC on the chain (identity ambiguity check)
for q in ("USDT", "USDC", "WHSK", "WETH", "WBTC"):
    s = get(f"{BS}/tokens?q={q}&type=ERC-20")
    if s:
        print("\nsearch", q, ":")
        for it in s.get("items", [])[:12]:
            print("   ", it.get("symbol"), "|", it.get("name"), "|", it.get("address_hash") or it.get("address"), "| holders", it.get("holders_count") or it.get("holders"), "| supply", it.get("total_supply"), "| dec", it.get("decimals"))
