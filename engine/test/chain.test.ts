import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ASSETS, ORACLE_FEEDS, POOLS, QUOTER_V2 } from "../src/config.ts";
import type { Asset, OracleFeed } from "../src/config.ts";
import {
  SELECTORS, decodeAddress, decodeInt, decodeWords, encodeAddress, encodeInt, encodeUint,
} from "../src/chain/abi.ts";
import { oracleAgeSeconds, readOracles } from "../src/chain/oracles.ts";
import { readPools, readQuotes, sellAmountAtMid } from "../src/chain/pools.ts";
import type { QuoteRequest } from "../src/chain/pools.ts";
import { RpcClient, RpcError, ethCall } from "../src/chain/rpc.ts";
import type { BlockTag, RpcCall, RpcTransport } from "../src/chain/rpc.ts";

interface ExpectedQuote {
  amountInRaw: string;
  amountOutRaw: string;
  effectivePrice: number;
}

interface ExpectedPool {
  priceUsdtPerAsset: number;
  sqrtPriceX96: string;
  tick: number;
  liquidity: string;
  quoteBuy100Usdt: ExpectedQuote;
  quoteSellApprox100Usdt: ExpectedQuote;
}

interface ExpectedOracle {
  answer: number;
  decimals: number;
  updatedAt: number;
  ageSecondsAtBlock: number;
}

const fixture = JSON.parse(readFileSync(new URL("fixtures/chain_block_30646775.json", import.meta.url), "utf8")) as {
  blockNumber: number;
  blockTimestamp: number;
  selectors: Record<string, string>;
  calls: { to: string; data: string; block: BlockTag; result: string }[];
  expected: Record<Asset, ExpectedPool> & Record<OracleFeed, ExpectedOracle>;
};
const blockTag = `0x${fixture.blockNumber.toString(16)}` as const;
const key = (to: string, data: string, block: string) => `${to.toLowerCase()} ${data} ${block}`;
const recordedCalls = new Map(fixture.calls.map(({ to, data, block, result }) => [key(to, data, block), result]));

type FakeRequest = RpcCall & { id: number };
type FakeEthCall = Extract<FakeRequest, { method: "eth_call" }>;

function ok({ id }: FakeRequest, result: string) {
  return { jsonrpc: "2.0", id, result };
}

function failed({ id }: FakeRequest, message: string) {
  return { jsonrpc: "2.0", id, error: { code: -32000, message } };
}

function fixtureRpc(replace?: (call: FakeEthCall) => string | undefined) {
  const seen: FakeEthCall[] = [];
  let readBlock = false;
  const transport: RpcTransport = async (_url, init) => {
    const request = JSON.parse(String(init.body)) as FakeRequest | FakeRequest[];
    function respond(call: FakeRequest) {
      if (call.method === "eth_blockNumber") {
        readBlock = true;
        return ok(call, blockTag);
      }
      assert.equal(readBlock, true, "eth_blockNumber must precede eth_call");
      seen.push(call);
      const [{ to, data }, block] = call.params;
      assert.equal(block, blockTag);
      const result = replace?.(call) ?? recordedCalls.get(key(to, data, block));
      return result ? ok(call, result) : failed(call, "fixture has no exact calldata match");
    }
    return Response.json(Array.isArray(request) ? request.map(respond).reverse() : respond(request));
  };
  return { rpc: new RpcClient({ transport, retries: 0 }), seen };
}

function assertPrice(actual: number | null, expected: number) {
  assert.notEqual(actual, null);
  assert.ok(Math.abs(actual! / expected - 1) < 1e-9, `${actual} differs from ${expected}`);
}

test("ABI selectors and two's-complement words match the fixture and sign extension", () => {
  assert.deepEqual(Object.values(SELECTORS), Object.values(fixture.selectors));
  assert.equal(decodeAddress(BigInt(`0x${encodeAddress(QUOTER_V2)}`)), QUOTER_V2.toLowerCase());
  const [negative] = decodeWords(`0x${encodeInt(-301772n, 24)}`, 1);
  assert.equal(decodeInt(negative, 24), -301772n);
  assert.throws(() => encodeInt(8_388_608n, 24), RangeError);
  assert.throws(() => encodeUint(-1n), RangeError);
  assert.throws(() => decodeWords("0x01", 1), TypeError);
});

test("pinned pool states and captured QuoterV2 calldata replay exact recorded quotes", async () => {
  const { rpc } = fixtureRpc();
  const block = await rpc.getBlockNumber();
  assert.equal(block, blockTag);
  const pools = await readPools(rpc, block);
  for (const pool of pools) {
    const expected = fixture.expected[pool.asset];
    assertPrice(pool.poolMid, expected.priceUsdtPerAsset);
    assert.equal(pool.sqrtPriceX96, BigInt(expected.sqrtPriceX96));
    assert.equal(pool.tick, BigInt(expected.tick));
    assert.equal(pool.liquidity, BigInt(expected.liquidity));
    assert.equal(pool.quotes[0].sizeUsdt, 100);
    assert.equal(pool.quotes[0].buy?.amountOutRaw, BigInt(expected.quoteBuy100Usdt.amountOutRaw));
  }

  // Replay recorded raw sells directly because the earlier fixture writer sized them using a floating price.
  const cases = ASSETS.flatMap((asset) => {
    const expected = fixture.expected[asset];
    const quoteCase = (side: QuoteRequest["side"], quote: ExpectedQuote) => ({
      request: { asset, side, amountInRaw: BigInt(quote.amountInRaw) }, quote,
    });
    return [quoteCase("buy", expected.quoteBuy100Usdt), quoteCase("sell", expected.quoteSellApprox100Usdt)];
  });
  const quotes = await readQuotes(rpc, block, cases.map(({ request }) => request));
  for (const [index, expected] of cases.entries()) {
    const { quote, error } = quotes[index];
    assert.equal(error, null);
    assert.ok(quote);
    assert.equal(quote.amountInRaw, BigInt(expected.quote.amountInRaw));
    assert.equal(quote.amountOutRaw, BigInt(expected.quote.amountOutRaw));
    assertPrice(quote.effectivePrice, expected.quote.effectivePrice);
  }
});

test("automatic sell sizes floor the exact on-chain fraction and support a 500 USDT tier", async () => {
  const fakeQuote = `0x${encodeUint(1n)}${encodeUint(1n)}${encodeUint(0n)}${encodeUint(1n)}`;
  const { rpc, seen } = fixtureRpc(({ params: [{ to, data }] }) =>
    to.toLowerCase() === QUOTER_V2.toLowerCase() && data.startsWith(SELECTORS.quoteExactInputSingle)
      ? fakeQuote
      : undefined);
  const pools = await readPools(rpc, await rpc.getBlockNumber(), [100, 500]);
  assert.equal(seen.filter(({ params: [{ to }] }) => to.toLowerCase() === QUOTER_V2.toLowerCase()).length, 12);
  for (const pool of pools) {
    assert.deepEqual(pool.errors, []);
    assert.deepEqual(pool.quotes.map(({ sizeUsdt }) => sizeUsdt), [100, 500]);
    const sqrtPrice = BigInt(fixture.expected[pool.asset].sqrtPriceX96);
    for (const { sizeUsdt, buy, sell } of pool.quotes) {
      const notional = BigInt(sizeUsdt) * 1_000_000n;
      assert.equal(buy?.amountInRaw, notional);
      const exactSell = sellAmountAtMid(notional, sqrtPrice);
      assert.equal(sell?.amountInRaw, exactSell);
      assert.ok(exactSell * sqrtPrice ** 2n <= (notional << 192n));
      assert.ok((exactSell + 1n) * sqrtPrice ** 2n > (notional << 192n));
    }
  }
});

test("pool, quote and oracle errors stay isolated", async () => {
  const { rpc } = fixtureRpc(({ params: [{ to, data }] }) => {
    if (to === POOLS.WETH.address && data === SELECTORS.slot0) return "0x";
    if (to === ORACLE_FEEDS["ETH/USD"] && data === SELECTORS.decimals) return "0x";
    return undefined;
  });
  const block = await rpc.getBlockNumber();
  const [pools, feeds] = await Promise.all([
    readPools(rpc, block),
    readOracles(rpc, block, BigInt(fixture.blockTimestamp)),
  ]);
  const weth = pools.find(({ asset }) => asset === "WETH")!;
  assert.equal(weth.poolMid, null);
  assert.ok(weth.liquidity);
  assert.ok(weth.quotes[0].buy);
  assert.equal(weth.quotes[0].sell, null);
  assert.match(weth.errors[0], /^slot0:/);
  const whsk = pools.find(({ asset }) => asset === "WHSK")!;
  assert.ok(whsk.poolMid);
  assert.match(whsk.errors[0], /^sell 100 USDT: RPC -32000:/);
  const wbtc = pools.find(({ asset }) => asset === "WBTC")!;
  assert.deepEqual(wbtc.errors, []);
  assert.ok(wbtc.quotes[0].sell);
  assert.equal(feeds["ETH/USD"].sample, null);
  assert.match(feeds["ETH/USD"].error ?? "", /ABI words/);
  assert.ok(feeds["BTC/USD"].sample);
});

test("pinned APRO feed answers, precisions, timestamps and ages match the fixture", async () => {
  const { rpc } = fixtureRpc();
  const block = await rpc.getBlockNumber();
  const feeds = await readOracles(rpc, block, BigInt(fixture.blockTimestamp));
  for (const feed of Object.keys(ORACLE_FEEDS) as OracleFeed[]) {
    const expected = fixture.expected[feed];
    const { sample, error } = feeds[feed];
    assert.equal(error, null);
    assert.ok(sample);
    assertPrice(sample.answer, expected.answer);
    assert.equal(sample.decimals, BigInt(expected.decimals));
    assert.equal(sample.updatedAt, BigInt(expected.updatedAt));
    assert.equal(sample.ageSeconds, BigInt(expected.ageSecondsAtBlock));
    assert.equal(sample.block, blockTag);
  }
  assert.equal(oracleAgeSeconds(100n, 99n), 0n);
});

test("RPC partitions at 40 and matches reversed responses by id", async () => {
  const batchSizes: number[] = [];
  const transport: RpcTransport = async (_url, init) => {
    const requests = JSON.parse(String(init.body)) as FakeEthCall[];
    batchSizes.push(requests.length);
    return Response.json(requests.map((request) => ok(request, request.params[0].data)).reverse());
  };
  const rpc = new RpcClient({ transport });
  const calls = Array.from({ length: 83 }, (_, index) =>
    ethCall(POOLS.WETH.address, `0x${index.toString(16).padStart(8, "0")}`, blockTag));
  const results = await rpc.batch(calls);
  assert.deepEqual(batchSizes, [40, 40, 3]);
  assert.deepEqual(results.map((result) => result.ok ? result.result : null), calls.map((call) =>
    call.method === "eth_call" ? call.params[0].data : null));
});

test("RPC retries only transient per-item failures in a successful batch", async () => {
  const seen: number[][] = [];
  const transport: RpcTransport = async (_url, init) => {
    const requests = JSON.parse(String(init.body)) as FakeEthCall[];
    seen.push(requests.map(({ id }) => id));
    return Response.json(requests.map((request) => {
      if (seen.length === 1 && request.id === 2) {
        return { jsonrpc: "2.0", id: request.id, error: { code: -32005, message: "rate limited" } };
      }
      if (request.id === 3) return failed(request, "call reverted");
      return ok(request, request.params[0].data);
    }).reverse());
  };
  const rpc = new RpcClient({ transport, retries: 1, retryBaseMs: 1 });
  const calls = ["0x00000001", "0x00000002", "0x00000003"].map((data) => ethCall(POOLS.WETH.address, data, blockTag));
  const results = await rpc.batch(calls);
  assert.deepEqual(seen, [[1, 2, 3], [2]]);
  assert.deepEqual(results.slice(0, 2), [{ ok: true, result: "0x00000001" }, { ok: true, result: "0x00000002" }]);
  const last = results[2];
  assert.equal(last.ok, false);
  assert.equal(last.error.code, -32000);
});

test("RPC uses typed errors, retries transient HTTP failures and rejects other methods locally", async () => {
  let requests = 0;
  const transport: RpcTransport = async (_url, init) => {
    const payload = JSON.parse(String(init.body)) as FakeRequest;
    if (++requests === 1) return new Response(null, { status: 503 });
    return Response.json(ok(payload, blockTag));
  };
  const rpc = new RpcClient({ transport, retries: 1, retryBaseMs: 1 });
  assert.equal(await rpc.getBlockNumber(), blockTag);
  assert.equal(requests, 2);
  await assert.rejects(rpc.call({ method: "eth_getBalance" } as unknown as RpcCall), {
    name: "RpcError", kind: "protocol",
  });
  assert.equal(requests, 2);

  const invalid = new RpcClient({ transport: async () => new Response("not JSON") });
  await assert.rejects(invalid.getBlockNumber(), { name: "RpcError", kind: "protocol" });
  const refused = new RpcClient({ transport: async () => new Response(null, { status: 403 }) });
  await assert.rejects(refused.getBlockNumber(), (error: unknown) =>
    error instanceof RpcError && error.kind === "http" && error.code === 403);
  const blocked = new RpcClient({
    retries: 0,
    transport: async () => { throw new TypeError("fetch failed", { cause: { code: "EACCES" } }); },
  });
  await assert.rejects(blocked.getBlockNumber(), { kind: "transport", message: "RPC transport failed: fetch failed (EACCES)" });
});

test("RPC cancellation interrupts retry backoff", async () => {
  const abort = new AbortController();
  let requests = 0;
  const rpc = new RpcClient({
    retries: 3,
    retryBaseMs: 1000,
    transport: async () => {
      requests++;
      setTimeout(() => abort.abort(), 10);
      return new Response(null, { status: 503 });
    },
  });
  await assert.rejects(rpc.getBlockNumber(abort.signal), { name: "RpcError", kind: "aborted" });
  assert.equal(requests, 1);
});

test("RPC deadlines reach the transport and normalize timeout errors", async () => {
  const rpc = new RpcClient({
    timeoutMs: 5,
    retries: 0,
    transport: async (_url, { signal }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response()), 500);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason);
      }, { once: true });
    }),
  });
  await assert.rejects(rpc.getBlockNumber(), { name: "RpcError", kind: "timeout" });
});
