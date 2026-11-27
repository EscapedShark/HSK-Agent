import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { backtestAutoGap, compareAutoGap } from "../../src/autogap/backtest.ts";
import { AUTO_GAP_DEFAULTS } from "../../src/autogap/config.ts";
import { ENGINE_DIR } from "../../src/config.ts";
import { loadResearchDataset, loadResearchSamples } from "../../src/replay/data.ts";
import type { HistoricalSample } from "../../src/replay/data.ts";
import { parseReplayArgs, runReplay } from "../../src/replay/run.ts";
import { replayStopLoss } from "../../src/replay/simulate.ts";

const START = 1_800_000_000; // An exact UTC hour.
const HEADER = "block,ts,sq_whsk,sq_weth,sq_wbtc,l_whsk,l_weth,l_wbtc";
const wethSqrt = (mid: number) => BigInt(Math.floor(Math.sqrt(mid / 1e12) * 2 ** 96));

function fixture(t: TestContext, rows: string[]): string {
  const dir = mkdtempDisposableSync(join(tmpdir(), "hsk-replay-"));
  t.after(() => dir.remove());
  mkdirSync(join(dir.path, "cex"));
  writeFileSync(join(dir.path, "onchain_10min.csv"), [HEADER, ...rows].join("\n"));
  return dir.path;
}

test("mixed-interval references use only closes available at the actual block timestamp", async t => {
  const offsets = [3599, 3600, 3899, 3900, 7199, 7200, 7500, 10800];
  const liquidity = 98_765_432_109_876_543_210n;
  const dir = fixture(t, offsets.map((seconds, i) =>
    `${100 + i},${START + seconds},1,${i < 2 ? "" : i === 2 ? 0 : wethSqrt(96)},,${liquidity},${i < 2 ? "" : 0},`));
  writeFileSync(join(dir, "cex", "HSK_gate.csv"), [
    `${START},0.90`, `${START + 3600},1.20`, `${START + 7200},1.50`,
  ].join("\n"));
  writeFileSync(join(dir, "cex", "ETH_binance.csv"), "");
  writeFileSync(join(dir, "cex", "intervals.json"), JSON.stringify({ files: {
    "HSK_gate.csv": [
      { from: START, to: START + 3600, interval: "1h" },
      { from: START + 3600, to: START + 10800, interval: "5m" },
    ],
    "ETH_binance.csv": [],
  } }));

  const { WHSK, WETH } = await loadResearchSamples(dir, ["WHSK", "WETH"]);
  assert.deepEqual(WHSK.map(s => s.refMid), [null, 0.9, 0.9, 1.2, 0.9, null, 1.5, null]);
  assert.ok(WHSK.every(s => s.liquidity === liquidity && s.referenceReliable === (s.refMid !== null)));
  assert.equal(WETH.length, 5); // No sample before deployment or initial sqrt price.
  assert.equal(WETH[0].block, "0x67");
  assert.equal(WETH[0].prevPoolMid, null);
  assert.equal(WETH[0].liquidity, 0n); // An initialized price can have zero active liquidity.
  assert.equal(WETH[1].prevPoolMid, WETH[0].poolMid);
});

test("extended Gate prices require provenance for the close time", async t => {
  const dir = fixture(t, [`1,${START},1,,,0,,`]);
  writeFileSync(join(dir, "cex", "HSK_gate.csv"), `${START},0.9\n`);
  await assert.rejects(loadResearchSamples(dir, ["WHSK"]), /Missing bar intervals/);
});

test("manifest sets references per asset and a WHSK CLI override leaves other choices intact", async t => {
  const dir = fixture(t, [`1,${START},1,1,1,1,1,1`]);
  const files: Record<string, { from: number; to: number; interval: string }[]> = {};
  for (const [file, price] of [["HSK_mexc.csv", 1], ["HSK_gate.csv", 2], ["custom-eth.csv", 3], ["BTC_binance.csv", 4]] as const) {
    writeFileSync(join(dir, "cex", file), `${START - 300},${price}`);
    files[file] = [{ from: START - 300, to: START, interval: "5m" }];
  }
  const references = { WHSK: "HSK_mexc.csv", WETH: "custom-eth.csv" };
  writeFileSync(join(dir, "cex", "intervals.json"), JSON.stringify({ references, files }));
  const data = await loadResearchDataset(dir);
  assert.deepEqual(data.references, { ...references, WBTC: "BTC_binance.csv" });
  assert.deepEqual(Object.values(data.samples).map(rows => rows[0].refMid), [1, 3, 4]);
  const { WHSK, WETH } = await loadResearchSamples(dir, ["WHSK", "WETH"], "gate");
  assert.deepEqual([WHSK[0].refMid, WETH[0].refMid], [2, 3]);
  writeFileSync(join(dir, "cex", "intervals.json"), JSON.stringify({ references: { WETH: "../other.csv" } }));
  await assert.rejects(loadResearchSamples(dir), /Invalid reference filename for WETH/);
});

test("CLI overrides and the what-if environment select the dataset and use its recorded liquidity", async t => {
  function makeDataset(active: bigint) {
    const times = Array.from({ length: 13 }, (_, i) => START + 600 * i);
    const dir = fixture(t, times.map((seconds, i) => `${i + 1},${seconds},,${wethSqrt(96)},,,${active},`));
    writeFileSync(join(dir, "cex", "ETH_binance.csv"), times.map(time => `${time - 300},100`).join("\n"));
    return dir;
  }
  const funded = makeDataset(10n ** 21n);
  const empty = makeDataset(0n);
  const saved = process.env.NUNCHI_DATA_DIR;
  process.env.NUNCHI_DATA_DIR = empty;
  t.after(() => {
    if (saved === undefined) delete process.env.NUNCHI_DATA_DIR;
    else process.env.NUNCHI_DATA_DIR = saved;
  });

  assert.equal((await loadResearchSamples(undefined, ["WETH"])).WETH[0].liquidity, 0n);
  const config = { ...AUTO_GAP_DEFAULTS, enabled: true };
  const paired = await compareAutoGap("WETH", config, config);
  assert.deepEqual(paired.period, { from: null, to: null, samples: 0 });
  assert.equal(paired.current.buys, 0);
  assert.equal(paired.proposed.buys, 0);
  assert.ok((await backtestAutoGap("WETH", config, funded)).buys > 0);

  const smartArgs = ["--asset", "WETH", "--side", "buy", "--horizon-hours", "1"];
  const noLiquidity = (await runReplay(parseReplayArgs(smartArgs))).smartOrders[0];
  assert.equal(noLiquidity.fillCount, 0);
  assert.equal(noLiquidity.immediateMeanEdgeBps, null);
  assert.equal(noLiquidity.hourlyMeanEdgeBps, null);
  const withLiquidity = (await runReplay(parseReplayArgs([...smartArgs, "--data-dir", funded]))).smartOrders[0];
  assert.ok(withLiquidity.fillCount > 0);
  assert.ok(withLiquidity.immediateMeanEdgeBps! > 0);
  for (const [dir, expectedBuys] of [[empty, false], [funded, true]] as const) {
    const result = JSON.parse(execFileSync(process.execPath,
      ["src/autogap/replay.ts", "--json", "--asset", "WETH", "--data-dir", dir], { cwd: ENGINE_DIR, encoding: "utf8" }));
    assert.equal(result.dataDir, dir);
    assert.equal(result.results[0].assets[0].buys > 0, expectedBuys);
  }
  const next = START + 13 * 600;
  appendFileSync(join(empty, "onchain_10min.csv"), `\n14,${next},,${wethSqrt(96)},,,${10n ** 21n},`);
  appendFileSync(join(empty, "cex", "ETH_binance.csv"), `\n${next - 300},100`);
  const refreshed = await backtestAutoGap("WETH", config);
  assert.equal(refreshed.sampleCount, 1);
  assert.equal(refreshed.firstSampleTimestampMs, next * 1000);
});

test("lag-aware stops match an hour by elapsed time on a jittered 20-minute grid", () => {
  const samples: HistoricalSample[] = [-5, 1192, 2398, 3577, 4794].map((offset, i) => ({
    asset: "WETH", timestampMs: (START + offset) * 1000, block: `0x${i + 1}`, poolMid: i === 4 ? 98 : 100,
    sqrtPriceX96: wethSqrt(i === 4 ? 98 : 100), liquidity: 10n ** 21n,
    refMid: i >= 3 ? 98 : 100, referenceReliable: true, prevPoolMid: null,
  }));
  assert.equal(replayStopLoss("WETH", samples).eventCount, 1);
  assert.equal(replayStopLoss("WETH", samples.map((s, i) => i === 4 ? { ...s, liquidity: 0n } : s)).eventCount, 0);
  assert.equal(replayStopLoss("WETH", samples.slice(1)).eventCount, 0);
});
