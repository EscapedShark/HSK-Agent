"""What did the incumbent arbitrage bots actually earn on the dust pools?"""
import sys, os, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *

WHSK = "0xb210d2120d57b758ee163cffb43e73728c471cf1"
USDT = "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029"
POOLS = {
    "DODO": "0xc070B6a1386b0f13Caf24168539C2566Bda11E47",
    "HyperIndex": "0xF8365695ccC4FCa53241d7d42BbDc3b2e7d43AE4",
    "Woof": "0x340bDfC78724B3C4E28385462D9A36d469ad047B",
}
KNOWN = {"0x4ff515761864e7838b0adb8b5b2b8b7a068905dc": "HSKSwapV3", POOLS["DODO"].lower(): "DODO", POOLS["HyperIndex"].lower(): "HyperIndex", POOLS["Woof"].lower(): "Woof"}
PX = 0.0785  # USDT per WHSK, approx, for converting gas and WHSK-denominated profit

for pname, pool in POOLS.items():
    print(f"\n== {pname}: recent transactions touching the pool")
    tt = bs_get(f"/addresses/{pool}/token-transfers?type=ERC-20")
    txs = []
    items = (tt or {}).get("items", [])
    for it in items:
        h = it.get("transaction_hash") or it.get("tx_hash")
        if h not in txs:
            txs.append(h)
    if items:
        print(f"   page spans {items[-1].get('timestamp')} .. {items[0].get('timestamp')} | {len(txs)} distinct txs")
    tot_gross = tot_gas = 0.0
    n = 0
    senders, targets = {}, {}
    for h in txs[:16]:
        d = bs_get(f"/transactions/{h}")
        if not d:
            continue
        to = ((d.get("to") or {}).get("hash") or "").lower()
        frm = ((d.get("from") or {}).get("hash") or "").lower()
        fee = int((d.get("fee") or {}).get("value") or 0) / 1e18
        tr = bs_get(f"/transactions/{h}/token-transfers?type=ERC-20")
        flows = {}  # (addr, token) -> net
        touched = set()
        first_in = None
        for t in (tr or {}).get("items", []):
            tok = ((t.get("token") or {}).get("address_hash") or (t.get("token") or {}).get("address") or "").lower()
            dec = int((t.get("total") or {}).get("decimals") or 18)
            val = int((t.get("total") or {}).get("value") or 0) / 10**dec
            a = ((t.get("from") or {}).get("hash") or "").lower()
            b = ((t.get("to") or {}).get("hash") or "").lower()
            flows[(a, tok)] = flows.get((a, tok), 0.0) - val
            flows[(b, tok)] = flows.get((b, tok), 0.0) + val
            for x in (a, b):
                if x in KNOWN:
                    touched.add(KNOWN[x])
            if first_in is None and a in (to, frm):
                first_in = (val, "USDT" if tok == USDT else ("WHSK" if tok == WHSK else tok[:8]))
        # net of the caller-side addresses (bot contract + EOA)
        net_usdt = sum(v for (a, tok), v in flows.items() if a in (to, frm) and tok == USDT)
        net_whsk = sum(v for (a, tok), v in flows.items() if a in (to, frm) and tok == WHSK)
        gross = net_usdt + net_whsk * PX
        senders[frm] = senders.get(frm, 0) + 1
        targets[to] = targets.get(to, 0) + 1
        is_arb = len(touched) >= 2
        if is_arb:
            tot_gross += gross; tot_gas += fee * PX; n += 1
        print(f"   {d.get('timestamp')[:19]} | pools {sorted(touched)} | size {first_in} | caller net {net_usdt:+.6f} USDT {net_whsk:+.6f} WHSK = ${gross:+.5f} | gas {fee:.4f} HSK = ${fee * PX:.5f} | net ${gross - fee * PX:+.5f}")
        time.sleep(0.25)
    print(f"   summary: {n} two-pool txs | total gross ${tot_gross:.4f} | total gas ${tot_gas:.4f} | distinct senders {len(senders)} | called contracts {list(targets.items())[:4]}")
