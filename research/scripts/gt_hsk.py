import json, urllib.request, urllib.error, time, sys, os
OUT = sys.argv[1]
def get(path, tries=6):
    for i in range(tries):
        try:
            req = urllib.request.Request("https://api.geckoterminal.com/api/v2" + path, headers={"Accept": "application/json", "User-Agent": "pool-explorer/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            if e.code == 429:
                time.sleep(12 + 6 * i); continue
            print("HTTP", e.code, path); return None
        except Exception as e:
            time.sleep(4)
    return None
nid = "hashkey"
d = get(f"/networks/{nid}/dexes")
print("dexes:", [(x["id"], x["attributes"]["name"]) for x in (d or {}).get("data", [])])
allp = []
for page in range(1, 6):
    time.sleep(4)
    d = get(f"/networks/{nid}/pools?page={page}&include=dex")
    if not d or not d.get("data"): break
    allp.extend(d["data"])
json.dump(allp, open(os.path.join(OUT, "gt_hsk_pools.json"), "w"))
print("n pools:", len(allp))
for x in allp:
    a = x["attributes"]
    print(a["name"], "|", a["address"], "| tvl", a.get("reserve_in_usd"), "| vol24", a["volume_usd"].get("h24"), "| tx24", a["transactions"]["h24"], "|", x["relationships"]["dex"]["data"]["id"], "| created", a.get("pool_created_at"))
