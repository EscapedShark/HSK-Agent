import { edgeBps, effectivePrice, positivePrice } from "./amounts.ts";
import type { Fill, SmartOrder, StopOrder } from "./types.ts";

export interface ExecutionAmounts {
  amountInRaw: bigint;
  amountOutRaw: bigint;
}

export interface ReferenceSample {
  timestampMs: number;
  refMid: number | null;
}

export interface ReportInput {
  order: SmartOrder | StopOrder;
  fills: readonly Fill[];
  arrivalReference: number | null;
  immediateQuote: ExecutionAmounts | null;
  referenceSeries: readonly ReferenceSample[];
  hourlyEqualClips: ExecutionAmounts | null;
  windowEndMs?: number;
}

export interface ExecutionReport {
  orderId: string;
  fillCount: number;
  filledInRaw: bigint;
  filledOutRaw: bigint;
  filledFraction: number;
  effectivePrice: number | null;
  benchmarkPrices: {
    immediate: number | null;
    arrivalReference: number | null;
    timeWeightedReference: number | null;
    hourlyEqualClips: number | null;
  };
  savingsBps: ExecutionReport["benchmarkPrices"];
  referenceSampleCount: number;
  referenceCoveredMs: number;
  referenceWindowMs: number;
  summary: string;
}

function timeWeightedReference(
  series: readonly ReferenceSample[],
  startMs: number,
  endMs: number,
  arrivalAnchor: number | null,
) {
  const samples = series.filter(({ timestampMs }) => Number.isFinite(timestampMs) && timestampMs < endMs)
    .sort((a, b) => a.timestampMs - b.timestampMs);
  let price = arrivalAnchor;
  let cursorMs = startMs;
  let weightedPrice = 0;
  let coveredMs = 0;
  let sampleCount = 0;

  function addInterval(untilMs: number) {
    const durationMs = untilMs - cursorMs;
    if (price !== null && durationMs > 0) {
      weightedPrice += price * durationMs;
      coveredMs += durationMs;
      sampleCount++;
    }
    cursorMs = untilMs;
  }

  for (const sample of samples) {
    const refMid = positivePrice(sample.refMid) ? sample.refMid : null;
    if (sample.timestampMs < startMs) {
      if (arrivalAnchor === null) price = refMid;
      continue;
    }
    addInterval(sample.timestampMs);
    price = refMid;
  }
  addInterval(endMs);
  return { price: coveredMs > 0 ? weightedPrice / coveredMs : null, coveredMs, sampleCount };
}

function describeExecution(fillCount: number, filledFraction: number, savings: number | null): string {
  if (fillCount === 0) return "No fills were recorded for this order. Savings require an execution price.";
  const execution = `Executed ${(filledFraction * 100).toFixed(1)}% of the requested input across ${fillCount} ${fillCount === 1 ? "fill" : "fills"}.`;
  if (savings === null) return `${execution} A comparison with the immediate quote was unavailable.`;
  if (Math.abs(savings) < 0.005) return `${execution} The average execution price matched the immediate quote to within 0.01 basis points.`;
  const direction = savings > 0 ? "better" : "worse";
  return `${execution} The average execution price was ${Math.abs(savings).toFixed(2)} basis points ${direction} than the immediate quote.`;
}

export function buildExecutionReport(input: ReportInput): ExecutionReport {
  const { order, fills, immediateQuote, hourlyEqualClips } = input;
  let filledInRaw = 0n;
  let filledOutRaw = 0n;
  for (const fill of fills) {
    if (fill.orderId !== order.id || fill.amountInRaw <= 0n || fill.amountOutRaw <= 0n) {
      throw new RangeError("Report fills must belong to the order and have positive amounts");
    }
    filledInRaw += fill.amountInRaw;
    filledOutRaw += fill.amountOutRaw;
  }
  if (filledInRaw > order.amountInRaw) throw new RangeError("Report fills exceed the requested input");

  const windowStartMs = order.kind === "stop" ? order.triggeredAtMs ?? order.createdAtMs : order.createdAtMs;
  const deadlineMs = order.kind === "smart" ? order.deadlineMs
    : order.triggeredAtMs === undefined ? windowStartMs : windowStartMs + order.urgentWindowMs;
  const windowEndMs = input.windowEndMs ?? deadlineMs;
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs) || windowEndMs < windowStartMs) {
    throw new RangeError("Report window must have finite, ordered bounds");
  }

  const arrivalReference = positivePrice(input.arrivalReference) ? input.arrivalReference : null;
  const arrivalAnchor = windowStartMs === order.createdAtMs ? arrivalReference : null;
  const twap = timeWeightedReference(input.referenceSeries, windowStartMs, windowEndMs, arrivalAnchor);
  const priceOf = (amounts: ExecutionAmounts | null) => amounts === null
    ? null : effectivePrice(order.asset, order.side, amounts.amountInRaw, amounts.amountOutRaw);
  const actualPrice = priceOf({ amountInRaw: filledInRaw, amountOutRaw: filledOutRaw });
  const benchmarkPrices = {
    immediate: priceOf(immediateQuote),
    arrivalReference,
    timeWeightedReference: twap.price,
    hourlyEqualClips: priceOf(hourlyEqualClips),
  };
  const savingsAgainst = (price: number | null) => edgeBps(order.side, actualPrice, price);
  const savingsBps = {
    immediate: savingsAgainst(benchmarkPrices.immediate),
    arrivalReference: savingsAgainst(benchmarkPrices.arrivalReference),
    timeWeightedReference: savingsAgainst(benchmarkPrices.timeWeightedReference),
    hourlyEqualClips: savingsAgainst(benchmarkPrices.hourlyEqualClips),
  };
  const filledFraction = order.amountInRaw > 0n ? Number(filledInRaw) / Number(order.amountInRaw) : 0;
  return {
    orderId: order.id,
    fillCount: fills.length,
    filledInRaw,
    filledOutRaw,
    filledFraction,
    effectivePrice: actualPrice,
    benchmarkPrices,
    savingsBps,
    referenceSampleCount: twap.sampleCount,
    referenceCoveredMs: twap.coveredMs,
    referenceWindowMs: windowEndMs - windowStartMs,
    summary: describeExecution(fills.length, filledFraction, savingsBps.immediate),
  };
}
