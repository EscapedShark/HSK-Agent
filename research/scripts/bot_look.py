import sys, os, time, urllib.parse
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *
BOT = "0x112745933caa2e340d3691ad9a4eeaa365cab790"
MAIN = {"WHSK/USDT": "0x4ff515761864e7838b0adb8b5b2b8b7a068905dc", "WETH/USDT": "0xb92b79ed6b370d5cfee2e14b1d0983c258304c16", "WBTC/USDT": "0xd9ea2ce468957ba49ccc38c4758ed6ecd561449a"}
# token identity of the HASHOO pools
for nm, p in (("Pair 0xd8b2", "0xd8B24e241b47b40dD38496317288A5dc9e5118bF"), ("V3 0xd4aa", "0xd4aa0CA4Abd7B8Aab8677c123c1dDbf65cC417D8"), ("Huskey 0x1985", "0x1985914e3c753DDf55E3BeBB012B571599A5566d")):
    t0 = addr(words(call(p, sel("token0()")))[0]); t1 = addr(words(call(p, sel("token1()")))[0])
    print(nm, "token0", t0, dec_str(call(t0, sel("symbol()"))), "| token1", t1, dec_str(call(t1, sel("symbol()"))))
info = bs_get(f"/addresses/{BOT}") or {}
cnt = bs_get(f"/addresses/{BOT}/counters") or {}
print("\nbot", BOT, "| creator", info.get("creator_address_hash"), "| counters", cnt)
for nm, pool in MAIN.items():
    rows = []
    params = None
    for pg in range(4):
        path = f"/addresses/{pool}/token-transfers?type=ERC-20" + (("&" + urllib.parse.urlencode(params)) if params else "")
        d = bs_get(path)
        if not d:
            break
        for it in d.get("items", []):
            tok = (it.get("token") or {}).get("symbol"); dec = int((it.get("total") or {}).get("decimals") or 18)
            val = int((it.get("total") or {}).get("value") or 0) / 10**dec
            to_pool = ((it.get("to") or {}).get("hash") or "").lower() == pool
            other = ((it.get("from") if to_pool else it.get("to")) or {}).get("hash", "").lower()
            rows.append((it.get("timestamp"), it.get("transaction_hash") or it.get("tx_hash"), tok, val, to_pool, other))
        params = d.get("next_page_params")
        if not params:
            break
        time.sleep(0.2)
    # group per tx
    txs = {}
    for ts, h, tok, val, to_pool, other in rows:
        t = txs.setdefault(h, {"ts": ts, "in": None, "out": None, "cp": set()})
        (t.__setitem__("in", (tok, val)) if to_pool else t.__setitem__("out", (tok, val)))
        t["cp"].add(other)
    lst = sorted(txs.values(), key=lambda x: x["ts"])
    usd = lambda leg: (leg[1] if leg and leg[0] == "USDT" else None)
    sizes = [usd(t["in"]) or usd(t["out"]) or 0 for t in lst]
    botn = sum(1 for t in lst if BOT in t["cp"])
    buys = sum(1 for t in lst if t["in"] and t["in"][0] == "USDT")
    print(f"\n{nm}: {len(lst)} swaps from {lst[0]['ts'][:19]} to {lst[-1]['ts'][:19]} | by the bot: {botn} | USDT-in (buys of the asset): {buys}, sells: {len(lst) - buys} | USDT size median {sorted(sizes)[len(sizes) // 2]:.2f} max {max(sizes):.2f} total {sum(sizes):.0f}")
    for t in lst[-10:]:
        print("    ", t["ts"][11:19], "in", t["in"], "out", t["out"], "| bot" if BOT in t["cp"] else "| other")
