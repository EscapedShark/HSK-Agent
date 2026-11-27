"""Map every contract holding the chain's major tokens; classify pools; group by pair."""
import sys, os, time, math, urllib.parse
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *

TOK = {
    "WHSK": ("0xb210d2120d57b758ee163cffb43e73728c471cf1", 18, 50.0, 6),
    "USDT": ("0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029", 6, 5.0, 4),
    "WETH": ("0xefd4bc9afd210517803f293ababd701caeecdfd0", 18, 0.003, 4),
    "WBTC": ("0x6119ca49a79f5825c8b345f8d7ac36b272565b14", 8, 0.0001, 1),
    "USDC.e": ("0x054ed45810dbbab8b27668922d110669c9d88d0a", 6, 5.0, 2),
}
ADDR2SYM = {v[0]: k for k, v in TOK.items()}
DEC = {v[0]: v[1] for v in TOK.values()}
Q96 = 2**96

holders = {}  # addr -> {"name":..., "bal": {sym: amt}}
for sym, (taddr, dec, minbal, pages) in TOK.items():
    params = None
    for pg in range(pages):
        path = f"/tokens/{taddr}/holders" + (("?" + urllib.parse.urlencode(params)) if params else "")
        d = bs_get(path)
        if not d:
            break
        for it in d.get("items", []):
            a = it["address"]
            if not a.get("is_contract"):
                continue
            amt = int(it["value"]) / 10**dec
            if amt < minbal:
                continue
            h = holders.setdefault(a["hash"].lower(), {"name": a.get("name"), "bal": {}})
            h["bal"][sym] = amt
        params = d.get("next_page_params")
        if not params:
            break
        time.sleep(0.2)
print("contracts holding major tokens above dust:", len(holders))

addrs = list(holders)
SIG = ["token0()", "token1()", "slot0()", "getReserves()", "_BASE_TOKEN_()", "_QUOTE_TOKEN_()", "fee()", "liquidity()"]
info = {}
for c in range(0, len(addrs), 5):
    chunk = addrs[c:c + 5]
    calls = [("eth_call", [{"to": a, "data": sel(s)}, "latest"]) for a in chunk for s in SIG]
    res = batch(calls)
    for k, a in enumerate(chunk):
        r = res[len(SIG) * k:len(SIG) * (k + 1)]
        ok = lambda x: isinstance(x, str) and len(x) >= 66
        d = {}
        if ok(r[0]) and ok(r[1]):
            d["t0"] = addr(words(r[0])[0]); d["t1"] = addr(words(r[1])[0])
            if ok(r[2]) and len(r[2]) >= 2 + 64 * 2:
                d["type"] = "V3"; d["sq"] = u(words(r[2])[0]) / Q96
                d["fee"] = u(words(r[6])[0]) / 1e6 if ok(r[6]) else None
                d["L"] = u(words(r[7])[0]) if ok(r[7]) else 0
            elif ok(r[3]) and len(r[3]) >= 2 + 64 * 2:
                d["type"] = "V2"; w = words(r[3]); d["r0"] = u(w[0]); d["r1"] = u(w[1])
        elif ok(r[4]) and ok(r[5]):
            d["type"] = "DODO"; d["t0"] = addr(words(r[4])[0]); d["t1"] = addr(words(r[5])[0])
        info[a] = d

# token metadata for unknown tokens
need = set()
for d in info.values():
    for k in ("t0", "t1"):
        if k in d and d[k] not in DEC:
            need.add(d[k])
need = list(need)
for c in range(0, len(need), 18):
    chunk = need[c:c + 18]
    res = batch([("eth_call", [{"to": t, "data": sel(s)}, "latest"]) for t in chunk for s in ("symbol()", "decimals()")])
    for k, t in enumerate(chunk):
        s, dcm = res[2 * k], res[2 * k + 1]
        ADDR2SYM[t] = (dec_str(s) if isinstance(s, str) and len(s) > 2 else None) or t[:8]
        DEC[t] = u(words(dcm)[0]) if isinstance(dcm, str) and len(dcm) >= 66 else 18

# reserves for V3 (balances) and DODO (state)
calls = []; keys = []
for a, d in info.items():
    if d.get("type") == "V3":
        for k in ("t0", "t1"):
            calls.append(("eth_call", [{"to": d[k], "data": sel("balanceOf(address)") + enc_addr(a)}, "latest"])); keys.append((a, k))
    elif d.get("type") == "DODO":
        calls.append(("eth_call", [{"to": a, "data": sel("getPMMStateForCall()")}, "latest"])); keys.append((a, "pmm"))
for c in range(0, len(calls), 36):
    res = batch(calls[c:c + 36])
    for (a, k), r in zip(keys[c:c + 36], res):
        if not isinstance(r, str) or len(r) < 66:
            continue
        d = info[a]
        if k == "pmm":
            w = [u(x) for x in words(r)]
            if len(w) >= 7:
                d["r0"] = w[2]; d["r1"] = w[3] + w[0] * w[4] // 10**18 if w[1] == 10**18 else w[3]
                d["K"] = w[1] / 1e18
        else:
            d["b" + k[1]] = u(words(r)[0])

v3 = info["0x4ff515761864e7838b0adb8b5b2b8b7a068905dc"]
PX = {"USDT": 1.0, "USDC.e": 1.0, "WHSK": v3["sq"] ** 2 * 1e12, "WETH": float(sys.argv[1]), "WBTC": float(sys.argv[2])}
print("reference prices used:", {k: round(v, 5) for k, v in PX.items()})

pools = []
for a, d in info.items():
    if "type" not in d:
        continue
    s0, s1 = ADDR2SYM.get(d["t0"], d["t0"][:8]), ADDR2SYM.get(d["t1"], d["t1"][:8])
    if d["type"] == "V3":
        a0 = d.get("b0", 0) / 10**DEC[d["t0"]]; a1 = d.get("b1", 0) / 10**DEC[d["t1"]]
        price = d["sq"] ** 2 * 10 ** (DEC[d["t0"]] - DEC[d["t1"]])
    else:
        a0 = d.get("r0", 0) / 10**DEC[d["t0"]]; a1 = d.get("r1", 0) / 10**DEC[d["t1"]]
        price = (a1 / a0) if a0 else 0
    v0 = a0 * PX[s0] if s0 in PX else None; v1 = a1 * PX[s1] if s1 in PX else None
    if v0 is not None and v1 is not None:
        depth = v0 + v1
    elif v0 is not None:
        depth = 2 * v0
    elif v1 is not None:
        depth = 2 * v1
    else:
        depth = 0
    pools.append(dict(addr=a, type=d["type"], s0=s0, s1=s1, a0=a0, a1=a1, price=price, depth=depth, fee=d.get("fee"), name=holders[a]["name"], d=d))
pools.sort(key=lambda x: -x["depth"])
print(f"\npools found: {len(pools)} | depth >= $1,000: {sum(p['depth'] >= 1000 for p in pools)} | $100-$1,000: {sum(100 <= p['depth'] < 1000 for p in pools)} | < $100: {sum(p['depth'] < 100 for p in pools)}")
print("total depth of all pools: $", round(sum(p["depth"] for p in pools)))
for p in pools[:28]:
    print(f"  ${p['depth']:>10,.0f} | {p['type']:<4} | {p['s0']}/{p['s1']:<10} | fee {p['fee']} | {p['a0']:,.4f} + {p['a1']:,.4f} | px {p['price']:.6g} | {p['addr']} | {p['name']}")

print("\n== pairs that have two or more pools (each >= $20 deep)")
groups = {}
for p in pools:
    if p["depth"] >= 20:
        groups.setdefault(frozenset((p["s0"], p["s1"])), []).append(p)
for g, ps in sorted(groups.items(), key=lambda kv: -sorted(x["depth"] for x in kv[1])[-2] if len(kv[1]) > 1 else 0):
    if len(ps) < 2:
        continue
    ps.sort(key=lambda x: -x["depth"])
    base = ps[0]
    print(" ", "/".join(sorted(g)), "|", len(ps), "pools | depths $", [round(x["depth"]) for x in ps])
    for x in ps[1:]:
        # express both prices in the same orientation
        px = x["price"] if (x["s0"] == base["s0"]) else (1 / x["price"] if x["price"] else 0)
        gap = px / base["price"] - 1 if base["price"] else 0
        small = x["depth"] / 2
        g_net = max(0.0, abs(gap) - 0.006)
        print(f"      vs deepest: gap {100 * gap:+.2f}% | small pool one side ${small:,.0f} | rough optimal gross ${small * g_net ** 2 / 4:.4f} (gas ~$0.012)")

print("\n== non-pool contracts holding the majors (top by value)")
others = []
for a, h in holders.items():
    if "type" in info.get(a, {}):
        continue
    val = sum(amt * PX[s] for s, amt in h["bal"].items())
    others.append((val, a, h))
others.sort(reverse=True)
for val, a, h in others[:14]:
    print(f"  ${val:>10,.0f} | {a} | {h['name']} | " + ", ".join(f"{s} {amt:,.4f}" for s, amt in h["bal"].items()))

print("\n== activity on the three main HSKSwap pools")
for nm, a in (("WHSK/USDT", "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"), ("WETH/USDT", "0xb92b79ed6b370D5cFee2E14B1D0983C258304C16"), ("WBTC/USDT", "0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A")):
    c = bs_get(f"/addresses/{a}/counters") or {}
    tt = bs_get(f"/addresses/{a}/token-transfers?type=ERC-20") or {}
    items = tt.get("items", [])
    txs = []
    for it in items:
        h = it.get("transaction_hash") or it.get("tx_hash")
        if h not in txs:
            txs.append(h)
    span = (items[0].get("timestamp"), items[-1].get("timestamp")) if items else None
    print(f"  {nm}: lifetime token transfers {c.get('token_transfers_count')} | last 50 transfers = {len(txs)} txs spanning {span}")
    callers = {}
    for h in txs[:12]:
        d = bs_get(f"/transactions/{h}")
        if not d:
            continue
        key = ((d.get("to") or {}).get("hash", "")[:10], (d.get("to") or {}).get("name"), d.get("method"))
        callers[key] = callers.get(key, 0) + 1
    print("     called contracts in the latest 12 txs:", sorted(callers.items(), key=lambda kv: -kv[1])[:5])
