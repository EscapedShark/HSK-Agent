import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keccak256, toBytes, toEventSelector } from "viem";
import { encodeAddress, encodeInt, encodeUint } from "../../src/chain/abi.ts";
import { POOLS } from "../../src/config.ts";
import {
  BlockscoutError, HSKSWAP_V3_FACTORY, NEW_POOL_WINDOW_MS, POOL_CREATED_TOPIC0, createBlockscoutClient,
  createPoolDirectory, decodePoolCreated, parseLogsResponse, rankPools,
} from "../../src/radar/pools.ts";
import type { DirectoryState, EtherscanLog, PoolRecord } from "../../src/radar/pools.ts";
import { recordedLogsBody } from "./fixture.ts";

const WHSK = "0xb210d2120d57b758ee163cffb43e73728c471cf1";
const USDT = "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029";
const WETH = "0xefd4bc9afd210517803f293ababd701caeecdfd0";
const LOOKALIKE_USDT = "0x1234567890abcdef1234567890abcdef12345678";
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 27, 6, 0, 0);

const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const topicAddress = (value: string) => `0x${encodeAddress(value)}`;

function poolLog(options: {
  pool: string; token0: string; token1: string; block: number; timestampMs?: number; fee?: number; tickSpacing?: number; logIndex?: number;
}): EtherscanLog {
  const { pool, token0, token1, block, timestampMs = NOW - 100 * HOUR, fee = 3000, tickSpacing = 60, logIndex = 0 } = options;
  return {
    address: HSKSWAP_V3_FACTORY,
    topics: [POOL_CREATED_TOPIC0, topicAddress(token0), topicAddress(token1), `0x${encodeUint(BigInt(fee))}`],
    data: `0x${encodeInt(BigInt(tickSpacing))}${encodeAddress(pool)}`,
    blockNumber: `0x${block.toString(16)}`,
    timeStamp: `0x${Math.floor(timestampMs / 1000).toString(16)}`,
    transactionHash: `0x${pool.slice(2).padStart(64, "0")}`,
    logIndex: `0x${logIndex.toString(16)}`,
  };
}

type Answer = { status?: number; body: unknown; headers?: Record<string, string> } | undefined;

function routerFetch(route: (url: URL) => Answer) {
  const paths: string[] = [];
  const fake: typeof fetch = async (input) => {
    const url = new URL(String(input));
    paths.push(url.pathname + url.search);
    const answer = route(url);
    if (!answer) return Response.json({ message: "Not found" }, { status: 404 });
    return Response.json(answer.body, { status: answer.status ?? 200, headers: answer.headers });
  };
  return { fetch: fake, paths };
}

const logsAnswer = (logs: EtherscanLog[]): Answer => logs.length === 0
  ? { body: { status: "0", message: "No records found", result: [] } }
  : { body: { status: "1", message: "OK", result: logs } };

const balancesAnswer = (entries: [string, string, number, string][]): Answer => ({
  body: entries.map(([token, symbol, decimals, value]) => ({
    token: { address_hash: token, symbol, name: symbol, decimals: String(decimals), type: "ERC-20" },
    value,
  })),
});

const isLogs = (url: URL) => url.pathname === "/api" && url.searchParams.get("action") === "getLogs";
const range = (url: URL) => `${url.searchParams.get("fromBlock")}-${url.searchParams.get("toBlock")}`;

test("PoolCreated topic0 is keccak256 of the event signature", () => {
  const signature = "PoolCreated(address,address,uint24,int24,address)";
  assert.equal(POOL_CREATED_TOPIC0, toEventSelector(signature));
  assert.equal(POOL_CREATED_TOPIC0, keccak256(toBytes(signature)));
});

test("recorded PoolCreated logs decode to the factory's pools", () => {
  const logs = parseLogsResponse(recordedLogsBody());
  assert.equal(logs.length, 18);
  const pools = logs.map((log) => decodePoolCreated(log));
  assert.deepEqual(pools[0], {
    address: "0x265aae477d9906f637b871986e5e8f05d3514800",
    token0: "0xcf9bec9f2769ecc09107c58fa5eb0199d989a606",
    token1: "0xe4577dcf1c44f04cf489aa995e01e988f461cc4a",
    fee: 500,
    tickSpacing: 10,
    createdBlock: 17_406_597,
    createdAtMs: 0x69733e89 * 1000,
    txHash: "0x86ae1b5c6ed78697ae8667e2c7d5d0af84f80e9fe9c4c5fd80afc26951dec1bf",
    logIndex: 2,
  });
  for (const main of Object.values(POOLS)) {
    const pool = pools.find(({ address: poolAddress }) => poolAddress === main.address.toLowerCase());
    assert.ok(pool, main.address);
    assert.equal(pool.token0, main.token0.address.toLowerCase());
    assert.equal(pool.token1, USDT);
    assert.equal(pool.fee, 3000);
    assert.equal(pool.tickSpacing, 60);
  }
  const fees = new Set(pools.map(({ fee }) => fee));
  assert.deepEqual([...fees].sort((a, b) => a - b), [500, 3000, 10_000]);
  assert.equal(new Set(pools.map(({ address: poolAddress }) => poolAddress)).size, 18);

  const negative = poolLog({ pool: address(1), token0: WHSK, token1: USDT, block: 5, tickSpacing: -60 });
  assert.equal(decodePoolCreated(negative).tickSpacing, -60);
  assert.throws(() => decodePoolCreated({ ...negative, address: address(9) }), /not from factory/);
  assert.throws(() => decodePoolCreated({ ...negative, topics: [`0x${"11".repeat(32)}`, ...negative.topics.slice(1)] }), /not PoolCreated/);
  assert.throws(() => decodePoolCreated({ ...negative, data: "0x" }), TypeError);
  assert.deepEqual(parseLogsResponse({ status: "0", message: "No records found", result: [] }), []);
  assert.throws(() => parseLogsResponse({ status: "0", message: "NOTOK", result: "Error! Invalid address format" }),
    (error: unknown) => error instanceof BlockscoutError && /NOTOK: Error! Invalid address format/.test(error.message));
});

function record(pool: string, token0: string, token1: string, createdAtMs: number | null, createdBlock: number, fee = 3000): PoolRecord {
  return { address: pool, token0, token1, fee, tickSpacing: 60, createdBlock, createdAtMs, txHash: `0x${"ab".repeat(32)}`, logIndex: 0 };
}

test("pools rank by USD depth; unknown and unpriced tokens count 0 but are listed; isNew covers 24 h", () => {
  const main = POOLS.WHSK.address.toLowerCase();
  const state: DirectoryState = {
    factory: HSKSWAP_V3_FACTORY,
    lastBlock: 1000,
    pools: [
      record(main, WHSK, USDT, NOW - 30 * 24 * HOUR, 10),
      record(address(2), WETH, USDT, NOW - 10 * 24 * HOUR, 20, 500),
      record(address(3), WHSK, LOOKALIKE_USDT, NOW - HOUR, 30, 10_000),
      record(address(4), WHSK, USDT, null, 40, 100),
      record(address(5), WETH, USDT, NOW - NEW_POOL_WINDOW_MS, 50),
      record(address(6), WETH, USDT, NOW - NEW_POOL_WINDOW_MS + 1, 60),
    ],
    tokens: { [LOOKALIKE_USDT]: { address: LOOKALIKE_USDT, symbol: "USDT", name: "Tether USD", decimals: 6 } },
    balances: {
      [main]: { fetchedAtMs: NOW, token0Raw: (1000n * 10n ** 18n).toString(), token1Raw: "80000000" },
      [address(2)]: { fetchedAtMs: NOW, token0Raw: (10n ** 18n).toString(), token1Raw: "1700000000" },
      [address(3)]: { fetchedAtMs: NOW, token0Raw: (10n * 10n ** 18n).toString(), token1Raw: "1000000000000" },
      [address(5)]: { fetchedAtMs: NOW, token0Raw: "0", token1Raw: "1000000" },
      [address(6)]: { fetchedAtMs: NOW, token0Raw: "0", token1Raw: "2000000" },
    },
  };
  const ranked = rankPools(state, { WHSK: 0.08, WETH: 1740 }, { nowMs: NOW });
  assert.deepEqual(ranked.map(({ address: pool }) => pool), [address(2), main, address(6), address(5), address(3), address(4)]);
  const [weth, whsk, newest, boundary, lookalike, unread] = ranked;
  assert.equal(weth.depthUsd, 1740 + 1700);
  assert.equal(weth.label, "WETH/USDT 0.05%");
  assert.equal(whsk.depthUsd, 1000 * 0.08 + 80);
  assert.equal(whsk.isMainPool, true);
  assert.equal(whsk.isNew, false);
  assert.equal(whsk.token0.balance, 1000);
  assert.equal(lookalike.label, "WHSK/USDT(0x1234) 1%");
  assert.equal(lookalike.token1.known, false);
  assert.equal(lookalike.token1.balance, 1_000_000);
  assert.equal(lookalike.depthUsd, 10 * 0.08);
  assert.deepEqual(lookalike.unpricedTokens, [{ address: LOOKALIKE_USDT, symbol: "USDT" }]);
  assert.equal(lookalike.isNew, true);
  assert.equal(lookalike.ageHours, 1);
  assert.equal(newest.isNew, true);
  assert.equal(boundary.isNew, false, "exactly 24 h old is no longer new");
  assert.equal(unread.depthUsd, null);
  assert.equal(unread.isNew, false);
  assert.equal(unread.ageHours, null);
  assert.deepEqual(unread.unpricedTokens.map(({ address: token }) => token), [WHSK, USDT]);

  const noWethPrice = rankPools(state, { WHSK: 0.08, WETH: null }, { nowMs: NOW });
  const wethPool = noWethPrice.find(({ address: pool }) => pool === address(2))!;
  assert.equal(wethPool.depthUsd, 1700);
  assert.deepEqual(wethPool.unpricedTokens, [{ address: WETH, symbol: "WETH" }]);
  assert.equal(noWethPrice[0].address, address(2));
  assert.doesNotThrow(() => JSON.stringify(ranked));
});

test("incremental scans resume from the JSON cache with an overlap and reuse fresh balances", async () => {
  const directory = mkdtempSync(join(tmpdir(), "radar-pools-"));
  const cachePath = join(directory, "nested", "pools.json");
  try {
    const unknown = address(0xbeef);
    const logs = [
      poolLog({ pool: address(0x10), token0: WHSK, token1: USDT, block: 10 }),
      poolLog({ pool: address(0x11), token0: unknown, token1: USDT, block: 90, logIndex: 3 }),
      poolLog({ pool: address(0x12), token0: WHSK, token1: WETH, block: 150, timestampMs: NOW - HOUR }),
    ];
    const tokenRequests: string[] = [];
    const { fetch, paths } = routerFetch((url) => {
      if (isLogs(url)) {
        const from = Number(url.searchParams.get("fromBlock"));
        const to = Number(url.searchParams.get("toBlock"));
        return logsAnswer(logs.filter(({ blockNumber }) => Number(blockNumber) >= from && Number(blockNumber) <= to));
      }
      if (url.pathname === `/api/v2/addresses/${address(0x10)}/token-balances`) return balancesAnswer([[WHSK, "WHSK", 18, "5000000000000000000000"], [USDT, "USDT", 6, "400000000"]]);
      if (url.pathname === `/api/v2/addresses/${address(0x11)}/token-balances`) return balancesAnswer([[USDT, "USDT", 6, "1000000"]]);
      if (url.pathname === `/api/v2/addresses/${address(0x12)}/token-balances`) return balancesAnswer([[WHSK, "WHSK", 18, "1000000000000000000"]]);
      if (url.pathname === `/api/v2/tokens/${unknown}`) {
        tokenRequests.push(unknown);
        return { body: { address_hash: unknown, symbol: "BEEF", name: "Beef", decimals: "9", type: "ERC-20" } };
      }
      return undefined;
    });
    let now = NOW;
    const options = { fetch, now: () => now, cachePath, overlapBlocks: 20, blockscout: { minIntervalMs: 0, retries: 0 } };

    const first = await createPoolDirectory(options).refresh({ toBlock: 100 });
    assert.deepEqual(first.errors, []);
    assert.equal(first.state.lastBlock, 100);
    assert.deepEqual(first.state.pools.map(({ address: pool }) => pool), [address(0x10), address(0x11)]);
    assert.deepEqual(first.state.tokens[unknown], { address: unknown, symbol: "BEEF", name: "Beef", decimals: 9 });
    assert.equal(first.state.balances[address(0x11)].token0Raw, "0", "a token missing from token-balances holds 0");
    assert.deepEqual(paths.map((path) => new URL(path, "https://x").pathname), [
      "/api", `/api/v2/addresses/${address(0x10)}/token-balances`, `/api/v2/addresses/${address(0x11)}/token-balances`,
      `/api/v2/tokens/${unknown}`,
    ]);
    assert.equal(first.requests, 4);
    const cached = JSON.parse(readFileSync(cachePath, "utf8"));
    assert.equal(cached.version, 1);
    assert.equal(cached.lastBlock, 100);

    // A new process: the cache supplies pools, tokens and balances; only the overlap and new blocks are read.
    paths.length = 0;
    now = NOW + 60_000;
    const resumed = createPoolDirectory(options);
    const second = await resumed.refresh({ toBlock: 200 });
    assert.deepEqual(second.errors, []);
    assert.deepEqual(paths, [
      `/api?module=logs&action=getLogs&address=${HSKSWAP_V3_FACTORY}&topic0=${POOL_CREATED_TOPIC0}&fromBlock=81&toBlock=200`,
      `/api/v2/addresses/${address(0x12)}/token-balances`,
    ]);
    assert.equal(second.state.pools.length, 3);
    assert.equal(second.state.lastBlock, 200);
    assert.equal(tokenRequests.length, 1, "token metadata comes from the cache");

    // Balances older than five minutes are refreshed; an empty log range is fine.
    paths.length = 0;
    now = NOW + 10 * 60_000;
    const third = await resumed.refresh({ toBlock: 210 });
    assert.deepEqual(third.errors, []);
    assert.deepEqual(paths.map((path) => isLogs(new URL(path, "https://x")) ? range(new URL(path, "https://x")) : path), [
      "181-210",
      `/api/v2/addresses/${address(0x10)}/token-balances`,
      `/api/v2/addresses/${address(0x11)}/token-balances`,
      `/api/v2/addresses/${address(0x12)}/token-balances`,
    ]);
    assert.equal(third.state.lastBlock, 210);
    const ranked = rankPools(third.state, { WHSK: 0.08, WETH: 1740 }, { nowMs: now });
    assert.deepEqual(ranked.map(({ label }) => label), ["WHSK/USDT 0.3%", "BEEF(0x0000)/USDT 0.3%", "WHSK/WETH 0.3%"]);
    assert.equal(ranked[0].depthUsd, 5000 * 0.08 + 400);
    assert.deepEqual(ranked.filter(({ isNew }) => isNew).map(({ address: pool }) => pool), [address(0x12)]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("full getLogs pages continue from their last block without duplicates", async () => {
  const firstPage = Array.from({ length: 1000 }, (_, index) =>
    poolLog({ pool: address(0x1000 + index), token0: WHSK, token1: USDT, block: 1 + Math.floor(index / 2), logIndex: index % 2 }));
  const secondPage = [
    ...firstPage.slice(998),
    ...[600, 700, 800].map((block, index) => poolLog({ pool: address(0x9000 + index), token0: WHSK, token1: USDT, block })),
  ];
  const ranges: string[] = [];
  const { fetch } = routerFetch((url) => {
    if (!isLogs(url)) return undefined;
    ranges.push(range(url));
    return logsAnswer(url.searchParams.get("fromBlock") === "0" ? firstPage : secondPage);
  });
  const directory = createPoolDirectory({
    fetch, now: () => NOW, maxBalanceFetches: 0, maxTokenFetches: 0, blockscout: { minIntervalMs: 0, retries: 0 },
  });
  const refreshed = await directory.refresh({ toBlock: 5000 });
  assert.deepEqual(ranges, ["0-5000", "500-5000"]);
  assert.deepEqual(refreshed.errors, []);
  assert.equal(refreshed.state.pools.length, 1003);
  assert.equal(refreshed.state.lastBlock, 5000);

  // 1000 logs in one block cannot be paged by block number: blocks before it are complete, it is not.
  const crowded = Array.from({ length: 1000 }, (_, index) =>
    poolLog({ pool: address(0x5000 + index), token0: WHSK, token1: USDT, block: 7, logIndex: index }));
  const crowdedRanges: string[] = [];
  const stuck = createPoolDirectory({
    fetch: routerFetch((url) => {
      if (!isLogs(url)) return undefined;
      crowdedRanges.push(range(url));
      return logsAnswer(crowded);
    }).fetch,
    now: () => NOW, maxBalanceFetches: 0, maxTokenFetches: 0, blockscout: { minIntervalMs: 0, retries: 0 },
  });
  const partial = await stuck.refresh({ toBlock: 9000 });
  assert.deepEqual(crowdedRanges, ["0-9000", "7-9000"]);
  assert.equal(partial.state.lastBlock, 6, "the cursor stops before the unfinished block");
  assert.equal(partial.state.pools.length, 1000);
  assert.deepEqual(partial.errors, [{ source: "blockscout:logs", message: "over 1000 PoolCreated logs in block 7; cannot page further" }]);
});

test("the Blockscout client spaces requests and backs off on 429, 5xx and exhausted limits", async () => {
  let clock = 0;
  const sleeps: number[] = [];
  const queue: (() => Response)[] = [];
  let calls = 0;
  const client = createBlockscoutClient({
    fetch: async () => {
      calls++;
      return queue.shift()?.() ?? Response.json({ ok: true });
    },
    clock: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  await Promise.all([client.getJson("/a"), client.getJson("/b"), client.getJson("/c")]);
  assert.deepEqual(sleeps, [350, 350], "about three requests per second");

  sleeps.length = 0;
  clock += 1000;
  queue.push(() => Response.json({ message: "slow down" }, { status: 429, headers: { "retry-after": "2" } }));
  assert.deepEqual(await client.getJson("/d"), { ok: true });
  assert.deepEqual(sleeps, [2000]);

  sleeps.length = 0;
  clock += 1000;
  queue.push(() => Response.json({ ok: 1 }, { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1500" } }));
  await client.getJson("/e");
  await client.getJson("/f");
  assert.deepEqual(sleeps, [1500]);

  sleeps.length = 0;
  clock += 1000;
  const before = calls;
  for (let index = 0; index < 3; index++) queue.push(() => new Response("bad gateway", { status: 502 }));
  await assert.rejects(client.getJson("/g"), (error: unknown) => error instanceof BlockscoutError && error.status === 502);
  assert.equal(calls - before, 3, "one try plus two retries");
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.equal(client.requests, calls);

  queue.push(() => Response.json({ message: "missing" }, { status: 404 }));
  await assert.rejects(client.getJson("/h"), (error: unknown) => error instanceof BlockscoutError && error.status === 404);
  assert.deepEqual(await client.getJson("/i"), { ok: true }, "a failed request does not block the queue");
});

test("Blockscout and cache failures become error entries and never abort the refresh", async () => {
  const directory = mkdtempSync(join(tmpdir(), "radar-errors-"));
  try {
    const corrupt = join(directory, "corrupt.json");
    writeFileSync(corrupt, "{ not json");
    const logs = [
      poolLog({ pool: address(0x20), token0: WHSK, token1: USDT, block: 10 }),
      poolLog({ pool: address(0x21), token0: WHSK, token1: USDT, block: 11 }),
    ];
    let logsFail = false;
    const { fetch } = routerFetch((url) => {
      if (isLogs(url)) return logsFail ? { status: 503, body: { message: "unavailable" } } : logsAnswer(logs);
      if (url.pathname.includes(address(0x20))) return { status: 500, body: { message: "boom" } };
      if (url.pathname.includes(address(0x21))) return balancesAnswer([[USDT, "USDT", 6, "2000000"]]);
      return undefined;
    });
    const pools = createPoolDirectory({ fetch, now: () => NOW, cachePath: corrupt, blockscout: { minIntervalMs: 0, retries: 0 } });
    const first = await pools.refresh({ toBlock: 50 });
    assert.equal(first.errors.length, 2);
    assert.equal(first.errors[0].source, "cache");
    assert.match(first.errors[0].message, /^ignored .*corrupt\.json: /);
    assert.deepEqual(first.errors[1], {
      source: "blockscout:balances",
      message: `${address(0x20)}: HTTP 500 for /api/v2/addresses/${address(0x20)}/token-balances`,
    });
    assert.equal(first.state.pools.length, 2);
    assert.equal(first.state.balances[address(0x21)].token1Raw, "2000000");
    assert.equal(JSON.parse(readFileSync(corrupt, "utf8")).lastBlock, 50, "the corrupt cache is replaced");

    logsFail = true;
    const second = await pools.refresh({ toBlock: 60 });
    assert.deepEqual(second.errors.map(({ source }) => source), ["blockscout:logs", "blockscout:balances"]);
    assert.equal(second.errors[0].message, "HTTP 503 for " +
      `/api?module=logs&action=getLogs&address=${HSKSWAP_V3_FACTORY}&topic0=${POOL_CREATED_TOPIC0}&fromBlock=0&toBlock=60`);
    assert.equal(second.state.lastBlock, 50, "a failed log scan keeps the old cursor");
    assert.equal(second.state.pools.length, 2);

    const blockedPath = join(directory, "file-not-dir");
    writeFileSync(blockedPath, "x");
    const unwritable = createPoolDirectory({
      fetch, now: () => NOW, cachePath: join(blockedPath, "pools.json"), blockscout: { minIntervalMs: 0, retries: 0 },
    });
    const third = await unwritable.refresh({ toBlock: 70 });
    assert.equal(third.errors.at(-1)?.source, "cache");
    assert.match(third.errors.at(-1)!.message, /^could not write /);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
