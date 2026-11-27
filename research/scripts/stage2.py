import sys, os, time, math
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from hsklib import *

WHSK = "0xb210d2120d57b758ee163cffb43e73728c471cf1"
USDT = "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029"
V3 = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"
DODO = "0xc070B6a1386b0f13Caf24168539C2566Bda11E47"
WOOF = "0x340bDfC78724B3C4E28385462D9A36d469ad047B"
HYP = "0xF8365695ccC4FCa53241d7d42BbDc3b2e7d43AE4"
DEAD = "0x000000000000000000000000000000000000dEaD"
Q96 = 2**96
F_V3 = 0.003


def v3_state(block):
    s0 = words(call(V3, sel("slot0()"), block))
    L = u(words(call(V3, sel("liquidity()"), block))[0])
    sq = u(s0[0]) / Q96
    return sq, L


def v3_buy_whsk(usdt_raw, sq, L):
    # token1 (USDT) in -> token0 (WHSK) out, within-range math
    y = usdt_raw * (1 - F_V3)
    sq2 = sq + y / L
    return L * (1 / sq - 1 / sq2)


def v3_sell_whsk(whsk_raw, sq, L):
    x = whsk_raw * (1 - F_V3)
    sq2 = L * sq / (L + x * sq)
    return L * (sq - sq2)


def dodo_sell_base(whsk_raw, block):
    r = call(DODO, sel("querySellBase(address,uint256)") + enc_addr(DEAD) + enc_uint(int(whsk_raw)), block)
    w = words(r)
    return u(w[0]), u(w[1])


def dodo_sell_quote(usdt_raw, block):
    r = call(DODO, sel("querySellQuote(address,uint256)") + enc_addr(DEAD) + enc_uint(int(usdt_raw)), block)
    w = words(r)
    return u(w[0]), u(w[1])


def reproduce(block, label):
    sq, L = v3_state(block)
    p_v3 = sq * sq * 1e12
    mid = u(words(call(DODO, sel("getMidPrice()"), block))[0]) / 1e6
    print(f"\n== {label} block {int(block, 16)}: HSKSwap mid {p_v3:.6f}  DODO mid {mid:.6f}  gap {100 * (mid / p_v3 - 1):+.3f}%")
    for s in (10.0, 3.0, 1.0, 0.3, 0.1):
        raw = s * 1e6
        # X: buy on HSKSwap, sell on DODO
        w = v3_buy_whsk(raw, sq, L)
        outx, mt = dodo_sell_base(w, block)
        # Y: buy on DODO, sell on HSKSwap
        w2, mt2 = dodo_sell_quote(raw, block)
        outy = v3_sell_whsk(w2, sq, L)
        print(f"   size {s:>5} USDT | HSKSwap->DODO returns {outx / 1e6:.6f} ({100 * (outx / raw - 1):+.3f}%) | DODO->HSKSwap returns {outy / 1e6:.6f} ({100 * (outy / raw - 1):+.3f}%)")
    return sq, L


head = int(rpc("eth_blockNumber", []), 16)
H = hex(head)
reproduce(hex(30646775), "TEAM")
sq, L = reproduce(H, "HEAD")

# DODO fee: compare query with frictionless constant product
st = [u(x) for x in words(call(DODO, sel("getPMMStateForCall()"), H))]
i_, K_, B_, Q_, B0_, Q0_, R_ = st
Qv = Q_ + i_ * B0_ / 1e18  # virtual quote reserve for k=1 curve
tiny = 1e15  # 0.001 WHSK
out, mt = dodo_sell_base(tiny, H)
gross = Qv * tiny / (B_ + tiny)
f_dodo = 1 - out / gross
print(f"\nDODO: B {B_ / 1e18:.4f} WHSK, Q {Q_ / 1e6:.4f} USDT (virtual {Qv / 1e6:.4f}), k={K_ / 1e18}, total fee inferred {100 * f_dodo:.4f}% (mtFee part {100 * mt / gross:.4f}%)")

# Woof fee
rs = words(call(WOOF, sel("getReserves()"), H))
w0, w1 = u(rs[0]), u(rs[1])  # WHSK, USDT
ain = 10**15
r = call(WOOF, sel("getAmountOut(uint256,address)") + enc_uint(ain) + enc_addr(WHSK), H)
o = u(words(r)[0])
gross = w1 * ain / (w0 + ain)
f_woof = 1 - o / gross
print(f"Woof: {w0 / 1e18:.4f} WHSK, {w1 / 1e6:.4f} USDT, price {w1 / 1e6 / (w0 / 1e18):.6f}, fee inferred {100 * f_woof:.4f}% (coarse: 6-dec rounding)")
ain = 10**18
r = call(WOOF, sel("getAmountOut(uint256,address)") + enc_uint(ain) + enc_addr(WHSK), H)
o = u(words(r)[0])
gross = w1 * ain / (w0 + ain)
f_woof = 1 - o / gross
print(f"Woof fee (1 WHSK probe): {100 * f_woof:.4f}%")

rs = words(call(HYP, sel("getReserves()"), H))
h0, h1 = u(rs[0]), u(rs[1])
f_hyp = 0.003

# pools as constant-product (q = USDT raw, b = WHSK raw, fee)
pools = {
    "HSKSwap": (L * sq, L / sq, F_V3),
    "DODO": (Qv, B_, f_dodo),
    "Woof": (w1, w0, f_woof),
    "HyperIndex(fee assumed 0.3%)": (h1, h0, f_hyp),
}
print("\nmid prices:", {k: round(v[0] / 1e6 / (v[1] / 1e18), 6) for k, v in pools.items()})
print("depth per side (USDT):", {k: round(v[0] / 1e6, 2) for k, v in pools.items()})

gp = int(rpc("eth_gasPrice", []), 16)
p_hsk = pools["HSKSwap"][0] / 1e6 / (pools["HSKSwap"][1] / 1e18)
for g in (250_000, 350_000, 500_000):
    print(f"gas {g}: {g * gp / 1e18:.4f} HSK = ${g * gp / 1e18 * p_hsk:.5f} (L2 execution only)")

print("\n== optimal round trips at head (buy WHSK on A, sell on B), gross of gas")
names = list(pools)
for a in names:
    for b in names:
        if a == b:
            continue
        qa, ba, fa = pools[a]
        qb, bb, fb = pools[b]
        A = qb * ba * (1 - fa) * (1 - fb)
        Bc = bb * qa
        C = (bb + (1 - fb) * ba) * (1 - fa)
        edge = A / Bc - 1
        if A <= Bc:
            print(f"   {a:>30} -> {b:<30} net edge {100 * edge:+.3f}%  no profitable size")
            continue
        s = (math.sqrt(A * Bc) - Bc) / C
        prof = (math.sqrt(A) - math.sqrt(Bc)) ** 2 / C
        print(f"   {a:>30} -> {b:<30} net edge {100 * edge:+.3f}%  optimal in {s / 1e6:.4f} USDT  gross profit {prof / 1e6:.6f} USDT")

# recent activity on the DODO pool
print("\n== recent token transfers touching the DODO pool")
known = {V3.lower(): "HSKSwapV3", DODO.lower(): "DODO", WOOF.lower(): "Woof", HYP.lower(): "HyperIndex"}
tt = bs_get(f"/addresses/{DODO}/token-transfers?type=ERC-20")
txs = []
if tt:
    for it in tt.get("items", []):
        h = it.get("transaction_hash") or it.get("tx_hash")
        if h not in txs:
            txs.append(h)
    items = tt.get("items", [])
    if items:
        print("   newest", items[0].get("timestamp"), "| oldest in page", items[-1].get("timestamp"), "| transfers in page", len(items), "| distinct txs", len(txs))
senders = {}
for h in txs[:14]:
    d = bs_get(f"/transactions/{h}")
    if not d:
        continue
    frm = (d.get("from") or {}).get("hash")
    to = (d.get("to") or {})
    fee = int((d.get("fee") or {}).get("value") or 0) / 1e18
    senders[frm] = senders.get(frm, 0) + 1
    tts = d.get("token_transfers") or []
    touched = set()
    for t in tts:
        for side in ("from", "to"):
            a = ((t.get(side) or {}).get("hash") or "").lower()
            if a in known:
                touched.add(known[a])
    print(f"   {d.get('timestamp')} blk {d.get('block_number') or d.get('block')} | from {frm[:10]} | to {to.get('hash', '')[:10]} ({to.get('name')}) | method {d.get('method')} | gas {d.get('gas_used')} | fee {fee:.5f} HSK | l1_fee {d.get('l1_fee')} | pools {sorted(touched)} | status {d.get('status')}")
print("   senders:", senders)

print("\n== recent token transfers touching the HyperIndex WHSK/USDT pair")
tt = bs_get(f"/addresses/{HYP}/token-transfers?type=ERC-20")
txs = []
if tt:
    for it in tt.get("items", []):
        h = it.get("transaction_hash") or it.get("tx_hash")
        if h not in txs:
            txs.append(h)
    items = tt.get("items", [])
    if items:
        print("   newest", items[0].get("timestamp"), "| oldest in page", items[-1].get("timestamp"), "| transfers in page", len(items), "| distinct txs", len(txs))
for h in txs[:6]:
    d = bs_get(f"/transactions/{h}")
    if not d:
        continue
    frm = (d.get("from") or {}).get("hash")
    to = (d.get("to") or {})
    fee = int((d.get("fee") or {}).get("value") or 0) / 1e18
    tts = d.get("token_transfers") or []
    touched = set()
    for t in tts:
        for side in ("from", "to"):
            a = ((t.get(side) or {}).get("hash") or "").lower()
            if a in known:
                touched.add(known[a])
    print(f"   {d.get('timestamp')} | from {frm[:10]} | to {to.get('hash', '')[:10]} ({to.get('name')}) | method {d.get('method')} | gas {d.get('gas_used')} | fee {fee:.5f} HSK | pools {sorted(touched)} | n_transfers {len(tts)}")
