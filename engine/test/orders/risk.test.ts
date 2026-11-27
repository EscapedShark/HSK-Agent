import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assessRisk, createRiskState, markToReferenceUsdt, recordPortfolioMark, recordRpcResult,
  recordSendResult, setKillSwitch,
} from "../../src/risk/index.ts";

const midnight = Date.parse("2026-11-26T00:00:00Z");
const limits = { dailyLossLimitUsdt: 10 };

test("marks exact raw balances to reference and requires a price for every held asset", () => {
  const balances = { usdtRaw: 40_000_000n, assetRaw: { WETH: 20_000_000_000_000_000n, WBTC: 0n, WHSK: 10n ** 18n } };
  assert.equal(markToReferenceUsdt(balances, { WETH: 2_000, WHSK: 0.25 }), 80.25);
  assert.equal(markToReferenceUsdt(balances, { WETH: 2_000 }), null);
  assert.throws(() => markToReferenceUsdt({ ...balances, usdtRaw: -1n }, {}), RangeError);
});

test("uses the day's first valid mark and ignores stale transitions", () => {
  const empty = createRiskState(midnight);
  assert.deepEqual(assessRisk(empty, limits), { allowed: false, reasons: ["portfolio_mark_missing"] });
  const baseline = recordPortfolioMark(empty, midnight + 1, 100);
  const atLimit = recordPortfolioMark(baseline, midnight + 2, 90);
  const belowLimit = recordPortfolioMark(atLimit, midnight + 3, 89);
  assert.deepEqual(assessRisk(atLimit, limits), { allowed: true, reasons: [] });
  assert.deepEqual(assessRisk(belowLimit, limits), { allowed: false, reasons: ["daily_loss_limit"] });
  assert.equal(recordPortfolioMark(belowLimit, midnight + 2, 110), belowLimit);

  const gap = recordPortfolioMark(belowLimit, midnight + 4, null);
  assert.equal(gap.startValueUsdt, 100);
  assert.deepEqual(assessRisk(gap, limits).reasons, ["portfolio_mark_missing"]);
  assert.deepEqual(assessRisk(recordPortfolioMark(gap, midnight + 5, 89), limits).reasons, ["daily_loss_limit"]);

  const nextDay = midnight + 86_400_000;
  const next = recordPortfolioMark(setKillSwitch(belowLimit, true), nextDay, null);
  assert.equal(next.utcDayStartMs, nextDay);
  assert.equal(next.startValueUsdt, null);
  assert.deepEqual(assessRisk(recordPortfolioMark(next, nextDay + 1, 89), limits).reasons, ["manual_kill_switch"]);
  assert.equal(baseline.currentValueUsdt, 100);
});

test("blocks on the third consecutive failure, combines reasons, and clears on success", () => {
  const initial = createRiskState(midnight, 100);
  const twoFailures = recordSendResult(recordSendResult(initial, false), false);
  assert.equal(assessRisk(twoFailures, limits).allowed, true);
  const failed = recordSendResult(twoFailures, false);
  assert.deepEqual(assessRisk(failed, limits).reasons, ["consecutive_failed_sends"]);
  const paused = setKillSwitch(failed, true);
  assert.deepEqual(assessRisk(paused, limits).reasons, ["manual_kill_switch", "consecutive_failed_sends"]);
  assert.deepEqual(assessRisk(recordSendResult(paused, true), limits).reasons, ["manual_kill_switch"]);
  assert.equal(assessRisk(setKillSwitch(recordSendResult(paused, true), false), limits).allowed, true);
});

test("daily loss equality with decimal prices does not block a trade", () => {
  const start = createRiskState(midnight, 1);
  const decimalLimit = { dailyLossLimitUsdt: 0.3 };
  assert.equal(assessRisk(recordPortfolioMark(start, midnight + 1, 0.7), decimalLimit).allowed, true);
  assert.deepEqual(
    assessRisk(recordPortfolioMark(start, midnight + 2, 0.699999), decimalLimit).reasons,
    ["daily_loss_limit"],
  );
});

test("uses a bounded rolling RPC error rate with a minimum sample count", () => {
  const start = createRiskState(midnight, 100);
  const fails = [false, false, false, false];
  const nine = [...fails, ...Array<boolean>(5).fill(true)].reduce(recordRpcResult, start);
  assert.equal(assessRisk(nine, limits).allowed, true);
  const ten = recordRpcResult(nine, true);
  assert.deepEqual(assessRisk(ten, limits).reasons, ["rpc_error_rate"]);
  assert.equal(assessRisk(ten, { ...limits, maxRpcErrorRate: 0.4 }).allowed, true);
  const recovered = Array<boolean>(20).fill(true).reduce(recordRpcResult, ten);
  assert.equal(recovered.recentRpcResults.length, 20);
  assert.equal(assessRisk(recovered, limits).allowed, true);
  assert.equal(start.recentRpcResults.length, 0);
});
