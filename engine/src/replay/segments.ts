import { assetAmountAtPrice, edgeBps, effectivePrice, usdtToRaw } from "../orders/amounts.ts";
import { REPLAY_DEFAULTS } from "../orders/config.ts";
import { replayQuote } from "../orders/quotes.ts";
import type { HistoricalSample } from "./data.ts";

interface CostOptions {
  sizeUsdt?: number;
  maxCostBps?: number;
}

/** Test both directions against the pool's own mid. The exchange only has to be observable. */
export function isUsableSample(
  sample: HistoricalSample, { sizeUsdt = 100, maxCostBps = 100 }: CostOptions = {},
): boolean {
  const { asset, liquidity, poolMid, refMid, sqrtPriceX96 } = sample;
  if (liquidity === undefined || liquidity <= 0n || refMid === null) return false;
  const sizeRaw = usdtToRaw(sizeUsdt);
  for (const side of ["buy", "sell"] as const) {
    const input = side === "buy" ? sizeRaw : assetAmountAtPrice(asset, sizeRaw, poolMid);
    if (input === 0n) return false;
    const output = replayQuote(side, input, sqrtPriceX96, liquidity);
    const edge = edgeBps(side, effectivePrice(asset, side, input, output), poolMid);
    if (edge === null || edge < -maxCostBps) return false;
  }
  return true;
}

export function usableSegments(
  samples: readonly HistoricalSample[], { sizeUsdt = 100, maxCostBps = 100, minDays = 7 }: CostOptions & { minDays?: number } = {},
): HistoricalSample[][] {
  if (!samples.length) return [];
  const legacy = samples.every(sample => sample.liquidity === undefined);
  const minDurationMs = legacy ? 0 : minDays * 86_400_000;
  const intervals = samples.slice(1).map((sample, i) => sample.timestampMs - samples[i].timestampMs)
    .filter(gap => gap > 0).sort((a, b) => a - b);
  // A single elapsed gap cannot establish a cadence. Use the archive default in that case.
  const intervalMs = intervals.length < 2 ? REPLAY_DEFAULTS.chainSampleIntervalMs : intervals[Math.floor((intervals.length - 1) / 2)];
  const segments: HistoricalSample[][] = [];
  let start = 0;
  for (let end = 0; end <= samples.length; end++) {
    const usable = end < samples.length && (legacy || isUsableSample(samples[end], { sizeUsdt, maxCostBps }));
    if (usable && (end === 0 || samples[end].timestampMs - samples[end - 1].timestampMs <= 1.5 * intervalMs)) continue;
    if (end > start && samples[end - 1].timestampMs - samples[start].timestampMs >= minDurationMs) {
      segments.push(samples.slice(start, end));
    }
    start = usable ? end : end + 1;
  }
  return segments;
}
