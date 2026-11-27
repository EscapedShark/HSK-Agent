import sys, os, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *
now = int(rpc("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)
EAC = ["0xbB091f3b515059b7A887eDcC73dC2a2Fa65E0242", "0x76c4e761da5866d8b2f6741093EbBff8943c0B08", "0x244Ce344df8837c9d938867E2Ffbf0E4B0169B56", "0x823d7f90f7A3498DB6595886b6B5dC95E6B0B7f3", "0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b", "0x204ED500ab56A2E19B051561258E3A45c850360F", "0x4EE2F9B7cf3A68966c370F3eb2C16613d3235245", "0x09eFC8C8F08B810F1F76B0c926D6dCeb37409665"]
print("== Chainlink-style aggregators (description / answer / age)")
for a in EAC:
    ds = trycall(a, sel("description()")); dc = trycall(a, sel("decimals()")); lr = trycall(a, sel("latestRoundData()"))
    desc = dec_str(ds) if ds and len(ds) > 2 else None
    if lr and len(lr) >= 2 + 64 * 5 and dc and len(dc) > 2:
        w = words(lr); d = u(words(dc)[0])
        ans = sgn(w[1]) / 10**d; upd = u(w[3])
        agg = trycall(a, sel("aggregator()"))
        print(f"   {a} | {desc} | answer {ans} | updated {round((now - upd) / 60, 1)} min ago | aggregator {addr(words(agg)[0]) if agg and len(agg) > 2 else 'n/a'}")
    else:
        print(f"   {a} | {desc} | latestRoundData n/a")
print("== Supra aggregators (first 50 from search)")
import urllib.parse
d = bs_get("/search?q=SupraAggregator")
items = [it for it in (d or {}).get("items", []) if it.get("type") in ("contract", "address")]
for it in items[:50]:
    a = it.get("address_hash") or it.get("address")
    ds = trycall(a, sel("description()")); lr = trycall(a, sel("latestRoundData()")); dc = trycall(a, sel("decimals()"))
    desc = dec_str(ds) if ds and len(ds) > 2 else None
    if desc and any(k in desc.upper() for k in ("ETH", "BTC", "HSK", "USDT")):
        if lr and len(lr) >= 2 + 64 * 5 and dc and len(dc) > 2:
            w = words(lr); dd = u(words(dc)[0])
            print(f"   {a} | {desc} | answer {sgn(w[1]) / 10**dd} | updated {round((now - u(w[3])) / 60, 1)} min ago")
        else:
            print(f"   {a} | {desc} | no latestRoundData")
print("== API3 proxies")
for a in ("0xe63D38cE1E7afD70701F030127B716074963Ec4A", "0xc9E850EEDD468B2216cb20CBA7812F2BC161F503"):
    r = trycall(a, sel("read()"))
    dapi = trycall(a, sel("dapiName()"))
    if r and len(r) >= 130:
        w = words(r)
        print(f"   {a} | dapiName {dec_str(dapi) if dapi else None} | value {sgn(w[0]) / 1e18} | updated {round((now - u(w[1])) / 60, 1)} min ago")
print("== which routers/quoters belong to the HSKSwap factory 0x972ca9d1...")
for nm, a in [("QuoterV2", x) for x in ("0x1095A23A4812185344D9abd5143191D8a3A7E36f", "0xac93261773227bDE8e462Ff864fFB2d4069f140D", "0x67E160fe675E2252DBB679baFaC94C83a672b23c", "0x65bd4f1e959f9a6eD51505016f4d03069E386A5f", "0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD", "0x1E7Bce2cb6b1F3f61232878605790F09eD22C8e5")] + [("SwapRouter", x) for x in ("0x56d15cF00b5D853D6eE4CbB1463E6DAD2899fBf5", "0xa914002317C68134bEda7599957748950495c9eB", "0x1f3858C46F8F6fE76260b8208995D228C5cddc64", "0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3", "0xE6e2b59DAE40158C2a830D0093949F0F6d582546")] + [("UniversalRouter", x) for x in ("0x04430309556163B310d90df1340ac6F48f3E79Db", "0x76D86a6E224B19270c2cdA31477a4c79B2d56918", "0x7854700574570654edc33F74911D20253440a705", "0x5b3B8D793858dE64AD0b68FA7aCC16E42C80fDD8", "0x4d8c1858631518afbFf1196f807a13c808226bD6")]:
    f = trycall(a, sel("factory()")) or trycall(a, sel("factoryV2()"))
    fv3 = trycall(a, sel("v3Factory()"))
    fa = addr(words(f)[0]) if f and len(f) > 2 else None
    print(f"   {nm} {a} factory {fa} {'<-- HSKSwap' if fa and fa.lower() == '0x972ca9d1662f5e029cd18327d29026532e84c742' else ''}")
