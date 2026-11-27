import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { loadResearchSamples } from "../../src/replay/data.ts";
import { formatReplayMarkdown, parseReplayArgs, runReplay } from "../../src/replay/run.ts";
import { replayStopLoss } from "../../src/replay/simulate.ts";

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
