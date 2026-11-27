import assert from "node:assert/strict";
import { test } from "node:test";
import { SMART_ORDER_DEFAULTS, STOP_ORDER_DEFAULTS } from "../../src/orders/config.ts";
import { buildExecutionReport } from "../../src/orders/report.ts";
import type { ReportInput } from "../../src/orders/report.ts";
import type { Fill, SmartOrder, StopOrder } from "../../src/orders/types.ts";

const HOUR_MS = 3_600_000;
const USDT = 1_000_000n;
const BTC = 100_000_000n;
const buyOrder: SmartOrder = {
  ...SMART_ORDER_DEFAULTS,
  id: "test-report-buy", kind: "smart", asset: "WBTC", side: "buy", amountInRaw: 100n * USDT,
  createdAtMs: 0, deadlineMs: 4 * HOUR_MS, status: "active", filledInRaw: 0n, filledOutRaw: 0n, fills: [],
};

function assertNear(actual: number | null, expected: number) {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} differs from ${expected}`);
}

function fill(order: SmartOrder, timestampMs: number, amountInRaw: bigint, amountOutRaw: bigint, effectivePrice: number): Fill {
  return { orderId: order.id, timestampMs, amountInRaw, amountOutRaw, effectivePrice, refPriceAtDecision: 100, edgeBps: 0 };
}

test("buy report compares aggregate partial fills on a unit-price basis to all four benchmarks", () => {
  const report = buildExecutionReport({
    order: buyOrder,
    fills: [fill(buyOrder, HOUR_MS, 40n * USDT, BTC / 2n, 80), fill(buyOrder, 3 * HOUR_MS, 20n * USDT, BTC / 5n, 100)],
    arrivalReference: 90,
    immediateQuote: { amountInRaw: 100n * USDT, amountOutRaw: BTC },
    referenceSeries: [
      { timestampMs: 3 * HOUR_MS, refMid: 130 },
      { timestampMs: HOUR_MS, refMid: 110 },
      { timestampMs: 0, refMid: 100 },
      { timestampMs: 4 * HOUR_MS, refMid: 1_000 },
    ],
    hourlyEqualClips: { amountInRaw: 100n * USDT, amountOutRaw: 5n * BTC / 4n },
  });

  assert.equal(report.fillCount, 2);
  assert.equal(report.filledInRaw, 60n * USDT);
  assert.equal(report.filledOutRaw, 7n * BTC / 10n);
  assert.equal(report.filledFraction, 0.6);
  assertNear(report.effectivePrice, 600 / 7);
  assert.deepEqual(report.benchmarkPrices, {
    immediate: 100, arrivalReference: 90, timeWeightedReference: 112.5, hourlyEqualClips: 80,
  });
  assertNear(report.savingsBps.immediate, 10_000 / 6);
  assertNear(report.savingsBps.arrivalReference, 500);
  assertNear(report.savingsBps.timeWeightedReference, 3_125);
  assertNear(report.savingsBps.hourlyEqualClips, -10_000 / 15);
  assert.equal(report.referenceSampleCount, 3);
  assert.equal(report.referenceCoveredMs, 4 * HOUR_MS);
  assert.equal(report.summary, "Executed 60.0% of the requested input across 2 fills. The average execution price was 1666.67 basis points better than the immediate quote.");
});

test("sell report weights prices by asset input and signs all benchmarks correctly", () => {
  const order: SmartOrder = { ...buyOrder, id: "test-report-sell", side: "sell", amountInRaw: BTC };
  const report = buildExecutionReport({
    order,
    fills: [fill(order, HOUR_MS, 2n * BTC / 5n, 40n * USDT, 100), fill(order, 2 * HOUR_MS, BTC / 5n, 25n * USDT, 125)],
    arrivalReference: 110,
    immediateQuote: { amountInRaw: BTC, amountOutRaw: 100n * USDT },
    referenceSeries: [{ timestampMs: 2 * HOUR_MS, refMid: 115 }],
    hourlyEqualClips: { amountInRaw: BTC, amountOutRaw: 105n * USDT },
  });

  assertNear(report.effectivePrice, 325 / 3);
  assertNear(report.savingsBps.immediate, 10_000 / 12);
  assertNear(report.savingsBps.arrivalReference, -10_000 / 66);
  assertNear(report.savingsBps.timeWeightedReference, -10_000 / 27);
  assertNear(report.savingsBps.hourlyEqualClips, 20_000 / 63);
  assert.equal(report.referenceCoveredMs, 4 * HOUR_MS);
  assert.equal(report.referenceSampleCount, 2);
});

test("TWAP respects the triggered stop window, missing intervals and an end override", () => {
  const order: StopOrder = {
    ...STOP_ORDER_DEFAULTS,
    id: "test-report-stop", kind: "stop", asset: "WBTC", side: "sell", amountInRaw: BTC,
    createdAtMs: 0, triggeredAtMs: HOUR_MS, triggerRefPrice: 100,
    status: "active", filledInRaw: 0n, filledOutRaw: 0n, fills: [],
  };
  const minuteMs = 60_000;
  const input: ReportInput = {
    order,
    fills: [],
    arrivalReference: 130,
    immediateQuote: null,
    referenceSeries: [
      { timestampMs: HOUR_MS - minuteMs, refMid: 90 },
      { timestampMs: HOUR_MS + 5 * minuteMs, refMid: null },
      { timestampMs: HOUR_MS + 10 * minuteMs, refMid: 100 },
    ],
    hourlyEqualClips: null,
  };
  const report = buildExecutionReport(input);
  assert.equal(report.benchmarkPrices.timeWeightedReference, 95);
  assert.equal(report.referenceSampleCount, 2);
  assert.equal(report.referenceCoveredMs, 10 * minuteMs);
  assert.equal(report.referenceWindowMs, 15 * minuteMs);
  assert.equal(report.effectivePrice, null);
  assert.deepEqual(report.savingsBps, {
    immediate: null, arrivalReference: null, timeWeightedReference: null, hourlyEqualClips: null,
  });
  assert.equal(report.summary, "No fills were recorded for this order. Savings require an execution price.");

  const early = buildExecutionReport({ ...input, windowEndMs: HOUR_MS + 7 * minuteMs });
  assert.equal(early.benchmarkPrices.timeWeightedReference, 90);
  assert.equal(early.referenceCoveredMs, 5 * minuteMs);
  assert.equal(early.referenceWindowMs, 7 * minuteMs);
});
