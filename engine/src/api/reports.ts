import type { MonitorRecord, QuoteRecord } from '../monitor.ts';
import { positivePrice } from '../orders/amounts.ts';
import { buildExecutionReport } from '../orders/report.ts';
import type { ExecutionAmounts, ReferenceSample } from '../orders/report.ts';
import type { Order } from '../orders/types.ts';
import { HOUR_MS } from './drafts.ts';
import { streamMarketRecords } from './logs.ts';

const MAX_REFERENCE_CARRY_MS = 30_000;

export function reliableReference(record: MonitorRecord | undefined) {
  return record && !record.flags.noReference && !record.flags.unreliableReference && positivePrice(record.refMid)
    ? record.refMid : null;
}

function rawQuote(quote: QuoteRecord | null | undefined): ExecutionAmounts | null {
  if (!quote || typeof quote.amountInRaw !== 'string' || typeof quote.amountOutRaw !== 'string'
    || !/^[1-9]\d*$/.test(quote.amountInRaw) || !/^[1-9]\d*$/.test(quote.amountOutRaw)) return null;
  return { amountInRaw: BigInt(quote.amountInRaw), amountOutRaw: BigInt(quote.amountOutRaw) };
}

function scaleHourlyClips(firstPerSlot: ReadonlyMap<number, { quote: ExecutionAmounts }>,
  slotCount: number, amountInRaw: bigint): ExecutionAmounts | null {
  if (slotCount === 0) return null;
  const parts = BigInt(slotCount);
  const clipSizeRaw = amountInRaw / parts;
  const remainder = amountInRaw % parts;
  let amountOutRaw = 0n;
  for (let slot = 0; slot < slotCount; slot++) {
    const input = clipSizeRaw + (BigInt(slot) < remainder ? 1n : 0n);
    if (input === 0n) break;
    const sample = firstPerSlot.get(slot);
    if (!sample) return null;
    amountOutRaw += input * sample.quote.amountOutRaw / sample.quote.amountInRaw;
  }
  return amountOutRaw > 0n ? { amountInRaw, amountOutRaw } : null;
}

export async function readOrderReport(order: Order, logDir: string, nowMs: number, metadata?: {
  arrivalReference: number | null;
  immediateQuote: ExecutionAmounts | null;
  endedAtMs?: number;
}) {
  const startMs = order.kind === 'smart' ? order.createdAtMs : order.triggeredAtMs ?? order.createdAtMs;
  const deadlineMs = order.kind === 'smart' ? order.deadlineMs
    : order.triggeredAtMs === undefined ? startMs : startMs + order.urgentWindowMs;
  const windowEndMs = Math.max(startMs, metadata?.endedAtMs ?? Math.min(nowMs, deadlineMs));
  const slotCount = Math.ceil((windowEndMs - startMs) / HOUR_MS);
  const samples: ReferenceSample[] = [];
  const firstPerSlot = new Map<number, { timestampMs: number; quote: ExecutionAmounts }>();
  for await (const { record, timestampMs } of streamMarketRecords(logDir, order.asset, startMs, windowEndMs - 1)) {
    samples.push({ timestampMs, refMid: reliableReference(record) });
    const slot = Math.floor((timestampMs - startMs) / HOUR_MS);
    if ((firstPerSlot.get(slot)?.timestampMs ?? Infinity) <= timestampMs) continue;
    const quote = rawQuote(record.quotes[0]?.[order.side]);
    if (quote) firstPerSlot.set(slot, { timestampMs, quote });
  }

  const referenceSeries: ReferenceSample[] = [];
  let previousMs = startMs;
  for (const sample of samples.sort((a, b) => a.timestampMs - b.timestampMs)) {
    if (sample.timestampMs - previousMs > MAX_REFERENCE_CARRY_MS) {
      referenceSeries.push({ timestampMs: previousMs + MAX_REFERENCE_CARRY_MS, refMid: null });
    }
    referenceSeries.push(sample);
    previousMs = sample.timestampMs;
  }
  if (windowEndMs - previousMs > MAX_REFERENCE_CARRY_MS) {
    referenceSeries.push({ timestampMs: previousMs + MAX_REFERENCE_CARRY_MS, refMid: null });
  }

  return buildExecutionReport({
    order, fills: order.fills, arrivalReference: metadata?.arrivalReference ?? null,
    immediateQuote: metadata?.immediateQuote ?? null, referenceSeries, windowEndMs,
    hourlyEqualClips: scaleHourlyClips(firstPerSlot, slotCount, order.amountInRaw),
  });
}
