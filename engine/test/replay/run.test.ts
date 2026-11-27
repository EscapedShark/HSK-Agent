import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { loadResearchSamples } from "../../src/replay/data.ts";
import { formatReplayMarkdown, parseReplayArgs, runReplay } from "../../src/replay/run.ts";
import {
  HOUR_MS, pairedStatistics, poolLagStats, replaySmartOrderSegments, replaySmartOrders, replayStopLoss, replayStopLossSegments,
} from "../../src/replay/simulate.ts";

const START_SECONDS = 1_800_000_000;
const TEN_MINUTES_MS = 600_000;

function wethSqrtPrice(price: number): bigint {
  return BigInt(Math.floor(Math.sqrt(price / 1e12) * 2 ** 96));
}

function researchFixture(t: TestContext): string {
  const dataDir = mkdtempSync(join(import.meta.dirname, "fixture data-"));
  const cexDir = join(dataDir, "cex");
  const poolPath = join(dataDir, "basis_onchain_10min.csv");
  const cexPath = join(cexDir, "ETH_binance.csv");
  mkdirSync(cexDir);
  const onchain: string[] = [];
  // At the first pool observation the last closed bar is missing. An exactly
  // 30-minute-old fallback is available, along with a still-open future close.
  const exchange = [`${START_SECONDS - 300 - 1_800},100`, `${START_SECONDS},1000`];
  for (let index = 0; index <= 48; index++) {
    const ts = START_SECONDS + index * 600;
    const pool = index === 1 || index >= 7 ? 98 : 100;
    const reference = index < 6 ? 100 : 98;
    onchain.push(`${1_000 + index},${ts},1,${wethSqrtPrice(pool)},1`);
    if (index > 0) exchange.push(`${ts - 300},${reference}`);
  }
  writeFileSync(poolPath, ["block,ts,sq_whsk,sq_weth,sq_wbtc", ...onchain.reverse()].join("\r\n"));
  writeFileSync(cexPath, exchange.join("\n"));
  t.after(() => {
    unlinkSync(cexPath);
    unlinkSync(poolPath);
    rmdirSync(cexDir);
    rmdirSync(dataDir);
  });
  return dataDir;
}

test("the historical loader sorts chain observations and uses already-closed exchange bars", async (t) => {
  const { WHSK, WETH, WBTC } = await loadResearchSamples(researchFixture(t), ["WETH"]);
  assert.deepEqual(WHSK, []);
  assert.deepEqual(WBTC, []);
  assert.equal(WETH.length, 49);
  assert.equal(WETH[0].timestampMs, START_SECONDS * 1000);
  assert.equal(WETH[0].refMid, 100);
  assert.equal(WETH[0].block, "0x3e8");
  assert.equal(WETH[0].prevPoolMid, null);
  assert.equal(WETH[1].prevPoolMid, WETH[0].poolMid);
  assert.equal(WETH[6].refMid, 98);
});

test("the replay CLI runs the decision engine and same-input benchmarks on offline CSV data", (t) => {
  const root = resolve(import.meta.dirname, "..", "..");
  const dataDir = researchFixture(t);
  const stdout = execFileSync(process.execPath, ["src/replay/run.ts", "--json", "--data-dir", dataDir,
    "--asset", "WETH", "--side", "buy", "--every-hours", "4", "--horizon-hours", "1", "--worst-bps", "-30"],
  { cwd: root, encoding: "utf8" });
  const result = JSON.parse(stdout) as Awaited<ReturnType<typeof runReplay>>;
  assert.equal(result.smartOrders.length, 1);
  const [smart] = result.smartOrders;
  assert.equal(smart.asset, "WETH");
  assert.equal(smart.side, "buy");
  assert.equal(smart.orderCount, 2);
  assert.equal(smart.completeOrders, 1);
  assert.equal(smart.fillCount, 1);
  assert.equal(smart.completionRate, 0.5);
  assert.equal(smart.medianTimeToCompleteMs, TEN_MINUTES_MS);
  assert.ok(smart.meanEdgeBps! > 50);
  assert.equal(smart.medianEdgeBps, smart.meanEdgeBps);
  assert.ok(smart.meanSavingsVsImmediateBps! > 0);
  assert.equal(smart.hourlyMeanEdgeBps, smart.immediateMeanEdgeBps);

  const [stop] = result.stopLoss;
  assert.equal(stop.eventCount, 1);
  assert.ok(stop.lagAwareMeanBps! > 0);
  assert.ok(stop.poolTriggeredMeanBps! < 0);
  assert.equal(stop.exchangeMeanBps, 0);
  const markdown = formatReplayMarkdown(result);
  assert.match(markdown, /\| WETH \| buy \| 2 \| 1 \| 50\.00% \|/);
  assert.match(markdown, /Replay fills do not move the historical pool/);
});

test("force-at-deadline evaluates the first observed tick past a deadline between samples", async (t) => {
  const args = ["--asset", "WETH", "--side", "buy", "--data-dir", researchFixture(t), "--horizon-hours", "0.1"];
  const regular = await runReplay(parseReplayArgs(args));
  const force = await runReplay(parseReplayArgs([...args, "--force-at-deadline"]));
  assert.equal(regular.smartOrders[0].filledOrders, 0);
  assert.equal(force.smartOrders[0].completeOrders, 1);
  assert.equal(force.smartOrders[0].medianTimeToCompleteMs, TEN_MINUTES_MS);
  assert.throws(() => parseReplayArgs(["--horizon-hours", "0"]), /must be positive/);
  assert.throws(() => parseReplayArgs(["--asset", "ETH"]), /--asset must be/);
});

test("stop replay uses an observed catch-up near the file end and falls back at six hours", async (t) => {
  const { WETH } = await loadResearchSamples(researchFixture(t), ["WETH"]);
  assert.equal(replayStopLoss("WETH", WETH.slice(0, 7)).eventCount, 0);
  assert.equal(replayStopLoss("WETH", WETH.slice(0, 8)).eventCount, 1);

  const stale = WETH.map((sample, index) => {
    if (index < 7) return sample;
    const poolMid = index === 42 ? 101 : 100;
    return { ...sample, poolMid, sqrtPriceX96: wethSqrtPrice(poolMid) };
  });
  const result = replayStopLoss("WETH", stale);
  assert.equal(result.eventCount, 1);
  assert.ok(result.poolTriggeredMeanBps! > result.lagAwareMeanBps!);
});

test("paired statistics use only matched orders, include both tie boundaries and group by UTC start month", () => {
  const jan = Date.parse("2026-01-31T23:59:59.999Z");
  const feb = jan + 1;
  const orders = [
    { timestampMs: jan, agentEdgeBps: 2, immediateEdgeBps: -1 },
    { timestampMs: jan, agentEdgeBps: 1.5, immediateEdgeBps: 1 },
    { timestampMs: feb, agentEdgeBps: 1.5, immediateEdgeBps: 2 },
    { timestampMs: feb, agentEdgeBps: 1, immediateEdgeBps: 3 },
    { timestampMs: feb, agentEdgeBps: null, immediateEdgeBps: -80 },
    { timestampMs: feb, agentEdgeBps: -90, immediateEdgeBps: null },
  ];
  assert.deepEqual(pairedStatistics(orders), {
    pairedOrders: 4, pairedAgentMeanEdgeBps: 1.5, pairedImmediateMeanEdgeBps: 1.25,
    meanImprovementBps: 0.25, medianImprovementBps: 0, beatShare: 0.25, tieShare: 0.5, worseShare: 0.25,
    monthly: [
      { month: "2026-01", orders: 2, meanImprovementBps: 1.75 },
      { month: "2026-02", orders: 2, meanImprovementBps: -1.25 },
    ], positiveMonths: 1, months: 2,
  });
  const unfilled = pairedStatistics(orders.slice(-2));
  assert.equal(unfilled.beatShare, null);
  assert.equal(unfilled.meanImprovementBps, null);
  assert.deepEqual(unfilled.monthly, []);
});

test("each segment restarts its own smart order grid and must contain the deadline observation", async t => {
  const { WETH } = await loadResearchSamples(researchFixture(t), ["WETH"]);
  const settings = parseReplayArgs(["--horizon-hours", "1", "--every-hours", "4", "--force-at-deadline"]);
  const first = WETH.slice(0, 30); // 4h50m: the 4h order cannot finish here.
  const second = WETH.map(sample => ({ ...sample, timestampMs: sample.timestampMs + 22 * HOUR_MS }));
  const together = await replaySmartOrderSegments("WETH", "buy", [first, second], settings);
  const firstRun = await replaySmartOrders("WETH", "buy", first, settings);
  const secondRun = await replaySmartOrders("WETH", "buy", second, settings);
  assert.equal(firstRun.orderCount, 1);
  assert.equal(secondRun.orderCount, 2);
  assert.equal(together.orderCount, 3);
  assert.equal(together.pairedOrders, firstRun.pairedOrders + secondRun.pairedOrders);
  const weighted = (firstRun.meanImprovementBps! * firstRun.pairedOrders +
    secondRun.meanImprovementBps! * secondRun.pairedOrders) / together.pairedOrders;
  assert.ok(Math.abs(together.meanImprovementBps! - weighted) < 1e-9);
  assert.ok((await replaySmartOrders("WETH", "buy", [...first, ...second], settings)).orderCount > together.orderCount);
});

test("segmented stops weight each event equally and cannot wait across segment boundaries", async t => {
  const { WETH } = await loadResearchSamples(researchFixture(t), ["WETH"]);
  const shifted = (hours: number, change: number) => WETH.map((sample, i) => {
    const mid = i === 6 ? sample.poolMid + change : sample.poolMid;
    return { ...sample, timestampMs: sample.timestampMs + hours * HOUR_MS, poolMid: mid, sqrtPriceX96: wethSqrtPrice(mid) };
  });
  const twoEvents = [...shifted(10, -1), ...shifted(20, -1)];
  const first = replayStopLoss("WETH", WETH);
  const second = replayStopLoss("WETH", twoEvents);
  const result = replayStopLossSegments("WETH", [WETH, twoEvents]);
  assert.equal(second.eventCount, 2);
  assert.equal(result.eventCount, 3);
  assert.notEqual(first.lagAwareMeanBps, second.lagAwareMeanBps);
  assert.ok(Math.abs(result.lagAwareMeanBps! - (first.lagAwareMeanBps! + 2 * second.lagAwareMeanBps!) / 3) < 1e-9);
  assert.equal(replayStopLossSegments("WETH", [WETH.slice(0, 7), WETH.slice(7)]).eventCount, 0);
});

test("lag context measures absolute gaps and price changes within each usable segment", async t => {
  const { WETH } = await loadResearchSamples(researchFixture(t), ["WETH"]);
  const point = (days: number, poolMid: number) => ({
    ...WETH[0], timestampMs: days * 24 * HOUR_MS, poolMid, refMid: 100,
  });
  const stats = poolLagStats("WETH", [[point(0, 98), point(1, 100)], [point(3, 102), point(4, 102)]]);
  assert.ok(Math.abs(stats.medianGapBps! - 100) < 1e-9);
  assert.ok(Math.abs(stats.medianAbsoluteGapBps! - 200) < 1e-9);
  assert.equal(stats.aboveOnePercentShare, 0.75);
  assert.equal(stats.poolMidChangesPerDay, 0.25);
  const threshold = poolLagStats("WETH", [[point(0, 99), point(1, 101)]]);
  assert.equal(threshold.aboveOnePercentShare, 0);
});

test("CLI reports the selected reference and segment, monthly pairs and optional lag context", async t => {
  const options = parseReplayArgs(["--data-dir", researchFixture(t), "--asset", "WETH", "--side", "buy",
    "--horizon-hours", "1", "--usable-only", "--lag-stats", "--whsk-reference=mexc"]);
  assert.equal(options.whskReference, "mexc");
  assert.throws(() => parseReplayArgs(["--whsk-reference", "binance"]), /--whsk-reference/);
  const run = await runReplay(options);
  assert.equal(run.segments[0].segments.length, 1);
  assert.equal(run.segments[0].segments[0].samples, 49);
  assert.equal(run.smartOrders[0].pairedOrders, 1);
  const markdown = formatReplayMarkdown(run);
  assert.ok(markdown.includes(`| WETH | ETH_binance.csv | ${new Date(START_SECONDS * 1000).toISOString()} |`));
  assert.match(markdown, /Monthly paired improvement/);
  assert.match(markdown, /Pool lag on usable samples/);
});

test("the smart CLI applies the seven-day filter to recorded-liquidity history", async t => {
  const dataDir = researchFixture(t);
  const input = join(dataDir, "onchain_10min.csv");
  const liquidity = 10n ** 21n;
  const sqrt = wethSqrtPrice(98);
  const rows: string[] = [];
  const bars: string[] = [];
  // A short initial run, one zero-liquidity sample, then exactly seven usable days.
  for (let i = 0; i <= 7 * 144 + 5; i++) {
    const seconds = START_SECONDS + i * 600;
    rows.push(`${1_000 + i},${seconds},,${sqrt},,,${i === 4 ? 0n : liquidity},`);
    bars.push(`${seconds - 300},100`);
  }
  writeFileSync(input, ["block,ts,sq_whsk,sq_weth,sq_wbtc,l_whsk,l_weth,l_wbtc", ...rows].join("\n"));
  writeFileSync(join(dataDir, "cex", "ETH_binance.csv"), bars.join("\n"));
  // researchFixture also owns this directory. Remove the additional CSV before its cleanup.
  try {
    const options = parseReplayArgs(["--data-dir", dataDir, "--usable-only", "--asset", "WETH", "--side", "buy"]);
    const run = await runReplay(options);
    assert.deepEqual(run.segments, [{ asset: "WETH", segments: [{
      startMs: (START_SECONDS + 5 * 600) * 1000, endMs: (START_SECONDS + (7 * 144 + 5) * 600) * 1000,
      samples: 7 * 144 + 1,
    }] }]);
    assert.equal(run.smartOrders[0].orderCount, 37);
    assert.equal(run.lagStats.length, 0);
  } finally {
    unlinkSync(input);
  }
});
