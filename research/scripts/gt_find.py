import json, urllib.request, time, sys
def get(path):
    req = urllib.request.Request("https://api.geckoterminal.com/api/v2" + path, headers={"Accept": "application/json", "User-Agent": "pool-explorer/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode())
hits = []
for p in range(1, 14):
    try:
        d = get(f"/networks?page={p}")
    except Exception as e:
        print("page", p, "err", e); break
    data = d.get("data", [])
    if not data: break
    for n in data:
        nid = n["id"]; name = n["attributes"].get("name", "") or ""
        if any(k in (nid + " " + name).lower() for k in ("hash", "hsk")):
            hits.append((nid, name))
    time.sleep(2.1)
print("networks:", hits)
for nid, name in hits:
    try:
        d = get(f"/networks/{nid}/dexes")
        print(nid, "dexes:", [(x["id"], x["attributes"]["name"]) for x in d["data"]])
    except Exception as e:
        print("dexes err", e)
    time.sleep(2.1)
    for page in (1, 2, 3):
        try:
            d = get(f"/networks/{nid}/pools?page={page}")
        except Exception as e:
            print("pools err", page, e); break
        if not d["data"]: break
        for x in d["data"]:
            a = x["attributes"]
            print(page, "|", a["name"], "|", a["address"], "| tvl", a.get("reserve_in_usd"), "| vol24", a["volume_usd"].get("h24"), "| tx24", a["transactions"]["h24"], "|", x["relationships"]["dex"]["data"]["id"], "| created", a.get("pool_created_at"))
        time.sleep(2.1)
