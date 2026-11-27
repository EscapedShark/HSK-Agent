import sys, os, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *
import hsklib, json, urllib.request
V3 = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"
head = int(rpc("eth_blockNumber", []), 16) - 5
for n in (5, 10, 20, 40, 60, 100):
    calls = [("eth_call", [{"to": V3, "data": sel("slot0()")}, hex(head - 300 * k)]) for k in range(n)]
    payload = [{"jsonrpc": "2.0", "id": i, "method": m, "params": p} for i, (m, p) in enumerate(calls)]
    t = time.time()
    try:
        req = urllib.request.Request(hsklib.RPC, data=json.dumps(payload).encode(), headers=hsklib.UA)
        with urllib.request.urlopen(req, timeout=60) as r:
            res = json.loads(r.read().decode())
        ok = sum(1 for x in res if "result" in x) if isinstance(res, list) else str(res)[:150]
        print(n, "ok", ok, round(time.time() - t, 2), "s")
    except Exception as e:
        body = ""
        try:
            body = e.read().decode()[:200]
        except Exception:
            pass
        print(n, "ERR", e, body)
