import sys, os, json, urllib.request, urllib.parse
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *
print("== Multicall3 code size:", (len(rpc("eth_getCode", ["0xcA11bde05977b3631167028862bE2a173976CA11", "latest"])) - 2) // 2, "bytes")
for nm, p in (("WHSK", "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"), ("WETH", "0xb92b79ed6b370D5cFee2E14B1D0983C258304C16"), ("WBTC", "0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A")):
    w = words(call(p, sel("slot0()")))
    print(f"== {nm} pool slot0: tick {sgn(w[1])} obsIndex {u(w[2])} obsCardinality {u(w[3])} obsCardinalityNext {u(w[4])} feeProtocol {u(w[5])} unlocked {u(w[6])}")
seen = set()
for q in ("QuoterV2", "Quoter", "SwapRouter", "SwapRouter02", "UniversalRouter", "NonfungiblePositionManager", "Permit2", "EACAggregatorProxy", "AggregatorProxy", "AccessControlledOCR2Aggregator", "Pyth", "API3", "RedStone", "Supra", "APRO", "DIA", "PriceFeed", "Oracle", "Chainlink"):
    d = bs_get("/search?q=" + urllib.parse.quote(q))
    items = (d or {}).get("items", [])
    hits = []
    for it in items:
        if it.get("type") not in ("contract", "address"):
            continue
        a = it.get("address_hash") or it.get("address")
        nm = it.get("name")
        if a in seen:
            continue
        seen.add(a)
        hits.append(f"{nm} {a} verified={it.get('is_smart_contract_verified')}")
    print(f"== search {q}: {len(hits)} hits", "; ".join(hits[:8]))
