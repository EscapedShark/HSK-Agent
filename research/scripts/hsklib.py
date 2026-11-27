import json, urllib.request, urllib.error, time

RPC = "https://mainnet.hsk.xyz"
BS = "https://hsk.blockscout.com/api/v2"
UA = {"Content-Type": "application/json", "Accept": "application/json", "User-Agent": "pool-explorer/1.0"}


def keccak256(data: bytes) -> bytes:
    RC = [0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
          0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
          0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
          0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
          0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
          0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008]
    ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]]
    M = (1 << 64) - 1
    rate = 136
    p = bytearray(data)
    p.append(0x01)
    while len(p) % rate != 0:
        p.append(0)
    p[-1] |= 0x80
    A = [[0] * 5 for _ in range(5)]
    for off in range(0, len(p), rate):
        block = p[off:off + rate]
        for i in range(rate // 8):
            x, y = i % 5, i // 5
            A[x][y] ^= int.from_bytes(block[8 * i:8 * i + 8], "little")
        for rnd in range(24):
            C = [A[x][0] ^ A[x][1] ^ A[x][2] ^ A[x][3] ^ A[x][4] for x in range(5)]
            D = [C[(x - 1) % 5] ^ (((C[(x + 1) % 5] << 1) | (C[(x + 1) % 5] >> 63)) & M) for x in range(5)]
            for x in range(5):
                for y in range(5):
                    A[x][y] ^= D[x]
            B = [[0] * 5 for _ in range(5)]
            for x in range(5):
                for y in range(5):
                    r = ROT[x][y]
                    v = A[x][y]
                    B[y][(2 * x + 3 * y) % 5] = (((v << r) | (v >> (64 - r))) & M) if r else v
            for x in range(5):
                for y in range(5):
                    A[x][y] = B[x][y] ^ ((~B[(x + 1) % 5][y]) & M & B[(x + 2) % 5][y])
            A[0][0] ^= RC[rnd]
    out = b""
    for y in range(5):
        for x in range(5):
            out += A[x][y].to_bytes(8, "little")
    return out[:32]


def sel(sig):
    return "0x" + keccak256(sig.encode()).hex()[:8]


def _post(payload, tries=5, timeout=60):
    body = json.dumps(payload).encode()
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(RPC, data=body, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode())
        except Exception as e:
            last = e
            time.sleep(1.5 * (i + 1))
    raise RuntimeError(f"rpc failed: {last}")


def rpc(method, params):
    r = _post({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    if "error" in r:
        raise RuntimeError(str(r["error"])[:300])
    return r["result"]


def batch(calls):
    payload = [{"jsonrpc": "2.0", "id": i, "method": m, "params": p} for i, (m, p) in enumerate(calls)]
    r = _post(payload)
    if isinstance(r, dict):
        raise RuntimeError("batch not supported: " + str(r)[:200])
    out = [None] * len(calls)
    for item in r:
        i = item["id"]
        out[i] = item.get("result") if "error" not in item else RuntimeError(str(item["error"])[:160])
    return out


def call(to, data, block="latest"):
    return rpc("eth_call", [{"to": to, "data": data}, block])


def trycall(to, data, block="latest"):
    try:
        return call(to, data, block)
    except Exception:
        return None


def words(hexstr):
    h = hexstr[2:] if hexstr.startswith("0x") else hexstr
    return [h[i:i + 64] for i in range(0, len(h), 64)]


def u(word):
    return int(word, 16)


def sgn(word):
    v = int(word, 16)
    return v - (1 << 256) if v >> 255 else v


def addr(word):
    return "0x" + word[-40:]


def enc_addr(a):
    return a.lower().replace("0x", "").rjust(64, "0")


def enc_uint(v):
    return hex(int(v))[2:].rjust(64, "0")


def dec_str(hexstr):
    try:
        w = words(hexstr)
        if len(w) == 1:
            return bytes.fromhex(w[0]).rstrip(bytes(1)).decode(errors="replace")
        ln = u(w[1])
        raw = bytes.fromhex("".join(w[2:]))[:ln]
        return raw.decode(errors="replace")
    except Exception:
        return None


def bs_get(path, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(BS + path, headers={"Accept": "application/json", "User-Agent": "pool-explorer/1.0"})
            with urllib.request.urlopen(req, timeout=40) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            if e.code in (400, 404, 422):
                return None
            time.sleep(3)
        except Exception:
            time.sleep(3)
    return None
