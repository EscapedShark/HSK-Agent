import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ASSETS } from '../config.ts';
import type { Asset } from '../config.ts';
import { assetAmountAtPrice, positivePrice, usdtToRaw } from '../orders/amounts.ts';
import { DCA_PLAN_DEFAULTS, SMART_ORDER_DEFAULTS, STOP_ORDER_DEFAULTS } from '../orders/config.ts';
import type { OrderSide } from '../orders/types.ts';
import { estimateWait } from '../stats/estimateWait.ts';
import { loadMonitorEdges, loadResearchEdges } from '../stats/loaders.ts';
import { RequestError } from './request.ts';

export const HOUR_MS = 3_600_000;
const DRAFT_TTL_MS = 15 * 60_000;
const WAIT_LOG_DAYS = 7;

export function parseAsset(value: unknown): Asset {
  if (!ASSETS.includes(value as Asset)) throw new RequestError(400, 'unknown asset');
  return value as Asset;
}

export function numberInRange(value: unknown, label: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RequestError(400, `${label} must be a number from ${minimum} to ${maximum}`);
  }
  return value;
}

function parseInput(body: Record<string, unknown>) {
  const { kind = 'smart', side } = body;
  if (kind !== 'smart' && kind !== 'stop' && kind !== 'dca') throw new RequestError(400, 'unknown order kind');
  if (side !== 'buy' && side !== 'sell') throw new RequestError(400, 'side must be buy or sell');
  if (kind === 'stop' && side !== 'sell') throw new RequestError(400, 'stop orders must sell');
  if (kind === 'dca' && side !== 'buy') throw new RequestError(400, 'DCA plans must buy');
  const asset = parseAsset(body.asset);
  const amountUsdt = numberInRange(body.amountUsdt, 'amountUsdt', SMART_ORDER_DEFAULTS.clipMinUsdt, 100_000);
  const defaultHours = (kind === 'stop' ? STOP_ORDER_DEFAULTS.urgentWindowMs
    : kind === 'dca' ? DCA_PLAN_DEFAULTS.windowMs : SMART_ORDER_DEFAULTS.durationMs) / HOUR_MS;
  const maxHours = kind === 'stop' ? defaultHours : kind === 'dca' ? DCA_PLAN_DEFAULTS.periodMs / HOUR_MS : 168;
  const deadlineHours = numberInRange(body.deadlineHours === undefined ? defaultHours : body.deadlineHours,
    'deadlineHours', 0.25, maxHours);
  const defaultWorst = kind === 'stop' ? -STOP_ORDER_DEFAULTS.maxDiscountBps : SMART_ORDER_DEFAULTS.worstEdgeBps;
  const worstEdgeBps = numberInRange(body.worstEdgeBps === undefined ? defaultWorst : body.worstEdgeBps,
    'worstEdgeBps', -1000, 0);
  const defaultTarget = kind === 'stop' ? worstEdgeBps : SMART_ORDER_DEFAULTS.targetEdgeBps;
  const targetEdgeBps = numberInRange(body.targetEdgeBps === undefined ? defaultTarget : body.targetEdgeBps,
    'targetEdgeBps', kind === 'stop' ? worstEdgeBps : 0, kind === 'stop' ? worstEdgeBps : 1000);
  if (!Number.isInteger(targetEdgeBps) || !Number.isInteger(worstEdgeBps)) {
    throw new RequestError(400, 'edges must be whole basis points');
  }
  const forceCompleteAtDeadline = body.forceCompleteAtDeadline === undefined
    ? SMART_ORDER_DEFAULTS.forceCompleteAtDeadline : body.forceCompleteAtDeadline;
  if (typeof forceCompleteAtDeadline !== 'boolean' || (kind === 'stop' && forceCompleteAtDeadline)) {
    throw new RequestError(400, 'forceCompleteAtDeadline must be a boolean and is only available for smart and DCA orders');
  }
  const triggerRefPrice = kind === 'stop'
    ? numberInRange(body.triggerRefPrice, 'triggerRefPrice', 0.00000001, 1_000_000_000) : undefined;
  return { kind, side, asset, amountUsdt, deadlineHours, targetEdgeBps, worstEdgeBps,
    triggerRefPrice, forceCompleteAtDeadline } as const;
}

async function waitForEdge(logDir: string, asset: Asset, side: OrderSide, threshold: number,
  horizon: number, sizeUsdt: number, nowMs: number) {
  const entries = await readdir(logDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const cutoffMs = nowMs - WAIT_LOG_DAYS * 24 * HOUR_MS;
  const firstDay = new Date(cutoffMs).toISOString().slice(0, 10);
  const lastDay = new Date(nowMs).toISOString().slice(0, 10);
  const paths = entries.filter(entry => entry.isFile() && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.name)
    && entry.name.slice(0, 10) >= firstDay && entry.name.slice(0, 10) <= lastDay)
    .map(entry => join(logDir, entry.name)).sort();
  const monitorSamples = paths.length === 0 ? [] : await loadMonitorEdges(paths, asset, sizeUsdt);
  const live = estimateWait(monitorSamples.filter(sample => sample.timestampMs >= cutoffMs && sample.timestampMs <= nowMs),
    side, threshold, horizon);
  if (live.sampleCount > 0) return { ...live, source: 'monitor' as const };
  const research = await loadResearchEdges(asset, sizeUsdt).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const fallback = estimateWait(research.filter(sample => sample.timestampMs <= nowMs), side, threshold, horizon);
  return { ...fallback, source: fallback.sampleCount > 0 ? 'research' as const : 'unavailable' as const };
}

export async function createDraft(body: Record<string, unknown>, logDir: string,
  now: () => number, reference: (asset: Asset) => number | null) {
  const input = parseInput(body);
  let amountInRaw = usdtToRaw(input.amountUsdt);
  if (input.side === 'sell') {
    const price = reference(input.asset);
    if (!positivePrice(price)) throw new RequestError(409, 'a recent reliable exchange reference is required for a sell draft');
    amountInRaw = assetAmountAtPrice(input.asset, amountInRaw, price);
    if (amountInRaw === 0n) throw new RequestError(400, 'amount rounds down to zero in asset units');
  }
  const estimate = await waitForEdge(logDir, input.asset, input.side, input.targetEdgeBps,
    Math.round(input.deadlineHours * HOUR_MS), Math.min(input.amountUsdt, SMART_ORDER_DEFAULTS.clipMaxUsdt), now());
  const createdAtMs = now();
  return { id: randomUUID(), ...input, amountInRaw, createdAtMs, expiresAtMs: createdAtMs + DRAFT_TTL_MS,
    urgencyStartFraction: SMART_ORDER_DEFAULTS.urgencyStartFraction,
    clipMaxUsdt: SMART_ORDER_DEFAULTS.clipMaxUsdt, clipMinUsdt: SMART_ORDER_DEFAULTS.clipMinUsdt,
    estimateWait: estimate };
}

export type OrderDraft = Awaited<ReturnType<typeof createDraft>>;
