import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { estimateWait } from "../../src/stats/estimateWait.ts";
import type { EdgeSample } from "../../src/stats/estimateWait.ts";
import { loadResearchEdges } from "../../src/stats/loaders.ts";

const MIN = 60_000;
const ANCHOR = 123 * MIN;

function at(minutes: number, buy: number | null, sell: number | null = null): EdgeSample {
  return { timestampMs: ANCHOR + minutes * MIN, buyEdgeBps: buy, sellEdgeBps: sell };
}

test("samples a thirty-minute grid and includes a qualifying quote at the horizon boundary", () => {
  const series = [at(80, 49), at(0, 49, 50), at(20, 50), at(60, 50, 50), at(90, 49, 49)];
  assert.deepEqual(estimateWait(series, "buy", 50, 30 * MIN), {
    probability: 1, medianWaitMs: 20 * MIN, p75WaitMs: 25 * MIN, sampleCount: 3, hitCount: 3,
  });
  assert.deepEqual(estimateWait(series, "sell", 50, 30 * MIN), {
    probability: 1, medianWaitMs: 0, p75WaitMs: 15 * MIN, sampleCount: 3, hitCount: 3,
  });
  assert.equal(series[0].timestampMs, ANCHOR + 80 * MIN);
});

test("counts misses, skips unobserved windows and omits a start with an incomplete horizon", () => {
  const series = [at(0, 70), at(20, 40), at(50, null), at(60, 40), at(90, null), at(100, 70)];
  assert.deepEqual(estimateWait(series, "buy", 50, 20 * MIN), {
    probability: 0.5, medianWaitMs: 0, p75WaitMs: 0, sampleCount: 2, hitCount: 1,
  });
  assert.deepEqual(estimateWait(series, "buy", 100, 20 * MIN), {
    probability: 0, medianWaitMs: null, p75WaitMs: null, sampleCount: 2, hitCount: 0,
  });
  assert.deepEqual(estimateWait(series, "sell", 50, 20 * MIN), {
    probability: null, medianWaitMs: null, p75WaitMs: null, sampleCount: 0, hitCount: 0,
  });
  assert.throws(() => estimateWait(series, "buy", 50, -1), RangeError);
});

test("monitor loader reads only the selected asset and first clip tier and masks unreliable quotes", async t => {
  const { loadMonitorEdges } = await import("../../src/stats/loaders.ts");
  const directory = await mkdtemp(join(tmpdir(), "hsk-monitor-edges-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "2026-11-26.jsonl");
  const monitorRecord = (minute: number, asset: string, sizeUsdt: number, unreliableReference = false) => ({
    asset, timestamp: new Date(ANCHOR + minute * MIN).toISOString(), flags: { unreliableReference },
    quotes: [{ sizeUsdt, buyEdgeBps: 60, sellEdgeBps: -30 }, { sizeUsdt: 100, buyEdgeBps: 99 }],
  });
  const lines = [
    monitorRecord(30, "WETH", 100, true), monitorRecord(15, "WBTC", 100),
    monitorRecord(5, "WETH", 20), monitorRecord(0, "WETH", 100),
  ];
  await writeFile(path, `${lines.map(line => JSON.stringify(line)).join("\r\n")}\r\n{`, "utf8");
  assert.deepEqual(await loadMonitorEdges(path, "WETH"), [at(0, 60, -30), at(30, null)]);
});

test("research wait estimates skip empty pools and quote using the recorded liquidity", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hsk-research-edges-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "cex"));
  await writeFile(join(dir, "cex/BTC_binance.csv"), "300,100\n900,100\n");
  const path = join(dir, "onchain_10min.csv");
  const header = "block,ts,sq_whsk,sq_weth,sq_wbtc";
  const rows = [`1,600,1,1,${1n << 96n}`, `2,1200,1,1,${1n << 96n}`];
  await writeFile(path, [header, ...rows].join("\n"));
  const legacy = await loadResearchEdges("WBTC", 100, dir);
  assert.equal(legacy.length, 2);

  await writeFile(path, [header + ",l_whsk,l_weth,l_wbtc", rows[0] + ",1,1,0", rows[1] + ",1,1,100000000"].join("\n"));
  const edges = await loadResearchEdges("WBTC", 100, dir);
  assert.deepEqual(edges.map(edge => edge.timestampMs), [1_200_000]);
  assert.ok(edges[0].buyEdgeBps! < legacy[1].buyEdgeBps! && edges[0].sellEdgeBps! < legacy[1].sellEdgeBps!);
});
