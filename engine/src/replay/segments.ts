import { assetAmountAtPrice, edgeBps, effectivePrice, usdtToRaw } from "../orders/amounts.ts";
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
  if (samples.every(sample => sample.liquidity === undefined)) return [samples.slice()];
  const minDurationMs = minDays * 86_400_000;
  const segments: HistoricalSample[][] = [];
  let start = 0;
  for (let end = 0; end <= samples.length; end++) {
    if (end < samples.length && isUsableSample(samples[end], { sizeUsdt, maxCostBps })) continue;
    if (end > start && samples[end - 1].timestampMs - samples[start].timestampMs >= minDurationMs) {
      segments.push(samples.slice(start, end));
    }
    start = end + 1;
  }
  return segments;
}
