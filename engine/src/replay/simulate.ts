import type { Asset } from "../config.ts";
import { assetAmountAtPrice, edgeBps, effectivePrice, usdtToRaw } from "../orders/amounts.ts";
import { REPLAY_DEFAULTS, REPLAY_LIQUIDITY } from "../orders/config.ts";
import { applyDecision, applyFill, createSmartOrder, decide } from "../orders/decide.ts";
import { createReplayQuoteProvider, replayQuote } from "../orders/quotes.ts";
import { buildExecutionReport } from "../orders/report.ts";
import type { ExecutionAmounts } from "../orders/report.ts";
import type { DecisionContext, OrderSide, SmartOrderSettings } from "../orders/types.ts";
import type { HistoricalSample } from "./data.ts";

export const HOUR_MS = 3_600_000;
const STOP_SIZE_USDT_RAW = usdtToRaw(REPLAY_DEFAULTS.stopSizeUsdt);
const HISTORICAL_CONTEXT: DecisionContext = {
  enginePaused: false, contractPaused: false, risk: { allowed: true, reasons: [] }, operatorGasOk: true,
};

export interface SmartReplaySettings extends Pick<SmartOrderSettings,
  "targetEdgeBps" | "worstEdgeBps" | "urgencyStartFraction" | "forceCompleteAtDeadline"> {
  everyMs: number;
  horizonMs: number;
  sizeUsdt: number;
}

export interface SmartReplaySummary {
  asset: Asset;
  side: OrderSide;
  orderCount: number;
  filledOrders: number;
  completeOrders: number;
  completionRate: number | null;
  fillCount: number;
  meanEdgeBps: number | null;
  medianEdgeBps: number | null;
  meanSavingsVsImmediateBps: number | null;
  medianTimeToCompleteMs: number | null;
  immediateMeanEdgeBps: number | null;
  hourlyMeanEdgeBps: number | null;
}

export interface StopReplaySummary {
  asset: Asset;
  eventCount: number;
  lagAwareMeanBps: number | null;
  poolTriggeredMeanBps: number | null;
  exchangeMeanBps: number | null;
}

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

function observed(values: readonly (number | null)[]): number[] {
  return values.filter((value) => value !== null);
}

type PricedQuote = ExecutionAmounts & { edgeBps: number | null };

function quoteAt(sample: HistoricalSample, side: OrderSide, amountInRaw: bigint, benchmark = sample.refMid): PricedQuote {
  const { asset, sqrtPriceX96 } = sample;
  const amountOutRaw = amountInRaw > 0n ? replayQuote(side, amountInRaw, sqrtPriceX96, REPLAY_LIQUIDITY[asset]) : 0n;
  return {
    amountInRaw, amountOutRaw,
    edgeBps: edgeBps(side, effectivePrice(asset, side, amountInRaw, amountOutRaw), benchmark),
  };
}

function weightedEdge(quotes: readonly Pick<PricedQuote, "amountInRaw" | "edgeBps">[]): number | null {
  let weighted = 0;
  let weight = 0;
  for (const quote of quotes) {
    if (quote.edgeBps === null) return null;
    weighted += quote.edgeBps * Number(quote.amountInRaw);
    weight += Number(quote.amountInRaw);
  }
  return weight > 0 ? weighted / weight : null;
}

function hourlyBenchmark(
  window: readonly HistoricalSample[], side: OrderSide, amountInRaw: bigint, deadlineMs: number,
): PricedQuote | null {
  const startMs = window[0].timestampMs;
  const parts = BigInt(Math.ceil((deadlineMs - startMs) / HOUR_MS));
  const clipRaw = amountInRaw / parts;
  const remainderRaw = amountInRaw % parts;
  const quotes: PricedQuote[] = [];
  let sampleIndex = 0;
  for (let index = 0; index < Number(parts); index++) {
    const slotStart = startMs + index * HOUR_MS;
    const slotEnd = Math.min(slotStart + HOUR_MS, deadlineMs);
    const input = clipRaw + (BigInt(index) < remainderRaw ? 1n : 0n);
    if (input === 0n) break;
    while (sampleIndex < window.length && window[sampleIndex].timestampMs < slotStart) sampleIndex++;
    const sample = window[sampleIndex];
    if (!sample || sample.timestampMs >= slotEnd) return null;
    const quote = quoteAt(sample, side, input);
    if (quote.amountOutRaw === 0n) return null;
    quotes.push(quote);
  }
  return {
    amountInRaw,
    amountOutRaw: quotes.reduce((sum, quote) => sum + quote.amountOutRaw, 0n),
    edgeBps: weightedEdge(quotes),
  };
}

async function simulateSmartOrder(
  window: readonly HistoricalSample[], side: OrderSide, sizeUsdtRaw: bigint, settings: SmartReplaySettings,
) {
  const arrival = window[0];
  const { asset, timestampMs, poolMid } = arrival;
  const amountInRaw = side === "buy" ? sizeUsdtRaw : assetAmountAtPrice(asset, sizeUsdtRaw, poolMid);
  if (amountInRaw === 0n) return null;
  const deadlineMs = timestampMs + settings.horizonMs;
  let order = createSmartOrder({
    id: `${asset}-${side}-${timestampMs}`, asset, side, amountInRaw, createdAtMs: timestampMs, deadlineMs,
    targetEdgeBps: settings.targetEdgeBps, worstEdgeBps: settings.worstEdgeBps,
    urgencyStartFraction: settings.urgencyStartFraction, forceCompleteAtDeadline: settings.forceCompleteAtDeadline,
  });

  for (const sample of window) {
    const quotes = createReplayQuoteProvider({ [asset]: { sqrtPriceX96: sample.sqrtPriceX96 } });
    const decision = await decide(order, sample, quotes, HISTORICAL_CONTEXT);
    order = applyDecision(order, decision);
    if (decision.action === "trade") {
      order = applyFill(order, {
        orderId: order.id, timestampMs: sample.timestampMs, block: sample.block,
        amountInRaw: decision.amountInRaw, amountOutRaw: decision.expectedOutRaw,
        effectivePrice: effectivePrice(asset, side, decision.amountInRaw, decision.expectedOutRaw)!,
        edgeBps: decision.edgeBps!, refPriceAtDecision: sample.refMid!,
      });
    }
    if (order.status !== "active") break;
  }

  const immediate = quoteAt(arrival, side, amountInRaw);
  const hourly = hourlyBenchmark(window, side, amountInRaw, deadlineMs);
  const report = buildExecutionReport({
    order, fills: order.fills, arrivalReference: arrival.refMid, immediateQuote: immediate,
    referenceSeries: window, hourlyEqualClips: hourly,
  });
  const lastFill = order.fills.at(-1);
  return {
    complete: order.status === "completed",
    fillCount: report.fillCount,
    agentEdgeBps: weightedEdge(order.fills),
    savingsBps: report.savingsBps.immediate,
    immediateEdgeBps: immediate.edgeBps,
    hourlyEdgeBps: hourly?.edgeBps ?? null,
    completionMs: order.status === "completed" && lastFill ? lastFill.timestampMs - timestampMs : null,
  };
}

export async function replaySmartOrders(
  asset: Asset, side: OrderSide, samples: readonly HistoricalSample[], settings: SmartReplaySettings,
): Promise<SmartReplaySummary> {
  const results: NonNullable<Awaited<ReturnType<typeof simulateSmartOrder>>>[] = [];
  const firstTimestampMs = samples[0]?.timestampMs ?? 0;
  const lastTimestampMs = samples.at(-1)?.timestampMs ?? 0;
  const sizeUsdtRaw = usdtToRaw(settings.sizeUsdt);
  let nextStartMs = firstTimestampMs;
  let orderCount = 0;
  for (const [index, sample] of samples.entries()) {
    if (sample.timestampMs < nextStartMs) continue;
    const deadlineMs = sample.timestampMs + settings.horizonMs;
    if (deadlineMs > lastTimestampMs) break;
    const slot = Math.floor((sample.timestampMs - firstTimestampMs) / settings.everyMs);
    nextStartMs = firstTimestampMs + (slot + 1) * settings.everyMs;
    let end = index + 1;
    while (samples[end].timestampMs < deadlineMs) end++;
    const result = await simulateSmartOrder(samples.slice(index, end + 1), side, sizeUsdtRaw, settings);
    if (result) results.push(result);
    orderCount++;
  }

  const completeOrders = results.filter(({ complete }) => complete).length;
  const filledOrders = results.filter(({ fillCount }) => fillCount > 0).length;
  const agentEdges = observed(results.map(({ agentEdgeBps }) => agentEdgeBps));
  return {
    asset, side, orderCount, filledOrders, completeOrders,
    completionRate: orderCount ? completeOrders / orderCount : null,
    fillCount: results.reduce((sum, { fillCount }) => sum + fillCount, 0),
    meanEdgeBps: mean(agentEdges), medianEdgeBps: median(agentEdges),
    meanSavingsVsImmediateBps: mean(observed(results.map(({ savingsBps }) => savingsBps))),
    medianTimeToCompleteMs: median(observed(results.map(({ completionMs }) => completionMs))),
    immediateMeanEdgeBps: mean(observed(results.map(({ immediateEdgeBps }) => immediateEdgeBps))),
    hourlyMeanEdgeBps: mean(observed(results.map(({ hourlyEdgeBps }) => hourlyEdgeBps))),
  };
}

export function replayStopLoss(asset: Asset, samples: readonly HistoricalSample[]): StopReplaySummary {
  const { chainSampleIntervalMs, stopLookaheadMs, stopDropBps, stopCatchupBps } = REPLAY_DEFAULTS;
  let lastEventMs = -Infinity;
  const lagAware: number[] = [];
  const poolTriggered: number[] = [];
  const oneHourSamples = HOUR_MS / chainSampleIntervalMs;
  for (let index = oneHourSamples; index < samples.length; index++) {
    const trigger = samples[index];
    const cutoffMs = trigger.timestampMs + stopLookaheadMs;
    if (trigger.timestampMs - lastEventMs < stopLookaheadMs) continue;
    const previous = samples[index - oneHourSamples];
    if (trigger.timestampMs - previous.timestampMs !== HOUR_MS || trigger.refMid === null) continue;
    const drop = edgeBps("sell", trigger.refMid, previous.refMid);
    if (drop === null || drop >= stopDropBps) continue;

    const amountInRaw = assetAmountAtPrice(asset, STOP_SIZE_USDT_RAW, trigger.poolMid);
    const lagAwareEdge = quoteAt(trigger, "sell", amountInRaw, trigger.refMid).edgeBps;
    for (let later = index + 1; later < samples.length; later++) {
      const sample = samples[later];
      const gap = edgeBps("sell", sample.poolMid, sample.refMid);
      if (sample.timestampMs < cutoffMs && (gap === null || Math.abs(gap) >= stopCatchupBps)) continue;
      const poolTriggeredEdge = quoteAt(sample, "sell", amountInRaw, trigger.refMid).edgeBps;
      if (lagAwareEdge !== null && poolTriggeredEdge !== null) {
        lagAware.push(lagAwareEdge);
        poolTriggered.push(poolTriggeredEdge);
        lastEventMs = trigger.timestampMs;
      }
      break;
    }
  }
  return {
    asset, eventCount: lagAware.length, lagAwareMeanBps: mean(lagAware),
    poolTriggeredMeanBps: mean(poolTriggered), exchangeMeanBps: lagAware.length ? 0 : null,
  };
}
