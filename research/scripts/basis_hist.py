"""Sample the three main HSKSwap V3 pools' prices from archive state."""
import sys, os, time, csv
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *

OUT = sys.argv[1]; STEP = int(sys.argv[2]); NS = int(sys.argv[3])
POOLS = ["0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC", "0xb92b79ed6b370D5cFee2E14B1D0983C258304C16", "0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A"]
head = int(rpc("eth_blockNumber", []), 16) - 5
th = int(rpc("eth_getBlockByNumber", [hex(head), False])["timestamp"], 16)
old = head - STEP * (NS - 1)
to = int(rpc("eth_getBlockByNumber", [hex(old), False])["timestamp"], 16)
print("head", head, th, "| oldest", old, to, "| sec/block", (th - to) / (head - old), flush=True)
for p in POOLS:
    print("liquidity now / oldest:", p[:8], u(words(call(p, sel("liquidity()"), hex(head)))[0]), u(words(call(p, sel("liquidity()"), hex(old)))[0]), flush=True)
blocks = [head - k * STEP for k in range(NS)]
CH = 13
S0 = sel("slot0()")
t0 = time.time()
with open(OUT, "w", newline="") as f:
    w = csv.writer(f)
    w.writerow(["block", "ts", "sq_whsk", "sq_weth", "sq_wbtc"])
    for c in range(0, NS, CH):
        chunk = blocks[c:c + CH]
        calls = [("eth_call", [{"to": p, "data": S0}, hex(b)]) for b in chunk for p in POOLS]
        res = None
        for a in range(4):
            try:
                res = batch(calls)
                break
            except Exception as e:
                print("err", str(e)[:100], flush=True)
                time.sleep(3 + 3 * a)
        if res is None:
            continue
        for k, b in enumerate(chunk):
            r = res[3 * k:3 * k + 3]
            if any((x is None) or isinstance(x, Exception) or x == "0x" for x in r):
                continue
            ts = th - round((head - b) * (th - to) / (head - old))
            w.writerow([b, ts] + [u(words(x)[0]) for x in r])
        f.flush()
        if (c // CH) % 25 == 0:
            print(c + len(chunk), "/", NS, round(time.time() - t0), "s", flush=True)
print("DONE", flush=True)
