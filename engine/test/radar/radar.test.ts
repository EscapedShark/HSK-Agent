import assert from "node:assert/strict";
import { test } from "node:test";
import { POOLS } from "../../src/config.ts";
import { createRadar } from "../../src/radar/index.ts";
import type { RadarOptions, RadarScan } from "../../src/radar/index.ts";
import { parseLogsResponse, decodePoolCreated } from "../../src/radar/pools.ts";
import { VENUES } from "../../src/radar/venues.ts";
import { fixture, fixtureBlock, fixtureFetch, fixtureRpc, recordedLogsBody } from "./fixture.ts";

const DODO = VENUES.find(({ id }) => id === "dodo")!.address.toLowerCase();
const fast = { minIntervalMs: 0, retries: 0 };

function radarWith(overrides: Partial<RadarOptions> & Pick<RadarOptions, "rpc" | "fetch">) {
  return createRadar({ now: () => fixture.capturedAtMs, getPrices: () => fixture.prices, blockscout: fast, ...overrides });
}

const routeName = (scan: RadarScan, index: number) => {
  const best = scan.crossDex!.sizes[index].best!;
  return `${best.buyVenue}>${best.sellVenue}`;
};

test("a full scan of the recorded mainnet block reports venues, routes and the pool directory", async () => {
  const { rpc, seen } = fixtureRpc();
  const { fetch, paths } = fixtureFetch();
  const scan = await radarWith({ rpc, fetch }).scan();
  assert.deepEqual(scan.errors, []);
  assert.equal(scan.updatedAtMs, fixture.capturedAtMs);
  assert.equal(scan.block, fixtureBlock);
  assert.deepEqual(scan.prices, fixture.prices);
  assert.equal(seen.posts, 3, "eth_blockNumber, the venue batch and the exact-leg batch");
  assert.equal(paths.length, 19, "one getLogs page and 18 token-balances reads");

  const cross = scan.crossDex!;
  assert.equal(cross.block, fixtureBlock);
  assert.deepEqual(cross.venues.map(({ id, verified }) => `${id}:${verified}`), ["hskswap:true", "dodo:true", "woof:true", "hyperindex:true"]);
  assert.deepEqual(cross.sizes.map(({ sizeUsdt }) => sizeUsdt), [20, 50, 100]);
  assert.deepEqual([0, 1, 2].map((index) => routeName(scan, index)), ["dodo>hskswap", "dodo>hskswap", "dodo>hskswap"]);
  assert.deepEqual(cross.sizes.map(({ best }) => best!.netUsdt.toFixed(6)), ["-1.577285", "-8.625108", "-29.263085"]);
  assert.equal(cross.anyProfitable, false);
  assert.equal(cross.executableByNunchi, false);
  assert.ok(Math.abs(cross.gas.gasUsdt - 0.012) < 1e-12);
  assert.ok(cross.venues.every(({ vsReferenceBps }) => vsReferenceBps !== null));

  assert.equal(scan.poolCount, 18);
  assert.equal(scan.pools.length, 18);
  assert.deepEqual(scan.pools.slice(0, 3).map(({ address }) => address),
    [POOLS.WHSK.address, POOLS.WBTC.address, POOLS.WETH.address].map((address) => address.toLowerCase()));
  assert.ok(scan.pools.slice(0, 3).every(({ isMainPool, unpricedTokens }) => isMainPool && unpricedTokens.length === 0));
  const mainBalances = fixture.blockscout.find(({ path }) => path.includes(POOLS.WHSK.address.toLowerCase()))!.body as
    { token: { address_hash: string }; value: string }[];
  const raw = (token: string) => BigInt(mainBalances.find(({ token: entry }) => entry.address_hash.toLowerCase() === token.toLowerCase())!.value);
  const expectedDepth = Number(raw(POOLS.WHSK.token0.address)) / 1e18 * fixture.prices.WHSK + Number(raw("0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029")) / 1e6;
  assert.ok(Math.abs(scan.pools[0].depthUsd! / expectedDepth - 1) < 1e-12);
  assert.ok(scan.pools.every((pool, index) => index === 0 || (scan.pools[index - 1].depthUsd ?? -1) >= (pool.depthUsd ?? -1)));
  assert.deepEqual(scan.newPools, []);
  assert.deepEqual(JSON.parse(JSON.stringify(scan)), scan, "the scan is plain JSON");
});

test("pools created in the last 24 hours are listed as new", async () => {
  const latest = parseLogsResponse(recordedLogsBody()).map((log) => decodePoolCreated(log))
    .sort((a, b) => b.createdBlock - a.createdBlock)[0];
  const { rpc } = fixtureRpc();
  const { fetch } = fixtureFetch();
  const scan = await radarWith({ rpc, fetch, now: () => latest.createdAtMs! + 2 * 3_600_000 }).scan();
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(scan.newPools.map(({ address }) => address), [latest.address]);
  assert.equal(scan.newPools[0].isNew, true);
  assert.equal(scan.newPools[0].ageHours, 2);
  assert.equal(scan.pools.filter(({ isNew }) => isNew).length, 1);
});

test("an unreachable RPC drops only the cross-venue section", async () => {
  const { rpc } = fixtureRpc({ failTransport: true });
  const { fetch, paths } = fixtureFetch({
    override: (path) => path.includes("action=getLogs") ? Response.json(recordedLogsBody()) : undefined,
  });
  const scan = await radarWith({ rpc, fetch }).scan();
  assert.equal(scan.block, null);
  assert.equal(scan.crossDex, null);
  assert.equal(scan.errors.length, 1);
  assert.equal(scan.errors[0].source, "rpc");
  assert.match(scan.errors[0].message, /^eth_blockNumber: RPC transport failed: fetch failed; cross-venue quotes skipped$/);
  assert.match(paths[0], /toBlock=latest$/);
  assert.equal(scan.poolCount, 18);
  assert.equal(scan.pools[0].address, POOLS.WHSK.address.toLowerCase());
});

test("an unreachable Blockscout drops only the pool directory", async () => {
  const { rpc } = fixtureRpc();
  const fetch: typeof globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  const scan = await radarWith({ rpc, fetch }).scan();
  assert.deepEqual(scan.errors, [{
    source: "blockscout:logs",
    message: `request failed for /api?module=logs&action=getLogs&address=0x972ca9d1662f5e029cd18327d29026532e84c742&topic0=` +
      `0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118&fromBlock=0&toBlock=${fixtureBlock}: fetch failed`,
  }]);
  assert.equal(scan.poolCount, 0);
  assert.deepEqual(scan.pools, []);
  assert.deepEqual(scan.newPools, []);
  assert.equal(scan.crossDex?.sizes.length, 3);
  assert.equal(routeName(scan, 0), "dodo>hskswap");
});

test("a failing price source is reported and the scan falls back to on-chain prices", async () => {
  const { rpc } = fixtureRpc();
  const { fetch } = fixtureFetch();
  const scan = await radarWith({ rpc, fetch, getPrices: () => Promise.reject(new Error("feeds down")) }).scan();
  assert.deepEqual(scan.errors[0], { source: "prices", message: "feeds down" });
  assert.deepEqual(scan.prices, { WHSK: null, WETH: null, WBTC: null });
  const cross = scan.crossDex!;
  assert.equal(cross.sizingSource, "hskswap-mid");
  assert.equal(cross.referencePrice, null);
  assert.ok(cross.venues.every(({ vsReferenceBps }) => vsReferenceBps === null));
  // Reference-sized sells moved off the recorded amounts; the exact round-trip legs did not.
  const venueErrors = scan.errors.filter(({ source }) => source.startsWith("venue:"));
  assert.equal(venueErrors.length, 9);
  assert.ok(venueErrors.every(({ message }) => /^sell (20|50|100) USDT: RPC -32000: fixture has no exact calldata match$/.test(message)));
  assert.ok(cross.sizes.every(({ routes }) => routes.length === 12 && routes.every(({ exact }) => exact)));
  assert.equal(scan.errors.filter(({ source }) => source === "crossdex").length, 0);
  const main = scan.pools.find(({ address }) => address === POOLS.WHSK.address.toLowerCase())!;
  assert.equal(main.token0.priceUsd, cross.mainPoolMid, "WHSK is valued at the HSKSwap mid");
  const weth = scan.pools.find(({ address }) => address === POOLS.WETH.address.toLowerCase())!;
  assert.deepEqual(weth.unpricedTokens.map(({ symbol }) => symbol), ["WETH"]);

  const partial = await radarWith({ rpc, fetch, getPrices: () => ({ WHSK: -1, WETH: Number.NaN }) }).scan();
  assert.deepEqual(partial.errors[0], {
    source: "prices",
    message: "no valid price for WHSK, WETH, WBTC; WHSK sells are sized at the HSKSwap mid, which also values WHSK in pools, " +
      "and the exchange deviation is omitted; WETH and WBTC in pools count as 0",
  });
  const noBtc = await radarWith({ rpc, fetch, getPrices: () => ({ WHSK: 0.08, WETH: 1740 }) }).scan();
  assert.deepEqual(noBtc.errors[0], { source: "prices", message: "no valid price for WBTC; WBTC in pools count as 0" });
});

test("a venue that reverts everything is reported and excluded from routes", async () => {
  const { rpc } = fixtureRpc({ override: (to) => to === DODO ? { error: "execution reverted" } : undefined });
  const { fetch } = fixtureFetch();
  const scan = await radarWith({ rpc, fetch }).scan();
  assert.deepEqual(scan.errors, [{ source: "venue:dodo", message: "base/quote tokens: RPC 3: execution reverted" }]);
  const cross = scan.crossDex!;
  assert.equal(cross.venues.find(({ id }) => id === "dodo")!.verified, false);
  for (const size of cross.sizes) {
    assert.equal(size.routes.length, 6);
    assert.ok(size.routes.every(({ buyVenue, sellVenue, exact }) => buyVenue !== "dodo" && sellVenue !== "dodo" && exact));
  }
  assert.equal(scan.poolCount, 18);
});

test("concurrent scans share the scan in flight, and invalid settings fail at creation", async () => {
  const { rpc, seen } = fixtureRpc();
  // The second scan asks for the log tail below the cursor, which was not recorded; serve the same logs.
  const { fetch, paths } = fixtureFetch({
    override: (path) => path.includes("action=getLogs") ? Response.json(recordedLogsBody()) : undefined,
  });
  const radar = radarWith({ rpc, fetch });
  const [first, second] = [radar.scan(), radar.scan()];
  assert.equal(first, second);
  await first;
  assert.equal(seen.posts, 3);
  assert.equal(paths.length, 19);
  const again = await radar.scan();
  assert.equal(seen.posts, 6, "a later scan reads the chain again");
  assert.equal(paths.length, 20, "and only the log tail from Blockscout, reusing fresh balances");
  assert.deepEqual(again.errors, []);

  assert.throws(() => radarWith({ rpc, fetch, sizesUsdt: [0] }), RangeError);
  assert.throws(() => radarWith({ rpc, fetch, sizesUsdt: [] }), RangeError);
  assert.throws(() => radarWith({ rpc, fetch, gasPriceGwei: -1 }), RangeError);
  assert.throws(() => radarWith({ rpc, fetch, topPools: -1 }), RangeError);
});
