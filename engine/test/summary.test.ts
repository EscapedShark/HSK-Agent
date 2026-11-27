import assert from "node:assert/strict";
import test from "node:test";
import { parseMonitorLine, percentile, summarize } from "../src/summary.ts";
import type { SummarySample } from "../src/summary.ts";

const start = Date.parse("2026-11-26T12:00:00.000Z");

function sample(seconds: number, gapBps: number | null, fields: Partial<SummarySample> = {}): SummarySample {
  return {
    asset: "WHSK",
    timestampMs: start + seconds * 1000,
    intervalMs: 5000,
    gapBps,
    buyEdgeBps: null,
    sellEdgeBps: null,
    oracleAgeSeconds: null,
    noReference: false,
    unreliableReference: false,
    sources: [{ source: "gate", status: "ok" }],
    ...fields,
  };
}

test("percentiles interpolate across sorted sample values", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([4], 0.99), 4);
  assert.equal(percentile([0, 10, 20, 30], 0.5), 15);
  assert.equal(percentile([0, 10, 20, 30], 0.75), 22.5);
});

test("summary weights gap time and splits episodes at missing samples and long pauses", () => {
  const samples = [
    sample(45, 120, { oracleAgeSeconds: 999n }),
    sample(0, -200, { buyEdgeBps: 0, sellEdgeBps: 110, oracleAgeSeconds: 100n }),
    sample(5, 100, {
      buyEdgeBps: 50, sellEdgeBps: 0, oracleAgeSeconds: 102n,
      sources: [{ source: "gate", status: "error" }, { source: "mexc", status: "ok" }],
    }),
    sample(10, null, { noReference: true, sources: [{ source: "gate", status: "backoff" }] }),
    sample(15, -85, {
      buyEdgeBps: 101, sellEdgeBps: 50, oracleAgeSeconds: 103n, unreliableReference: true,
    }),
    sample(40, 121, { buyEdgeBps: -3, sellEdgeBps: -1, oracleAgeSeconds: 204n }),
    sample(47, 30, { buyEdgeBps: 100, sellEdgeBps: 100, oracleAgeSeconds: 900n }),
    sample(25, -20, { asset: "WETH" }),
  ];
  const { WHSK: stats, WETH, WBTC } = summarize(samples);
  assert.equal(stats.samples, 7);
  assert.equal(stats.startUtc, "2026-11-26T12:00:00.000Z");
  assert.equal(stats.endUtc, "2026-11-26T12:00:47.000Z");
  assert.equal(stats.spanSeconds, 47);
  assert.equal(stats.gap.samples, 6);
  assert.equal(stats.gap.observedSeconds, 27);
  assert.equal(stats.gap.p50, 110);
  assert.equal(stats.gap.p75, 120.75);
  assert.equal(stats.gap.p90, 160.5);
  assert.ok(Math.abs(stats.gap.p99! - 196.05) < 1e-9);
  assert.equal(stats.gap.max, 200);
  assert.deepEqual(stats.gap.shareAboveBps, { 30: 22 / 27, 60: 22 / 27, 100: 12 / 27, 150: 5 / 27, 200: 0 });
  assert.deepEqual(stats.episodes, {
    80: { count: 3, medianDurationSeconds: 7 },
    120: { count: 2, medianDurationSeconds: 5 },
  });
  assert.deepEqual(stats.buyEdge, { samples: 5, p50: 50, p90: 100.6, shareAboveBps: { 0: 3 / 5, 50: 2 / 5, 100: 1 / 5 } });
  assert.deepEqual(stats.sellEdge, { samples: 5, p50: 50, p90: 106, shareAboveBps: { 0: 3 / 5, 50: 2 / 5, 100: 1 / 5 } });
  assert.deepEqual(stats.sourceUptime, {
    gate: { successTicks: 5, share: 5 / 7 },
    mexc: { successTicks: 1, share: 1 / 7 },
  });
  assert.deepEqual(stats.reference, { missingShare: 1 / 7, unreliableShare: 1 / 7, missingOrUnreliableShare: 2 / 7 });
  assert.deepEqual(stats.oracleAge, { samples: 6, p50Seconds: "153.5", maxSeconds: "999" });
  assert.equal(WETH.samples, 1);
  assert.equal(WETH.spanSeconds, 0);
  assert.equal(WETH.gap.observedSeconds, 5);
  assert.equal(WBTC.samples, 0);
  assert.equal(WBTC.spanSeconds, null);
  assert.equal(WBTC.gap.shareAboveBps[30], null);
  assert.equal(WBTC.buyEdge.p90, null);
  assert.equal(WBTC.reference.missingOrUnreliableShare, null);
  assert.equal(WBTC.oracleAge.p50Seconds, null);
});

test("summary projects the 100-USDT quote and preserves oracle ages exactly", () => {
  const record = {
    asset: "WHSK",
    timestamp: "2026-11-26T12:00:00.000Z",
    intervalMs: 6000,
    gapBps: 90,
    quotes: [
      { sizeUsdt: 500, buyEdgeBps: 1, sellEdgeBps: 2 },
      { sizeUsdt: 100, buyEdgeBps: 10, sellEdgeBps: 20 },
    ],
    oracle: { ageSeconds: "9007199254740993" },
    flags: { noReference: false, unreliableReference: false },
    sources: [{ source: "hashkey", status: "backoff" }],
  };
  const parsed = parseMonitorLine(JSON.stringify(record));
  assert.deepEqual(parsed, sample(0, 90, {
    intervalMs: 6000, buyEdgeBps: 10, sellEdgeBps: 20, oracleAgeSeconds: 9007199254740993n,
    sources: [{ source: "hashkey", status: "backoff" }],
  }));
  const second = { ...parsed, timestampMs: start + 6000, oracleAgeSeconds: 9007199254740994n };
  const stats = summarize([parsed, second]).WHSK;
  assert.deepEqual(stats.episodes[80], { count: 1, medianDurationSeconds: 12 });
  assert.deepEqual(stats.oracleAge, {
    samples: 2, p50Seconds: "9007199254740993.5", maxSeconds: "9007199254740994",
  });
  assert.throws(() => parseMonitorLine("{}"), /Invalid monitor record/);
});
