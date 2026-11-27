"""Collect historical pool states (archive eth_call) for the four WHSK/USDT pools."""
import sys, os, time, csv
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *

OUT = sys.argv[1]
STEP = int(sys.argv[2])      # blocks between samples
NSAMP = int(sys.argv[3])     # number of samples
V3 = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"
DODO = "0xc070B6a1386b0f13Caf24168539C2566Bda11E47"
WOOF = "0x340bDfC78724B3C4E28385462D9A36d469ad047B"
HYP = "0xF8365695ccC4FCa53241d7d42BbDc3b2e7d43AE4"

head = int(rpc("eth_blockNumber", []), 16) - 5
blocks = [head - k * STEP for k in range(NSAMP)]
CH = 8  # samples per batch -> 40 calls (RPC rejects batches above ~50)
rows = []
t0 = time.time()
with open(OUT, "w", newline="") as f:
    w = csv.writer(f)
    w.writerow(["block", "sqrtP", "L", "dodoB", "dodoQ", "dodoB0", "woofB", "woofQ", "hypB", "hypQ"])
    for c in range(0, len(blocks), CH):
        chunk = blocks[c:c + CH]
        calls = []
        for b in chunk:
            hb = hex(b)
            calls.append(("eth_call", [{"to": V3, "data": sel("slot0()")}, hb]))
            calls.append(("eth_call", [{"to": V3, "data": sel("liquidity()")}, hb]))
            calls.append(("eth_call", [{"to": DODO, "data": sel("getPMMStateForCall()")}, hb]))
            calls.append(("eth_call", [{"to": WOOF, "data": sel("getReserves()")}, hb]))
            calls.append(("eth_call", [{"to": HYP, "data": sel("getReserves()")}, hb]))
        res = None
        for attempt in range(4):
            try:
                res = batch(calls)
                break
            except Exception as e:
                print("batch err", str(e)[:120], flush=True)
                time.sleep(3 + 3 * attempt)
        if res is None:
            continue
        for k, b in enumerate(chunk):
            r = res[5 * k:5 * k + 5]
            if any((x is None) or isinstance(x, Exception) or x == "0x" for x in r):
                continue
            try:
                s0 = words(r[0]); L = u(words(r[1])[0]); st = [u(x) for x in words(r[2])]
                wr = words(r[3]); hr = words(r[4])
                w.writerow([b, u(s0[0]), L, st[2], st[3], st[4], u(wr[0]), u(wr[1]), u(hr[0]), u(hr[1])])
            except Exception as e:
                print("decode err", b, str(e)[:80], flush=True)
        f.flush()
        if (c // CH) % 20 == 0:
            print(f"{c + len(chunk)}/{len(blocks)} samples, {time.time() - t0:.0f}s", flush=True)
print("DONE", time.time() - t0, flush=True)
