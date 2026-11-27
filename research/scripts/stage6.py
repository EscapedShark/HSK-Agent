import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *
DODO = "0xc070B6a1386b0f13Caf24168539C2566Bda11E47"
NAMES = {"0x4ff515761864e7838b0adb8b5b2b8b7a068905dc": "HSKSwapV3pool", DODO.lower(): "DODOpool", "0x0000000000000000000000000000000000000000": "ZERO"}
tt = bs_get(f"/addresses/{DODO}/token-transfers?type=ERC-20")
txs = []
for it in tt.get("items", []):
    h = it.get("transaction_hash") or it.get("tx_hash")
    if h not in txs:
        txs.append(h)
for h in (txs[0], txs[3]):
    d = bs_get(f"/transactions/{h}")
    frm = d["from"]["hash"].lower(); to = d["to"]["hash"].lower()
    NAMES[frm] = "EOA(sender)"; NAMES[to] = "CALLED"
    print("\ntx", h, d.get("timestamp"), "| value", int(d.get("value") or 0) / 1e18, "HSK | status", d.get("status"), "| method", d.get("method"))
    tr = bs_get(f"/transactions/{h}/token-transfers?type=ERC-20")
    for t in tr.get("items", []):
        tok = t["token"].get("symbol"); dec = int(t["total"].get("decimals") or 18)
        a = t["from"]["hash"].lower(); b = t["to"]["hash"].lower()
        print(f"   {tok:>5} {int(t['total']['value']) / 10**dec:>16.6f}  {NAMES.get(a, a[:12])} -> {NAMES.get(b, b[:12])}")
    it = bs_get(f"/transactions/{h}/internal-transactions")
    for x in (it or {}).get("items", [])[:12]:
        v = int(x.get("value") or 0) / 1e18
        if v > 0:
            a = (x.get("from") or {}).get("hash", "").lower(); b = (x.get("to") or {}).get("hash", "").lower()
            print(f"   native {v:.6f} HSK  {NAMES.get(a, a[:12])} -> {NAMES.get(b, b[:12])}")
info = bs_get("/addresses/0x2d1b6b4b9eb5e43054a3a4fd1ee99abdb9ee28e5")
print("\ncalled contract:", info.get("name"), "| verified", info.get("is_verified"), "| creator", info.get("creator_address_hash"), "| created tx", info.get("creation_transaction_hash") or info.get("creation_tx_hash"))
c = bs_get("/addresses/0x2d1b6b4b9eb5e43054a3a4fd1ee99abdb9ee28e5/counters")
print("counters:", c)
c = bs_get("/addresses/0x7e093BA1474b79481f9B87D66c99a819F25e82E2/counters")
print("sender counters:", c)
