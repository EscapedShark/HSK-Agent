import { WAIT_START_INTERVAL_MS } from "../orders/config.ts";
import type { OrderSide } from "../orders/types.ts";

export type EdgeSample = {
  readonly timestampMs: number;
  readonly buyEdgeBps: number | null;
  readonly sellEdgeBps: number | null;
};

export type WaitEstimate = {
  probability: number | null;
  medianWaitMs: number | null;
  p75WaitMs: number | null;
  sampleCount: number;
  hitCount: number;
};

function percentile(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const rank = (sorted.length - 1) * fraction;
  const lower = Math.floor(rank);
  return sorted[lower] + (sorted[Math.ceil(rank)] - sorted[lower]) * (rank - lower);
}

export function estimateWait(
  series: readonly EdgeSample[], side: OrderSide, thresholdBps: number, horizonMs: number,
): WaitEstimate {
  if (!Number.isFinite(thresholdBps) || !Number.isSafeInteger(horizonMs) || horizonMs < 0) {
    throw new RangeError("Threshold must be finite and horizon must be a nonnegative integer in milliseconds");
  }
  const samples = series.filter(({ timestampMs }) => Number.isSafeInteger(timestampMs))
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const observedTimes: number[] = [];
  const qualifyingTimes: number[] = [];
  const edgeKey = side === "buy" ? "buyEdgeBps" : "sellEdgeBps";
  for (const sample of samples) {
    const edge = sample[edgeKey];
    if (edge === null || !Number.isFinite(edge)) continue;
    observedTimes.push(sample.timestampMs);
    if (edge >= thresholdBps) qualifyingTimes.push(sample.timestampMs);
  }

  const firstStart = samples[0]?.timestampMs;
  const lastStart = samples.at(-1)?.timestampMs;
  let sampleCount = 0;
  let observation = 0;
  let hit = 0;
  const waits: number[] = [];
  if (firstStart !== undefined && lastStart !== undefined) {
    for (let start = firstStart; start <= lastStart - horizonMs; start += WAIT_START_INTERVAL_MS) {
      while (observedTimes[observation] < start) observation++;
      if (observation === observedTimes.length) break;
      if (observedTimes[observation] > start + horizonMs) continue;
      sampleCount++;
      while (qualifyingTimes[hit] < start) hit++;
      if (qualifyingTimes[hit] <= start + horizonMs) waits.push(qualifyingTimes[hit] - start);
    }
  }
  waits.sort((a, b) => a - b);
  return {
    probability: sampleCount === 0 ? null : waits.length / sampleCount,
    medianWaitMs: percentile(waits, 0.5),
    p75WaitMs: percentile(waits, 0.75),
    sampleCount,
    hitCount: waits.length,
  };
}
