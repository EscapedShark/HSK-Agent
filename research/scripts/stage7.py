import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *
V3 = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"
DODO = "0xc070B6a1386b0f13Caf24168539C2566Bda11E47"
DEAD = "0x000000000000000000000000000000000000dEaD"
Q96 = 2**96
for blk in (30643432, 30643687, 30643689):
    B = hex(blk)
    s0 = words(call(V3, sel("slot0()"), B)); L = u(words(call(V3, sel("liquidity()"), B))[0]); sq = u(s0[0]) / Q96
    mid = u(words(call(DODO, sel("getMidPrice()"), B))[0]) / 1e6
    pv = sq * sq * 1e12
    print(f"block {blk}: HSKSwap {pv:.6f} DODO {mid:.6f} gap {100 * (mid / pv - 1):+.3f}%")
    for s in (0.5, 1.0, 2.0, 2.34, 3.0, 5.0, 10.0):
        raw = s * 1e6
        y = raw * 0.997; sq2 = sq + y / L; w = L * (1 / sq - 1 / sq2)
        r = words(call(DODO, sel("querySellBase(address,uint256)") + enc_addr(DEAD) + enc_uint(int(w)), B))
        out = u(r[0])
        print(f"    in {s:>5} USDT -> out {out / 1e6:.6f} | gross {out / 1e6 - s:+.6f} | net of ~$0.0122 gas {out / 1e6 - s - 0.0122:+.6f}")
