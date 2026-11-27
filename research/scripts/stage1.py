import sys, os, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *

assert keccak256(b"").hex() == "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470", keccak256(b"").hex()
assert sel("transfer(address,uint256)") == "0xa9059cbb"
assert sel("slot0()") == "0x3850c7bd" and sel("getReserves()") == "0x0902f1ac"
print("keccak ok")

WHSK = "0xb210d2120d57b758ee163cffb43e73728c471cf1"
USDT = "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029"
WETH = "0xefd4bc9afd210517803f293ababd701caeecdfd0"
SYM = {WHSK: "WHSK", USDT: "USDT", WETH: "WETH"}


def symof(a):
    a = a.lower()
    if a in SYM:
        return SYM[a]
    r = trycall(a, sel("symbol()"))
    SYM[a] = (dec_str(r) if r else "?") or "?"
    return SYM[a]


def decof(a):
    r = trycall(a, sel("decimals()"))
    return u(words(r)[0]) if r and len(r) > 2 else None


head = int(rpc("eth_blockNumber", []), 16)
bh = rpc("eth_getBlockByNumber", [hex(head), False])
bo = rpc("eth_getBlockByNumber", [hex(head - 200000), False])
bt = rpc("eth_getBlockByNumber", [hex(30646775), False])
th, to_, tt = int(bh["timestamp"], 16), int(bo["timestamp"], 16), int(bt["timestamp"], 16)
print("head", head, time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(th)), "UTC | avg block time", round((th - to_) / 200000, 3), "s")
print("team block 30646775 at", time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(tt)), "UTC | blocks ago", head - 30646775)
gp = int(rpc("eth_gasPrice", []), 16)
print("gasPrice wei", gp, "=", gp / 1e9, "gwei | basefee", int(bh.get("baseFeePerGas", "0x0"), 16) / 1e9, "gwei")

print("\n-- batch probe")
try:
    print(batch([("eth_blockNumber", []), ("eth_chainId", []), ("eth_gasPrice", [])]))
except Exception as e:
    print("batch err", e)

print("\n-- V3-style pools")
for p in ["0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC", "0xd4aa0CA4Abd7B8Aab8677c123c1dDbf65cC417D8", "0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A", "0xb92b79ed6b370D5cFee2E14B1D0983C258304C16"]:
    try:
        t0 = addr(words(call(p, sel("token0()")))[0])
        t1 = addr(words(call(p, sel("token1()")))[0])
        fee = u(words(call(p, sel("fee()")))[0])
        ts_ = sgn(words(call(p, sel("tickSpacing()")))[0])
        L = u(words(call(p, sel("liquidity()")))[0])
        s0 = words(call(p, sel("slot0()")))
        fac = addr(words(call(p, sel("factory()")))[0])
        sq = u(s0[0])
        tick = sgn(s0[1])
        d0, d1 = decof(t0), decof(t1)
        price = (sq / 2**96) ** 2 * 10 ** (d0 - d1)
        b0 = u(words(call(t0, sel("balanceOf(address)") + enc_addr(p)))[0]) / 10**d0
        b1 = u(words(call(t1, sel("balanceOf(address)") + enc_addr(p)))[0]) / 10**d1
        print(p, symof(t0), "/", symof(t1), "| fee", fee / 1e4, "% | tickSpacing", ts_, "| tick", tick, "| L", L, "| price t1/t0", price, "| bal", round(b0, 4), round(b1, 4), "| factory", fac)
    except Exception as e:
        print(p, "ERR", e)

print("\n-- DODO pool")
D = "0xc070B6a1386b0f13Caf24168539C2566Bda11E47"
for name in ["_BASE_TOKEN_()", "_QUOTE_TOKEN_()", "_BASE_RESERVE_()", "_QUOTE_RESERVE_()", "_BASE_TARGET_()", "_QUOTE_TARGET_()", "_LP_FEE_RATE_()", "_MT_FEE_RATE_MODEL_()", "_K_()", "_I_()", "getMidPrice()", "version()", "getPMMStateForCall()", "_RState_()", "_IS_OPEN_TWAP_()", "_OWNER_()"]:
    r = trycall(D, sel(name))
    if r is None or r == "0x":
        print("  ", name, "-> n/a")
        continue
    w = words(r)
    if name == "version()":
        print("  ", name, dec_str(r))
    elif len(w) == 1:
        print("  ", name, u(w[0]), "| as addr", addr(w[0]))
    else:
        print("  ", name, [u(x) for x in w])

print("\n-- V2/Solidly-style pairs")
for p in ["0x340bDfC78724B3C4E28385462D9A36d469ad047B", "0xF8365695ccC4FCa53241d7d42BbDc3b2e7d43AE4", "0xd8B24e241b47b40dD38496317288A5dc9e5118bF", "0x711d26AA3ff64dd9Dc5FA22B7c64C26c1b28f8f2", "0xa168f1CB4503f55953Bfc320542F6845B099F7BE", "0xB27B6441158B55526659bB1E2cf6731DeD79Bd1E", "0xcF04937f60B15fD388323EBecf7343BD53b83F23"]:
    try:
        t0 = addr(words(call(p, sel("token0()")))[0])
        t1 = addr(words(call(p, sel("token1()")))[0])
        rs = words(call(p, sel("getReserves()")))
        d0, d1 = decof(t0), decof(t1)
        st = trycall(p, sel("stable()"))
        fac = trycall(p, sel("factory()"))
        print(p, symof(t0), "/", symof(t1), "| reserves", u(rs[0]) / 10**d0, u(rs[1]) / 10**d1, "| lastTs", u(rs[2]), "| stable()", (u(words(st)[0]) if st and st != "0x" else "n/a"), "| factory", addr(words(fac)[0]) if fac and fac != "0x" else "n/a")
    except Exception as e:
        print(p, "ERR", str(e)[:120])

print("\n-- archive probe at team block")
try:
    s0 = words(call("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC", sel("slot0()"), hex(30646775)))
    print("archive OK: sqrtP", u(s0[0]), "tick", sgn(s0[1]))
except Exception as e:
    print("archive ERR", str(e)[:200])
try:
    s0 = words(call("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC", sel("slot0()"), hex(head - 1300000)))
    print("archive(-1.3M blocks) OK: sqrtP", u(s0[0]), "tick", sgn(s0[1]))
except Exception as e:
    print("archive(-1.3M) ERR", str(e)[:200])

print("\n-- unknown contracts (Blockscout)")
for a in ["0x112745933CAa2E340d3691ad9A4EEaA365CAB790", "0x51b6eD01F7fFF85652bfACb00A87D8A37d37b413", "0xa5ef140471486a25a71cd75AE38A26e945D2E3c4", "0x1985914e3c753DDf55E3BeBB012B571599A5566d", "0xc5a076cad94176c2996B32d8466Be1cE757FAa27"]:
    d = bs_get(f"/addresses/{a}")
    if d:
        print(a, "| name", d.get("name"), "| verified", d.get("is_verified"), "| creator", d.get("creator_address_hash"), "| impl", [(i.get("name"), i.get("address") or i.get("address_hash")) for i in (d.get("implementations") or [])], "| tags", d.get("public_tags"), d.get("metadata"))
print("\n-- activity counters")
for nm, a in [("HSKSwap V3 WHSK/USDT", "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"), ("DODO DLP", "0xc070B6a1386b0f13Caf24168539C2566Bda11E47"), ("Woof pair", "0x340bDfC78724B3C4E28385462D9A36d469ad047B"), ("HyperIndex pair", "0xF8365695ccC4FCa53241d7d42BbDc3b2e7d43AE4")]:
    c = bs_get(f"/addresses/{a}/counters")
    print(nm, c)
