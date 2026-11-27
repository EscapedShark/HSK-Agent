import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ASSETS } from '../config.ts';
import type { Asset } from '../config.ts';
import { assetAmountAtPrice, maxPremiumWorstEdgeBps, positivePrice, usdtToRaw } from '../orders/amounts.ts';
import {
  CONDITIONAL_ORDER_DEFAULTS, DCA_PLAN_DEFAULTS, SMART_ORDER_DEFAULTS, STOP_ORDER_DEFAULTS, TRAILING_STOP_LIMITS,
} from '../orders/config.ts';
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

export const ORDER_KINDS = ['smart', 'stop', 'dca', 'take_profit', 'buy_dip', 'trailing_stop'] as const;
export type OrderKind = typeof ORDER_KINDS[number];
const SELL_ONLY: readonly OrderKind[] = ['stop', 'take_profit', 'trailing_stop'];
const BUY_ONLY: readonly OrderKind[] = ['dca', 'buy_dip'];

function parseInput(body: Record<string, unknown>) {
  const { side } = body;
  const kind = (body.kind ?? 'smart') as OrderKind;
  if (!ORDER_KINDS.includes(kind)) throw new RequestError(400, 'unknown order kind');
  if (side !== 'buy' && side !== 'sell') throw new RequestError(400, 'side must be buy or sell');
  if (SELL_ONLY.includes(kind) && side !== 'sell') throw new RequestError(400, `${kind} orders must sell`);
  if (BUY_ONLY.includes(kind) && side !== 'buy') throw new RequestError(400, `${kind} orders must buy`);
  const stopLike = kind === 'stop' || kind === 'trailing_stop';
  const conditional = kind === 'take_profit' || kind === 'buy_dip';
  const asset = parseAsset(body.asset);
  const amountUsdt = numberInRange(body.amountUsdt, 'amountUsdt', SMART_ORDER_DEFAULTS.clipMinUsdt, 100_000);
  const defaultHours = (stopLike ? STOP_ORDER_DEFAULTS.urgentWindowMs : kind === 'dca' ? DCA_PLAN_DEFAULTS.windowMs
    : conditional ? CONDITIONAL_ORDER_DEFAULTS.windowMs : SMART_ORDER_DEFAULTS.durationMs) / HOUR_MS;
  const maxHours = stopLike ? defaultHours : kind === 'dca' ? DCA_PLAN_DEFAULTS.periodMs / HOUR_MS : 168;
  const deadlineHours = numberInRange(body.deadlineHours === undefined ? defaultHours : body.deadlineHours,
    'deadlineHours', 0.25, maxHours);
  const defaultWorst = stopLike ? -STOP_ORDER_DEFAULTS.maxDiscountBps : SMART_ORDER_DEFAULTS.worstEdgeBps;
  const maxPremiumPct = body.maxPremiumPct === undefined ? undefined
    : numberInRange(body.maxPremiumPct, 'maxPremiumPct', 0, 100 / 9);
  const worst = maxPremiumPct === undefined ? (body.worstEdgeBps === undefined ? defaultWorst : body.worstEdgeBps)
    : maxPremiumWorstEdgeBps(side, maxPremiumPct);
  const worstEdgeBps = numberInRange(worst, 'worstEdgeBps', -1000, 0);
  if (body.worstEdgeBps !== undefined && body.worstEdgeBps !== worstEdgeBps) {
    throw new RequestError(400, 'worstEdgeBps and maxPremiumPct disagree');
  }
  const defaultTarget = stopLike ? worstEdgeBps : SMART_ORDER_DEFAULTS.targetEdgeBps;
  const targetEdgeBps = numberInRange(body.targetEdgeBps === undefined ? defaultTarget : body.targetEdgeBps,
    'targetEdgeBps', stopLike ? worstEdgeBps : 0, stopLike ? worstEdgeBps : 1000);
  if (!Number.isInteger(targetEdgeBps) || !Number.isInteger(worstEdgeBps)) {
    throw new RequestError(400, 'edges must be whole basis points');
  }
  const forceCompleteAtDeadline = body.forceCompleteAtDeadline === undefined
    ? SMART_ORDER_DEFAULTS.forceCompleteAtDeadline : body.forceCompleteAtDeadline;
  if (typeof forceCompleteAtDeadline !== 'boolean' || (stopLike && forceCompleteAtDeadline)) {
    throw new RequestError(400, 'forceCompleteAtDeadline must be a boolean and is not available for stop orders');
  }
  const triggerRefPrice = kind === 'stop' || conditional
    ? numberInRange(body.triggerRefPrice, 'triggerRefPrice', 0.00000001, 1_000_000_000) : undefined;
  const trailingBps = kind === 'trailing_stop'
    ? Math.round(numberInRange(body.trailingPct, 'trailingPct', TRAILING_STOP_LIMITS.minBps / 100, TRAILING_STOP_LIMITS.maxBps / 100) * 100)
    : undefined;
  const validHours = conditional ? numberInRange(body.validHours === undefined ? CONDITIONAL_ORDER_DEFAULTS.validForMs / HOUR_MS
    : body.validHours, 'validHours', 1, CONDITIONAL_ORDER_DEFAULTS.maxValidForMs / HOUR_MS) : undefined;
  return { kind, side, asset, amountUsdt, deadlineHours, targetEdgeBps, worstEdgeBps,
    ...(maxPremiumPct === undefined ? {} : { maxPremiumPct }),
    triggerRefPrice, forceCompleteAtDeadline, trailingBps, validHours } as const;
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
  const price = reference(input.asset);
  if (input.side === 'sell') {
    if (!positivePrice(price)) throw new RequestError(409, 'a recent reliable exchange reference is required for a sell draft');
    amountInRaw = assetAmountAtPrice(input.asset, amountInRaw, price);
    if (amountInRaw === 0n) throw new RequestError(400, 'amount rounds down to zero in asset units');
  }
  // A take-profit above the market or a dip-buy below it; otherwise a plain smart order is the right tool.
  if (positivePrice(price) && input.triggerRefPrice !== undefined) {
    if (input.kind === 'take_profit' && input.triggerRefPrice <= price) {
      throw new RequestError(400, `take-profit price must be above the current exchange price ${price}`);
    }
    if (input.kind === 'buy_dip' && input.triggerRefPrice >= price) {
      throw new RequestError(400, `buy-the-dip price must be below the current exchange price ${price}`);
    }
  }
  if (input.kind === 'trailing_stop' && !positivePrice(price)) {
    throw new RequestError(409, 'a recent reliable exchange reference is required for a trailing stop');
  }
  const estimate = await waitForEdge(logDir, input.asset, input.side, input.targetEdgeBps,
    Math.round(input.deadlineHours * HOUR_MS), Math.min(input.amountUsdt, SMART_ORDER_DEFAULTS.clipMaxUsdt), now());
  const createdAtMs = now();
  const source = body.source;
  return { id: randomUUID(), ...input, amountInRaw, createdAtMs, expiresAtMs: createdAtMs + DRAFT_TTL_MS,
    ...(source === 'chat' || source === 'mcp' || source === 'dashboard' ? { source } : {}),
    referenceAtDraft: positivePrice(price) ? price : null,
    ...(input.trailingBps === undefined ? {} : { initialStopPrice: price! * (1 - input.trailingBps / 10_000) }),
    urgencyStartFraction: SMART_ORDER_DEFAULTS.urgencyStartFraction,
    clipMaxUsdt: SMART_ORDER_DEFAULTS.clipMaxUsdt, clipMinUsdt: SMART_ORDER_DEFAULTS.clipMinUsdt,
    estimateWait: estimate };
}

export type OrderDraft = Awaited<ReturnType<typeof createDraft>>;
