import assert from "node:assert/strict";
import { test } from "node:test";
import { poolMidPrice } from "../../src/chain/pools.ts";
import { REPLAY_LIQUIDITY } from "../../src/orders/config.ts";
import type { HistoricalSample } from "../../src/replay/data.ts";
import { GAS_USDT, TICK_SPACING, replayRestingOrders, restingFill, restingRange } from "../../src/replay/resting.ts";
import { HOUR_MS, replaySmartOrderSegments } from "../../src/replay/simulate.ts";

const START_MS = 1_800_000_000_000;
const Q96 = 2 ** 96;
const FEE = 0.003;

function wethSqrtPrice(price: number): bigint {
  return BigInt(Math.floor(Math.sqrt(price / 1e12) * Q96));
}

/** Ten-minute WETH samples from [pool, reference] pairs. */
function samples(path: readonly (readonly [number, number])[]): HistoricalSample[] {
  let previous: number | null = null;
  return path.map(([pool, refMid], index) => {
    const sqrtPriceX96 = wethSqrtPrice(pool);
    const poolMid = poolMidPrice(sqrtPriceX96, 18);
    const sample: HistoricalSample = {
      asset: "WETH", timestampMs: START_MS + index * 600_000, block: `0x${(1_000 + index).toString(16)}`,
      sqrtPriceX96, liquidity: REPLAY_LIQUIDITY.WETH, poolMid, refMid, referenceReliable: true, prevPoolMid: previous,
    };
    previous = poolMid;
    return sample;
  });
}

const priceOfTick = (tick: number) => 1.0001 ** tick * 1e12;
const ONE_WETH = 10n ** 18n;

test("a resting range is single-sided, aligned to the tick spacing and sized to the input", () => {
  const [cheap] = samples([[100, 101]]);
  const sell = restingRange("sell", cheap, ONE_WETH, 0);
  assert.ok(Number.isInteger(sell.lower / TICK_SPACING));
  assert.equal(sell.upper - sell.lower, TICK_SPACING);
  // At or above the exchange price, within one spacing of it.
  assert.ok(priceOfTick(sell.lower) >= 101 * (1 - 1e-4) && priceOfTick(sell.lower) < 101 * 1.0001 ** TICK_SPACING);
  assert.ok(Math.abs(sell.liquidity * (1 / sell.sqrtLower - 1 / sell.sqrtUpper) - 1e18) < 1e6);

  // A pool already above the target cannot hold a sell below its own price: the range sits just above the pool.
  const [rich] = samples([[100, 95]]);
  const above = restingRange("sell", rich, ONE_WETH, 0);
  assert.ok(priceOfTick(above.lower) > 100 && priceOfTick(above.lower) < 100 * 1.0001 ** TICK_SPACING);

  const buy = restingRange("buy", samples([[100, 99]])[0], 100_000_000n, 0);
  assert.ok(priceOfTick(buy.upper) <= 99 * (1 + 1e-4) && priceOfTick(buy.upper) > 99 / 1.0001 ** TICK_SPACING);
  assert.ok(Math.abs(buy.liquidity * (buy.sqrtUpper - buy.sqrtLower) - 100_000_000) < 1e-3);
  // A negative offset moves a sell down toward the pool and a buy up toward it.
  assert.ok(restingRange("sell", cheap, ONE_WETH, -100).lower < sell.lower);
  assert.ok(restingRange("buy", samples([[100, 99]])[0], 100_000_000n, -100).lower > buy.lower);
});

test("a range fills only when the pool trades through it, and earns the fee on what it absorbed", () => {
  const [below, inside, beyond] = samples([[100, 101], [101.2, 101], [103, 101]]);
  const range = restingRange("sell", below, ONE_WETH, 0);
  const depth = Number(REPLAY_LIQUIDITY.WETH);
  assert.equal(restingFill("sell", range, below, below, depth, "path"), null);

  const full = restingFill("sell", range, below, beyond, depth, "path")!;
  assert.equal(full.full, true);
  assert.ok(Math.abs(full.inRaw - 1e18) < 1e6);
  // A full traversal sells at the geometric mean of the range and adds the fee the swapper paid.
  const meanPrice = Math.sqrt(priceOfTick(range.lower) * priceOfTick(range.upper));
  assert.ok(Math.abs(full.outRaw / 1e6 - meanPrice / (1 - FEE)) < 1e-6);

  const partial = restingFill("sell", range, below, inside, depth, "path")!;
  assert.equal(partial.full, false);
  assert.ok(partial.inRaw > 0 && partial.inRaw < full.inRaw);

  // With as much liquidity in the range as the pool has, a move that would have just crossed it gets halfway.
  const start = { sqrtPriceX96: BigInt(Math.floor(range.sqrtLower * Q96)) };
  const crossed = { sqrtPriceX96: BigInt(Math.floor(range.sqrtUpper * Q96)) };
  const absorbed = restingFill("sell", range, start, crossed, range.liquidity, "volume")!;
  const halfway = range.liquidity * (range.sqrtUpper - range.sqrtLower) / 2 / (1 - FEE);
  assert.ok(Math.abs(absorbed.outRaw / halfway - 1) < 1e-6);
  assert.equal(absorbed.full, false);

  const [high, low] = samples([[100, 99], [97, 99]]);
  const bid = restingRange("buy", high, 100_000_000n, 0);
  assert.equal(restingFill("buy", bid, high, high, depth, "path"), null);
  const bought = restingFill("buy", bid, high, low, depth, "path")!;
  assert.equal(bought.full, true);
  assert.ok(Math.abs(bought.inRaw - 100_000_000) < 1e-3);
  assert.ok(bought.outRaw > 0);
});

test("without resting, the study reproduces the published smart-order replay", async () => {
  // Two days of drifting prices: the pool trails the exchange and catches up every few hours.
  const path = Array.from({ length: 300 }, (_, index): [number, number] => {
    const exchange = 100 + 3 * Math.sin(index / 20);
    return [100 + 3 * Math.sin((index - index % 18) / 20), exchange];
  });
  const segment = samples(path);
  const published = { everyMs: 4 * HOUR_MS, horizonMs: 24 * HOUR_MS, sizeUsdt: 100, targetEdgeBps: 50, worstEdgeBps: -1000,
    urgencyStartFraction: 0.75, forceCompleteAtDeadline: true };
  for (const side of ["buy", "sell"] as const) {
    const expected = await replaySmartOrderSegments("WETH", side, [segment], published);
    const study = await replayRestingOrders("WETH", side, [segment], 100, null);
    assert.equal(study.orders, expected.orderCount);
    assert.equal(study.meanEdgeBps, expected.pairedAgentMeanEdgeBps);
    assert.equal(study.immediateMeanEdgeBps, expected.pairedImmediateMeanEdgeBps);
    assert.equal(study.meanImprovementBps, expected.meanImprovementBps);
    assert.equal(study.medianImprovementBps, expected.medianImprovementBps);
    assert.equal(study.restingSharePct, null);
  }
});

test("a sell resting in the pool's path fills when the pool catches up", async () => {
  // The exchange sits at 100. The pool waits at 98, then one trade lifts it just past the resting range,
  // which is still short of the price the taker rule asks for, and it stays there.
  const policy = { offsetBps: -30, model: "path", lazySpacings: 3 } as const;
  const range = restingRange("sell", samples([[98, 100]])[0], ONE_WETH, policy.offsetBps);
  const caughtUp = priceOfTick(range.upper) * 1.0005;
  const path = Array.from({ length: 150 }, (_, index): [number, number] => [index < 12 ? 98 : caughtUp, 100]);
  const resting = await replayRestingOrders("WETH", "sell", [samples(path)], 100, policy);
  const waiting = await replayRestingOrders("WETH", "sell", [samples(path)], 100, null);
  assert.equal(resting.orders, 1);
  // The whole order sold as a maker, near the exchange price plus the fee it earned.
  assert.ok(resting.restingSharePct! > 99.9);
  assert.ok(resting.restingFillEdgeBps! > 10 && resting.restingFillEdgeBps! < 100);
  assert.equal(resting.rangesOpenedPerOrder, 1);
  // The taker rule alone waits for a better pool price and ends up selling into the pool, paying its fee.
  assert.ok(resting.meanEdgeBps! > waiting.meanEdgeBps!);
  // Against the reference it rested on, the fill earned the fee; the exchange did not move in this path.
  assert.equal(resting.restingFillEdgeWhenRestingBps, resting.restingFillEdgeBps);
  // One range opened and closed and no swap, set against the one swap an immediate order pays.
  assert.ok(Math.abs(resting.extraGasBps! - (GAS_USDT.openRange + GAS_USDT.closeRange - GAS_USDT.swap) / 100 * 10_000) < 1e-9);
  assert.ok(Math.abs(resting.improvementAfterGasBps! - (resting.meanImprovementBps! - resting.extraGasBps!)) < 1e-9);
});

test("no range opens while the taker rule is trading, and an immediate fill costs no extra gas", async () => {
  // The pool sits 2% above the exchange, so every sample is a good sale and the order goes out in clips.
  const path = Array.from({ length: 150 }, (): [number, number] => [102, 100]);
  const policy = { offsetBps: -30, model: "volume", lazySpacings: 3 } as const;
  const clips = await replayRestingOrders("WETH", "sell", [samples(path)], 300, policy);
  const taker = await replayRestingOrders("WETH", "sell", [samples(path)], 300, null);
  assert.equal(clips.rangesOpenedPerOrder, 0);
  assert.equal(clips.restingSharePct, 0);
  assert.equal(clips.meanEdgeBps, taker.meanEdgeBps);
  assert.equal(clips.improvementAfterGasBps, taker.improvementAfterGasBps);
  // A 100 USDT order fills whole at arrival: the same trade as the immediate swap it is compared with.
  const whole = await replayRestingOrders("WETH", "sell", [samples(path)], 100, null);
  assert.equal(whole.meanImprovementBps, 0);
  assert.equal(whole.extraGasBps, 0);
  assert.equal(whole.improvementAfterGasBps, 0);
});

test("data recorded without liquidity falls back to the replay's constants", async () => {
  const path = Array.from({ length: 150 }, (_, index): [number, number] => [index < 12 ? 98 : 101, 100]);
  const legacy = samples(path).map(({ liquidity: _liquidity, ...sample }) => sample);
  const policy = { offsetBps: -30, model: "volume", lazySpacings: 3 } as const;
  assert.deepEqual(await replayRestingOrders("WETH", "sell", [legacy], 100, policy),
    await replayRestingOrders("WETH", "sell", [samples(path)], 100, policy));
});

test("a range never starts on the wrong side of its limit", () => {
  // Tick -230280 is a spacing boundary near a price of 99.9. A limit half a tick above it belongs to the
  // next boundary up for a sell and to this one for a buy.
  const boundary = -230280;
  const justAbove = priceOfTick(boundary + 0.5), justBelow = priceOfTick(boundary - 0.5);
  const sellAt = (refMid: number) => restingRange("sell", samples([[90, refMid]])[0], ONE_WETH, 0);
  const buyAt = (refMid: number) => restingRange("buy", samples([[110, refMid]])[0], 100_000_000n, 0);
  assert.equal(sellAt(justAbove).lower, boundary + TICK_SPACING);
  assert.equal(sellAt(justBelow).lower, boundary);
  assert.equal(buyAt(justAbove).upper, boundary);
  assert.equal(buyAt(justBelow).upper, boundary - TICK_SPACING);
  for (const refMid of [justAbove, justBelow, 99.37, 101]) {
    assert.ok(priceOfTick(sellAt(refMid).lower) >= refMid);
    assert.ok(priceOfTick(buyAt(refMid).upper) <= refMid);
  }
});

test("a leftover swapped at the deadline starts from the price the last clip left behind", async () => {
  // The pool and the exchange stay at 100, and the reference is unusable until the deadline. The one
  // attempt there sells a 100 USDT clip of a 500 USDT order, and the remaining 400 is swapped after it.
  const path = Array.from({ length: 150 }, (): [number, number] => [100, 100]);
  const segment = samples(path).map((sample, index) => ({ ...sample, referenceReliable: index === 144 }));
  const waited = await replayRestingOrders("WETH", "sell", [segment], 500, null);
  assert.equal(waited.orders, 1);
  // Clip and leftover together are the same swap as selling it all at arrival. Only the second transaction's gas differs.
  assert.ok(Math.abs(waited.moneyAfterGasBps! + GAS_USDT.swap / 500 * 10_000) < 1e-3);
});
