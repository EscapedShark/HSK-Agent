import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NOT_EXECUTABLE_REASON, deviationBps, evaluateCrossDex, gasCost, legKey, legRequests, venueDeviations,
} from "../../src/radar/crossdex.ts";
import { VENUES, readSellLegs, readVenueQuotes, toRaw } from "../../src/radar/venues.ts";
import type { SellLegQuote, SwapQuote, VenueId, VenueReading, VenueSnapshot } from "../../src/radar/venues.ts";
import { fixture, fixtureRpc } from "./fixture.ts";

const usdt = (value: number) => toRaw(value, 6);
const whsk = (value: number) => toRaw(value, 18);

function swap(side: "buy" | "sell", amountInRaw: bigint, amountOutRaw: bigint): SwapQuote {
  const [inDecimals, outDecimals] = side === "buy" ? [6, 18] : [18, 6];
  const amountIn = Number(amountInRaw) / 10 ** inDecimals;
  const amountOut = Number(amountOutRaw) / 10 ** outDecimals;
  return {
    amountInRaw: amountInRaw.toString(),
    amountOutRaw: amountOutRaw.toString(),
    amountIn,
    amountOut,
    price: side === "buy" ? amountIn / amountOut : amountOut / amountIn,
  };
}

interface VenueSpec {
  id: VenueId;
  mid: number;
  /** Per size: [WHSK bought for the size, USDT received for the reference-sized sell]. */
  quotes: ([number, number] | null)[];
  verified?: boolean;
}

function snapshotOf(specs: VenueSpec[], sizesUsdt: number[], referencePrice: number | null = 0.08): VenueSnapshot {
  const sizingPrice = referencePrice ?? 0.08;
  const venues = specs.map(({ id, mid, quotes, verified = true }): VenueReading => {
    const config = VENUES.find((venue) => venue.id === id)!;
    return {
      ...config,
      verified,
      mid,
      reserves: null,
      depthUsd: null,
      errors: [],
      quotes: sizesUsdt.map((sizeUsdt, index) => {
        const entry = quotes[index];
        const sellIn = toRaw(sizeUsdt / sizingPrice, 18);
        return {
          sizeUsdt,
          buy: entry ? swap("buy", usdt(sizeUsdt), whsk(entry[0])) : null,
          sell: entry ? swap("sell", sellIn, usdt(entry[1])) : null,
          buyError: entry ? null : "reverted",
          sellError: entry ? null : "reverted",
        };
      }),
    };
  });
  return { block: 1, referencePrice, sizingPrice, sizingSource: referencePrice === null ? "hskswap-mid" : "reference", sizesUsdt, venues };
}

function legs(entries: [VenueId, number, number | null][]): SellLegQuote[] {
  return entries.map(([venue, whskIn, usdtOut]) => ({
    venue,
    whskInRaw: whsk(whskIn).toString(),
    usdtOutRaw: usdtOut === null ? null : usdt(usdtOut).toString(),
    error: usdtOut === null ? "execution reverted" : null,
  }));
}

const close = (actual: number, expected: number, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

const threeVenues = () => snapshotOf([
  { id: "hskswap", mid: 0.08, quotes: [[124.6, 9.97]] },
  { id: "dodo", mid: 0.079, quotes: [[126, 9.8]] },
  { id: "woof", mid: 0.081, quotes: [[122, 10.05]] },
], [10]);

test("gas cost is 2 swaps x gas units x gas price x HSK price", () => {
  const gas = gasCost({ hskPriceUsdt: 0.08 });
  assert.equal(gas.swaps, 2);
  assert.equal(gas.gasUnitsPerSwap, 150_000);
  assert.equal(gas.gasPriceGwei, 500);
  close(gas.gasHsk, 0.15);
  close(gas.gasUsdt, 0.012);
  const custom = gasCost({ hskPriceUsdt: 0.1, gasPriceGwei: 1000, gasUnitsPerSwap: 200_000 });
  close(custom.gasHsk, 0.4);
  close(custom.gasUsdt, 0.04);
  close(gasCost({ hskPriceUsdt: 0.08, swaps: 1 }).gasUsdt, 0.006);
  assert.equal(gasCost({ hskPriceUsdt: 0.08, gasPriceGwei: 0 }).gasUsdt, 0);
  assert.throws(() => gasCost({ hskPriceUsdt: 0 }), RangeError);
  assert.throws(() => gasCost({ hskPriceUsdt: 0.08, gasPriceGwei: -1 }), RangeError);
  assert.throws(() => gasCost({ hskPriceUsdt: 0.08, gasUnitsPerSwap: Number.NaN }), RangeError);
});

test("the best route buys on the cheap venue and sells exactly that WHSK on the rich one", () => {
  const snapshot = threeVenues();
  const report = evaluateCrossDex(snapshot, {
    hskPriceUsdt: 0.08,
    legs: legs([
      ["woof", 126, 10.1], ["hskswap", 126, 10.03],
      ["dodo", 124.6, 9.8], ["woof", 124.6, 9.99],
      ["hskswap", 122, 9.7], ["dodo", 122, 9.6],
    ]),
  });
  const [size] = report.sizes;
  assert.equal(size.routes.length, 6);
  assert.ok(size.routes.every(({ exact }) => exact));
  assert.ok(size.routes.every((route, index) => index === 0 || size.routes[index - 1].netUsdt >= route.netUsdt));
  const best = size.best!;
  assert.equal(best.buyVenue, "dodo");
  assert.equal(best.sellVenue, "woof");
  assert.equal(best.whskBoughtRaw, whsk(126).toString());
  assert.equal(best.usdtOutRaw, "10100000");
  close(best.grossUsdt, 0.1);
  close(best.grossBps, 100);
  close(best.gasUsdt, 0.012);
  close(best.netUsdt, 0.088);
  close(best.netBps, 88);
  assert.equal(size.profitable, true);
  assert.equal(report.anyProfitable, true);
  assert.equal(report.best, best);
  assert.deepEqual(size.errors, []);
  assert.deepEqual(report.errors, []);
  assert.equal(report.executableByNunchi, false);
  assert.equal(report.executableReason, NOT_EXECUTABLE_REASON);
  assert.match(report.executableReason, /whitelisted HSKSwap V3 pools/);
});

test("no profitable route: a gross gain below gas still reports the least-bad route", () => {
  const report = evaluateCrossDex(threeVenues(), {
    hskPriceUsdt: 0.08,
    legs: legs([
      ["woof", 126, 10.005], ["hskswap", 126, 9.99],
      ["dodo", 124.6, 9.8], ["woof", 124.6, 9.95],
      ["hskswap", 122, 9.7], ["dodo", 122, 9.6],
    ]),
  });
  const [size] = report.sizes;
  assert.equal(size.best?.buyVenue, "dodo");
  assert.equal(size.best?.sellVenue, "woof");
  close(size.best!.grossUsdt, 0.005);
  close(size.best!.netUsdt, -0.007);
  assert.ok(size.best!.netBps < 0);
  assert.equal(size.profitable, false);
  assert.equal(report.anyProfitable, false);
});

test("missing exact legs fall back to scaled reference sells and are flagged", () => {
  const snapshot = threeVenues();
  const report = evaluateCrossDex(snapshot, { hskPriceUsdt: 0.08, legs: legs([["woof", 126, null]]) });
  const route = report.sizes[0].routes.find(({ buyVenue, sellVenue }) => buyVenue === "dodo" && sellVenue === "woof")!;
  assert.equal(route.exact, false);
  // Woof's reference sell was 125 WHSK -> 10.05 USDT; 126 WHSK scales to 10.1304 USDT.
  assert.equal(route.usdtOutRaw, (usdt(10.05) * whsk(126) / whsk(125)).toString());
  assert.match(report.errors[0], /^exact sell of 126\.0000 WHSK on woof: execution reverted$/);
  assert.ok(report.sizes[0].routes.every(({ exact }) => !exact));
});

test("unverified venues and failed buys drop out of the route search", () => {
  const snapshot = snapshotOf([
    { id: "hskswap", mid: 0.08, quotes: [[124.6, 9.97], null] },
    { id: "dodo", mid: 0.079, quotes: [[126, 9.8], [630, 48]], verified: false },
    { id: "woof", mid: 0.081, quotes: [[122, 10.05], [600, 49]] },
  ], [10, 50]);
  const requests = legRequests(snapshot);
  assert.deepEqual(requests.map(({ venue, whskInRaw }) => legKey(venue, whskInRaw)).sort(), [
    legKey("hskswap", whsk(122).toString()),
    legKey("hskswap", whsk(600).toString()),
    legKey("woof", whsk(124.6).toString()),
  ].sort());
  const report = evaluateCrossDex(snapshot, { hskPriceUsdt: 0.08 });
  assert.deepEqual(report.sizes[0].routes.map(({ buyVenue, sellVenue }) => `${buyVenue}>${sellVenue}`).sort(), ["hskswap>woof", "woof>hskswap"]);
  assert.deepEqual(report.sizes[1].routes.map(({ buyVenue, sellVenue }) => `${buyVenue}>${sellVenue}`), []);
  assert.equal(report.sizes[1].best, null);
  assert.equal(report.sizes[1].profitable, false);
  assert.deepEqual(report.sizes[1].errors, ["woof → hskswap at 50 USDT: reverted"]);
});

test("venue mids are compared with the HSKSwap main pool and the exchange reference", () => {
  const venues = venueDeviations(snapshotOf([
    { id: "hskswap", mid: 0.08, quotes: [] },
    { id: "dodo", mid: 0.0792, quotes: [] },
    { id: "woof", mid: 0.0812, quotes: [] },
  ], [10], 0.0805));
  assert.deepEqual(venues.map(({ id }) => id), ["hskswap", "dodo", "woof"]);
  close(venues[0].vsMainPoolBps!, 0);
  close(venues[1].vsMainPoolBps!, -100);
  close(venues[2].vsMainPoolBps!, 150);
  close(venues[0].vsReferenceBps!, (0.08 / 0.0805 - 1) * 10_000);
  const noReference = venueDeviations(snapshotOf([{ id: "hskswap", mid: 0.08, quotes: [] }, { id: "woof", mid: 0.0812, quotes: [] }], [10], null));
  assert.equal(noReference[1].vsReferenceBps, null);
  close(noReference[1].vsMainPoolBps!, 150);
  assert.equal(deviationBps(null, 1), null);
  assert.equal(deviationBps(1, 0), null);
});

test("the recorded mainnet scan has no profitable round trip at 20, 50 and 100 USDT", async () => {
  const { rpc } = fixtureRpc();
  const snapshot = await readVenueQuotes(rpc, { referencePrice: fixture.prices.WHSK });
  const requests = legRequests(snapshot);
  assert.equal(requests.length, 36);
  const exact = await readSellLegs(rpc, snapshot, requests);
  assert.ok(exact.every(({ error }) => error === null));
  const report = evaluateCrossDex(snapshot, { legs: exact, hskPriceUsdt: fixture.prices.WHSK });
  close(report.gas.gasUsdt, 0.012);
  assert.equal(report.anyProfitable, false);
  assert.deepEqual(report.errors, []);
  for (const size of report.sizes) {
    assert.equal(size.routes.length, 12);
    assert.ok(size.routes.every(({ exact: isExact }) => isExact));
    assert.equal(size.profitable, false);
    assert.equal(`${size.best?.buyVenue}>${size.best?.sellVenue}`, "dodo>hskswap");
  }
  assert.deepEqual(report.sizes.map(({ best }) => best!.netUsdt.toFixed(6)), ["-1.577285", "-8.625108", "-29.263085"]);
  assert.equal(report.best, report.sizes[0].best);
  assert.equal(report.venues[0].vsMainPoolBps, 0);
  assert.ok(report.venues.every(({ vsReferenceBps }) => vsReferenceBps !== null));
});
