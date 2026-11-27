import { clipNotionalUsdt } from '../orders/amounts.ts';
import type { RecordedFill } from './index.ts';

type ScoreTotals = {
  fillCount: number;
  edgeBps: number | null;
  edgeUsdt: number;
  comparisonNotionalUsdt: number;
};

function emptyTotals(): ScoreTotals {
  return { fillCount: 0, edgeBps: null, edgeUsdt: 0, comparisonNotionalUsdt: 0 };
}

export function buildScoreboard(fills: readonly RecordedFill[]) {
  const totals = emptyTotals();
  const simulated = emptyTotals();
  const live = emptyTotals();
  const scored = fills.map((fill) => {
    // Buy bps use spent USDT as the denominator. Sell bps use the USDT
    // reference value of the asset sold. This also matches Mode B edge capture.
    const comparisonNotionalUsdt = clipNotionalUsdt(
      fill.asset, fill.side, fill.amountInRaw, fill.refPriceAtDecision,
    );
    const edgeUsdt = comparisonNotionalUsdt * fill.edgeBps / 10_000;
    for (const bucket of [totals, fill.simulated ? simulated : live]) {
      bucket.fillCount++;
      bucket.edgeUsdt += edgeUsdt;
      bucket.comparisonNotionalUsdt += comparisonNotionalUsdt;
    }
    return { ...fill, edgeUsdt, comparisonNotionalUsdt };
  });
  for (const bucket of [totals, simulated, live]) {
    if (bucket.comparisonNotionalUsdt > 0) {
      bucket.edgeBps = bucket.edgeUsdt / bucket.comparisonNotionalUsdt * 10_000;
    }
  }
  return { headlineMetric: 'edge vs exchange reference', fills: scored, totals, simulated, live };
}
