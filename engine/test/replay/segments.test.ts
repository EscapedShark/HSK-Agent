import assert from "node:assert/strict";
import { test } from "node:test";
import type { HistoricalSample } from "../../src/replay/data.ts";
import { isUsableSample, usableSegments } from "../../src/replay/segments.ts";

function sample(slot: number, poolMid = 60_000): HistoricalSample {
  return {
    asset: "WBTC", block: "0x1", timestampMs: slot * 600_000, poolMid, refMid: 90_000,
    referenceReliable: true, prevPoolMid: null, liquidity: 1_000_000_000n,
    sqrtPriceX96: BigInt(Math.floor(Math.sqrt(poolMid / 100) * 2 ** 96)),
  };
}

test("usability prices both directions at the pool mid, including base-unit rounding", () => {
  const btc = sample(0);
  assert.equal(isUsableSample(btc), true);
  assert.equal(isUsableSample({ ...btc, refMid: null }), false);
  assert.equal(isUsableSample({ ...btc, liquidity: undefined }), false);
  assert.equal(isUsableSample({ ...btc, liquidity: 0n }), false);
  assert.equal(isUsableSample(btc, { sizeUsdt: 500 }), false);
  assert.equal(isUsableSample(btc, { maxCostBps: 70.418 }), false); // Only the sell passes.
  assert.equal(isUsableSample(sample(0, 60_028), { maxCostBps: 70.418 }), false); // Only the buy passes.
});

test("consecutive runs qualify by elapsed time, including exactly seven days", () => {
  const slotsPerWeek = 7 * 24 * 6;
  const rows = Array.from({ length: 2 * slotsPerWeek + 5 }, (_, i) => sample(i));
  rows[slotsPerWeek + 1].liquidity = 0n;
  rows.at(-2)!.refMid = null;
  assert.deepEqual(usableSegments(rows), [rows.slice(0, slotsPerWeek + 1), rows.slice(slotsPerWeek + 2, -2)]);
  assert.deepEqual(usableSegments(rows.slice(0, slotsPerWeek)), []);
  assert.deepEqual(usableSegments(rows.slice(-3), { minDays: 0 }), [[rows.at(-3)!], [rows.at(-1)!]]);
});

test("an archive without recorded liquidity stays one segment even when short or missing references", () => {
  const legacy = [sample(0), sample(1)].map(row => ({ ...row, liquidity: undefined, refMid: null }));
  assert.deepEqual(usableSegments(legacy), [legacy]);
  assert.deepEqual(usableSegments([]), []);
  assert.deepEqual(usableSegments([sample(0), legacy[0], sample(2)], { minDays: 0 }), [[sample(0)], [sample(2)]]);
});

test("missing observations break usable segments at more than 1.5 sampling intervals", () => {
  const eightDays = 8 * 24 * 6;
  assert.deepEqual(usableSegments([sample(0), sample(eightDays)]), []);

  // Infer a 20-minute cadence. A 30-minute gap is allowed, a 40-minute gap splits the run.
  const rows = [0, 2, 4, 7, 11, 13].map(slot => sample(slot));
  assert.deepEqual(usableSegments(rows, { minDays: 0 }), [rows.slice(0, 4), rows.slice(4)]);
});
