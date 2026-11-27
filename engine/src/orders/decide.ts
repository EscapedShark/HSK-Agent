import type { Asset } from '../config.ts';
import {
  BPS_SCALE, clipAmountRaw, clipNotionalUsdt, edgeBps, effectivePrice, maxPremiumWorstEdgeBps, positivePrice,
  thresholdOutputRaw, usdtToRaw,
} from './amounts.ts';
import {
  DCA_PLAN_DEFAULTS, DECISION_DEFAULTS, SMART_ORDER_DEFAULTS, STOP_ORDER_DEFAULTS, TRAILING_STOP_LIMITS,
} from './config.ts';
import type { QuoteProvider } from './quotes.ts';
import type {
  ConditionTrigger, DcaPlan, Decision, DecisionContext, Fill, Order, OrderSide, ReasonCode, SmartOrder,
  SmartOrderSettings, Snapshot, StopOrder,
} from './types.ts';

interface NewOrder {
  readonly id: string;
  readonly asset: Asset;
  readonly amountInRaw: bigint;
  readonly createdAtMs: number;
}

type NewSmartOrder = NewOrder & Partial<SmartOrderSettings> & {
  readonly side: OrderSide;
  readonly deadlineMs?: number;
  readonly trigger?: ConditionTrigger;
};

type NewStopOrder = NewOrder & Pick<StopOrder, 'triggerRefPrice'> &
  Partial<Pick<StopOrder, 'clipMinUsdt' | 'clipMaxUsdt' | 'maxDiscountBps' | 'urgentWindowMs' | 'trailingBps' | 'peakRefPrice'>>;

type NewDcaPlan = Pick<DcaPlan, 'id' | 'asset' | 'usdtPerPeriodRaw' | 'nextRunMs'> &
  Partial<Pick<DcaPlan, 'periodMs' | 'windowMs' | 'childDefaults'>>;

function validTimestamp(timestampMs: number): boolean {
  return Number.isSafeInteger(timestampMs) && timestampMs >= 0;
}

function initialState(order: NewOrder, clipMinUsdt: number, clipMaxUsdt: number) {
  const { id, asset, amountInRaw, createdAtMs } = order;
  if (id.trim() === '' || amountInRaw <= 0n || !validTimestamp(createdAtMs)) {
    throw new RangeError('An order needs an ID, a positive input amount and a valid creation time.');
  }
  if (!positivePrice(clipMinUsdt) || !positivePrice(clipMaxUsdt) || clipMinUsdt > clipMaxUsdt) {
    throw new RangeError('Clip bounds must be positive with the minimum no greater than the maximum.');
  }
  return { id, asset, amountInRaw, createdAtMs, clipMinUsdt, clipMaxUsdt,
    status: 'active' as const, filledInRaw: 0n, filledOutRaw: 0n, fills: [] as Fill[] };
}

export function createSmartOrder(args: NewSmartOrder): SmartOrder {
  const defaults = SMART_ORDER_DEFAULTS;
  const { trigger } = args;
  if (trigger !== undefined) {
    const expected = trigger.kind === 'take_profit' ? { side: 'sell', direction: 'above' } : { side: 'buy', direction: 'below' };
    if (args.side !== expected.side || trigger.direction !== expected.direction || !positivePrice(trigger.refPrice)
      || !validTimestamp(trigger.windowMs) || trigger.windowMs === 0 || !validTimestamp(trigger.expiresAtMs)
      || trigger.expiresAtMs <= args.createdAtMs) {
      throw new RangeError('Invalid conditional trigger: take-profit sells above a price, buy-the-dip buys below one.');
    }
  }
  const {
    side, maxPremiumPct, targetEdgeBps = defaults.targetEdgeBps,
    worstEdgeBps = defaults.worstEdgeBps, urgencyStartFraction = defaults.urgencyStartFraction,
    clipMinUsdt = defaults.clipMinUsdt, clipMaxUsdt = defaults.clipMaxUsdt,
    forceCompleteAtDeadline = defaults.forceCompleteAtDeadline,
  } = args;
  // Until the condition triggers, the deadline is the condition's expiry; the trigger then sets a fresh window.
  const deadlineMs = trigger?.expiresAtMs ?? args.deadlineMs ?? args.createdAtMs + defaults.durationMs;
  if (maxPremiumPct !== undefined && (!Number.isFinite(maxPremiumPct) || maxPremiumPct < 0 ||
    side !== 'buy' || maxPremiumWorstEdgeBps(side, maxPremiumPct) !== worstEdgeBps)) {
    throw new RangeError('Invalid buy premium or inconsistent worst edge.');
  }
  if (!validTimestamp(deadlineMs) || deadlineMs <= args.createdAtMs ||
    !Number.isFinite(targetEdgeBps) || !Number.isFinite(worstEdgeBps) || worstEdgeBps <= -Number(BPS_SCALE) ||
    targetEdgeBps < worstEdgeBps || !(urgencyStartFraction >= 0 && urgencyStartFraction <= 1)) {
    throw new RangeError('Invalid deadline, execution edge bounds or urgency fraction.');
  }
  return { ...initialState(args, clipMinUsdt, clipMaxUsdt), kind: 'smart', side, deadlineMs,
    targetEdgeBps, worstEdgeBps, urgencyStartFraction, forceCompleteAtDeadline,
    ...(maxPremiumPct === undefined ? {} : { maxPremiumPct }), ...(trigger ? { trigger: { ...trigger } } : {}) };
}

export function createStopOrder(args: NewStopOrder): StopOrder {
  const defaults = STOP_ORDER_DEFAULTS;
  const {
    maxDiscountBps = defaults.maxDiscountBps, urgentWindowMs = defaults.urgentWindowMs,
    clipMinUsdt = defaults.clipMinUsdt, clipMaxUsdt = defaults.clipMaxUsdt, trailingBps, peakRefPrice,
  } = args;
  if (trailingBps !== undefined && (!Number.isInteger(trailingBps) || trailingBps < TRAILING_STOP_LIMITS.minBps
    || trailingBps > TRAILING_STOP_LIMITS.maxBps || !positivePrice(peakRefPrice))) {
    throw new RangeError('A trailing stop needs a whole-bps distance in range and a positive peak price.');
  }
  // A trailing stop's trigger always follows its peak.
  const triggerRefPrice = trailingBps === undefined ? args.triggerRefPrice : peakRefPrice! * (1 - trailingBps / 10_000);
  if (!positivePrice(triggerRefPrice) || !validTimestamp(urgentWindowMs) || urgentWindowMs === 0 ||
    !(maxDiscountBps >= 0 && maxDiscountBps < Number(BPS_SCALE))) {
    throw new RangeError('Invalid stop trigger, discount or urgent window.');
  }
  return { ...initialState(args, clipMinUsdt, clipMaxUsdt), kind: 'stop', side: 'sell',
    triggerRefPrice, maxDiscountBps, urgentWindowMs, ...(trailingBps === undefined ? {} : { trailingBps, peakRefPrice }) };
}

export function createDcaPlan(args: NewDcaPlan): DcaPlan {
  const { periodMs = DCA_PLAN_DEFAULTS.periodMs, windowMs = DCA_PLAN_DEFAULTS.windowMs, childDefaults = {} } = args;
  if (args.usdtPerPeriodRaw <= 0n || !validTimestamp(args.nextRunMs) ||
    !validTimestamp(periodMs) || !validTimestamp(windowMs) || periodMs === 0 || windowMs === 0) {
    throw new RangeError('A DCA plan needs a positive amount, period and window, with a valid next run time.');
  }
  return { ...args, kind: 'dca', periodMs, windowMs, childDefaults: { ...childDefaults } };
}

export function thresholdBps(order: SmartOrder, nowMs: number): number {
  if (nowMs >= order.deadlineMs) return order.worstEdgeBps;
  // A triggered conditional order relaxes from its trigger time, not from when it was placed.
  const startMs = order.triggeredAtMs ?? order.createdAtMs;
  const urgencyStart = startMs + order.urgencyStartFraction * (order.deadlineMs - startMs);
  if (nowMs <= urgencyStart) return order.targetEdgeBps;
  const progress = (nowMs - urgencyStart) / (order.deadlineMs - urgencyStart);
  return order.targetEdgeBps + (order.worstEdgeBps - order.targetEdgeBps) * progress;
}

export interface CandidateCaps {
  readonly poolMid?: number;
  readonly contractCapUsdt?: number;
  readonly contractCapInRaw?: bigint;
  readonly dailyRemainingUsdt?: number;
}

function candidateAmounts(order: Order, caps: CandidateCaps): bigint[] {
  const poolMid = caps.poolMid ?? 0;
  if (order.side === 'sell' && !positivePrice(poolMid)) return [];
  const minRaw = clipAmountRaw(order.asset, order.side, order.clipMinUsdt, poolMid, true);
  const maxUsdt = Math.min(order.clipMaxUsdt, caps.contractCapUsdt ?? order.clipMaxUsdt,
    caps.dailyRemainingUsdt ?? order.clipMaxUsdt);
  if (!positivePrice(maxUsdt)) return [];
  const maxPricedRaw = clipAmountRaw(order.asset, order.side, maxUsdt, poolMid);
  let maxRaw = order.amountInRaw - order.filledInRaw;
  if (maxPricedRaw < maxRaw) maxRaw = maxPricedRaw;
  if (caps.contractCapInRaw !== undefined && caps.contractCapInRaw < maxRaw) maxRaw = caps.contractCapInRaw;
  if (maxRaw < minRaw) return [];
  return [...new Set([maxRaw, maxRaw * 60n / 100n, maxRaw * 35n / 100n, minRaw])].filter(amount => amount >= minRaw);
}

export function candidateSizes(order: Order, caps: CandidateCaps = {}): number[] {
  const notionals = candidateAmounts(order, caps).map(amount => clipNotionalUsdt(order.asset, order.side, amount, caps.poolMid ?? 0));
  return [...new Set(notionals)];
}

function noTrade(action: Exclude<Decision['action'], 'trade'>, reasonCode: ReasonCode, reasonText: string,
  threshold: number, edge: number | null = null): Decision {
  return { action, amountInRaw: 0n, minAmountOutRaw: 0n, expectedOutRaw: 0n, edgeBps: edge,
    thresholdBps: threshold, reasonCode, reasonText };
}

export async function decide(order: Order, snapshot: Snapshot, quotes: QuoteProvider, ctx: DecisionContext): Promise<Decision> {
  const { timestampMs: nowMs, block, refMid, poolMid, prevPoolMid } = snapshot;
  const threshold = order.kind === 'smart' ? thresholdBps(order, nowMs) : -order.maxDiscountBps;
  const result = (action: Exclude<Decision['action'], 'trade'>, code: ReasonCode, message: string,
    edge: number | null = null) => noTrade(action, code, message, threshold, edge);

  if (order.status !== 'active') return result('wait', 'ORDER_INACTIVE', `This order is ${order.status}.`);
  if (order.filledInRaw >= order.amountInRaw) return result('complete', 'ORDER_FILLED', 'The entire input amount has filled.');
  if (order.asset !== snapshot.asset) return result('wait', 'SNAPSHOT_ASSET_MISMATCH', 'This market sample belongs to another asset.');
  if (nowMs < order.createdAtMs) return result('wait', 'ORDER_NOT_STARTED', 'This sample precedes the order creation time.');

  // Conditional smart orders (take-profit, buy-the-dip) wait for the exchange reference to reach their price.
  if (order.kind === 'smart' && order.trigger && order.triggeredAtMs === undefined) {
    const { trigger } = order;
    if (nowMs >= trigger.expiresAtMs) return result('expire', 'TRIGGER_EXPIRED', 'The condition expired before the exchange reached its price.');
    if (!positivePrice(refMid)) return result('wait', 'REFERENCE_MISSING', 'A valid exchange reference is unavailable.');
    if (!snapshot.referenceReliable) return result('wait', 'REFERENCE_UNRELIABLE', 'The exchange reference is flagged as unreliable.');
    const reached = trigger.direction === 'above' ? refMid >= trigger.refPrice : refMid <= trigger.refPrice;
    if (!reached) {
      return result('wait', 'TRIGGER_NOT_REACHED', `The exchange reference has not reached ${trigger.refPrice} yet.`);
    }
    return { ...result('trigger', 'CONDITION_TRIGGERED',
      'The exchange reached the condition price. The order now runs as a smart order and waits for the lagging pool.'),
    triggeredAtMs: nowMs };
  }

  const finalAttempt = order.kind === 'smart' && nowMs >= order.deadlineMs;
  if (finalAttempt) {
    if (!order.forceCompleteAtDeadline) return result('expire', 'DEADLINE_EXPIRED', 'The order reached its deadline.');
    if (order.deadlineAttemptedAtMs !== undefined) {
      return result('expire', 'DEADLINE_ATTEMPT_USED', 'The one permitted deadline attempt was used.');
    }
  }
  if (order.kind === 'stop' && order.triggeredAtMs !== undefined && nowMs >= order.triggeredAtMs + order.urgentWindowMs) {
    return result('expire', 'STOP_WINDOW_EXPIRED', 'The urgent sell window for capturing a possible pool lag has ended.');
  }
  const pause = (code: ReasonCode, message: string, edge: number | null = null) => finalAttempt
    ? result('expire', code, `${message} The order reached its deadline and its remainder expired.`, edge)
    : result('wait', code, message, edge);

  if (!positivePrice(refMid)) return pause('REFERENCE_MISSING', 'A valid exchange reference is unavailable.');
  if (!snapshot.referenceReliable) return pause('REFERENCE_UNRELIABLE', 'The exchange reference is flagged as unreliable.');
  if (order.kind === 'stop' && order.triggeredAtMs === undefined) {
    if (order.trailingBps !== undefined) {
      // The trigger trails the highest reference seen; a new peak is saved even while waiting.
      const peak = Math.max(order.peakRefPrice ?? refMid, refMid);
      const trailingTrigger = peak * (1 - order.trailingBps / 10_000);
      if (refMid > trailingTrigger) {
        return { ...result('wait', 'STOP_NOT_TRIGGERED', `The exchange reference is above the trailing stop at ${trailingTrigger}.`),
          ...(peak > (order.peakRefPrice ?? 0) ? { peakRefPrice: peak } : {}) };
      }
    } else if (refMid > order.triggerRefPrice) {
      return result('wait', 'STOP_NOT_TRIGGERED', 'The exchange reference is still above the stop price.');
    }
    return { ...result('trigger', 'STOP_TRIGGERED',
      'The exchange reference reached the stop price. The pool may lag the exchange, so the urgent sell window starts now.'),
    triggeredAtMs: nowMs };
  }

  if (!positivePrice(poolMid)) return pause('POOL_MISSING', 'A valid pool mid is unavailable.');
  const poolJump = edgeBps('sell', poolMid, prevPoolMid);
  if (poolJump !== null && Math.abs(poolJump) - DECISION_DEFAULTS.maxPoolJumpBps > 1e-9) {
    return pause('POOL_JUMP', `The pool mid moved more than ${DECISION_DEFAULTS.maxPoolJumpBps} bps since the previous sample.`);
  }
  if (ctx.enginePaused) return pause('ENGINE_PAUSED', 'The engine is paused.');
  if (ctx.contractPaused) return pause('CONTRACT_PAUSED', 'The execution contract is paused.');
  if (!ctx.risk.allowed) return pause('RISK_BLOCKED', `Risk checks blocked the trade${ctx.risk.reasons.length ? ` (${ctx.risk.reasons.join(', ')})` : ''}.`);
  if (!ctx.operatorGasOk) return pause('GAS_LOW', `The operator gas balance is below ${DECISION_DEFAULTS.minOperatorGasHsk} HSK.`);
  const lastFill = order.fills.at(-1);
  const lastFillAtMs = Math.max(lastFill?.timestampMs ?? -Infinity, ctx.lastFillAtMs ?? -Infinity);
  if (nowMs - lastFillAtMs < DECISION_DEFAULTS.minFillIntervalMs) {
    return pause('FILL_COOLDOWN', `At least ${DECISION_DEFAULTS.minFillIntervalMs / 1000} seconds must pass between fills.`);
  }
  if (block === null) return pause('BLOCK_MISSING', 'The quote sample has no block to verify against the last fill.');
  if (block === lastFill?.block || block === ctx.lastFillBlock) {
    return pause('SAME_BLOCK', 'Wait for a new block before quoting and filling again.');
  }
  if ((ctx.dailySwapsRemaining !== undefined && !(ctx.dailySwapsRemaining >= 1)) ||
    (ctx.dailyRemainingUsdt !== undefined && !positivePrice(ctx.dailyRemainingUsdt))) {
    return pause('DAILY_LIMIT_REACHED', 'The contract has no daily swap or USDT allowance remaining.');
  }

  const candidates = candidateAmounts(order, { ...ctx, poolMid });
  if (candidates.length === 0) return pause('CLIP_UNAVAILABLE', 'The remaining amount and limits do not allow a minimum-size clip.');
  const dailyLimitRaw = ctx.dailyRemainingUsdt === undefined ? null : usdtToRaw(ctx.dailyRemainingUsdt);
  let bestEdge: number | null = null;
  let exceededDailyLimit = false;
  for (const amountInRaw of candidates) {
    let expectedOutRaw: bigint;
    try {
      expectedOutRaw = await (order.side === 'buy'
        ? quotes.quoteBuy(order.asset, amountInRaw) : quotes.quoteSell(order.asset, amountInRaw));
    } catch {
      continue;
    }
    const edge = edgeBps(order.side, effectivePrice(order.asset, order.side, amountInRaw, expectedOutRaw), refMid);
    if (edge === null) continue;
    if (order.side === 'sell' && dailyLimitRaw !== null && expectedOutRaw > dailyLimitRaw) {
      exceededDailyLimit = true;
      continue;
    }
    bestEdge = Math.max(bestEdge ?? -Infinity, edge);
    const buyPremium = order.kind === 'smart' && finalAttempt ? order.maxPremiumPct : undefined;
    const [requiredOut, requiredScale] = thresholdOutputRaw(order.asset, order.side, amountInRaw, refMid, threshold, buyPremium);
    // Compare in raw units so a quote exactly at the threshold does not fail on floating-point rounding.
    if (expectedOutRaw * requiredScale < requiredOut) continue;

    const thresholdFloor = (requiredOut + (buyPremium === undefined ? 0n : requiredScale - 1n)) / requiredScale;
    const slippageFloor = expectedOutRaw * (BPS_SCALE - BigInt(DECISION_DEFAULTS.quoteSlippageBps)) / BPS_SCALE;
    const minAmountOutRaw = thresholdFloor > slippageFloor ? thresholdFloor : slippageFloor;
    const urgentStop = order.kind === 'stop';
    const reasonCode = finalAttempt ? 'DEADLINE_EDGE_ACCEPTED' : urgentStop ? 'STOP_EDGE_ACCEPTED' : 'EDGE_ACCEPTED';
    const reasonText = finalAttempt ? 'The largest eligible clip meets the worst edge allowed on the final deadline attempt.'
      : urgentStop ? 'The largest eligible sell meets the stop discount limit during the urgent window while the pool may lag.'
      : 'The largest eligible clip meets the current execution edge threshold.';
    return { action: 'trade', amountInRaw, minAmountOutRaw, expectedOutRaw, edgeBps: edge,
      thresholdBps: threshold, reasonCode, reasonText, ...(finalAttempt ? { deadlineAttemptedAtMs: nowMs } : {}) };
  }

  if (bestEdge !== null) return pause('EDGE_BELOW_THRESHOLD', 'No eligible quote meets the execution edge threshold.', bestEdge);
  if (exceededDailyLimit) return pause('DAILY_LIMIT_REACHED', 'All usable quotes exceed the remaining daily USDT allowance.');
  return pause('QUOTE_UNAVAILABLE', 'The quote provider returned no usable quote for any eligible clip.');
}

export function applyDecision<T extends Order>(order: T, decision: Decision): T {
  if (order.status !== 'active') return order;
  if (decision.action === 'trigger' && order.kind === 'stop' && order.triggeredAtMs === undefined &&
    decision.triggeredAtMs !== undefined) return { ...order, triggeredAtMs: decision.triggeredAtMs };
  if (decision.action === 'trigger' && order.kind === 'smart' && order.trigger && order.triggeredAtMs === undefined &&
    decision.triggeredAtMs !== undefined) {
    return { ...order, triggeredAtMs: decision.triggeredAtMs, deadlineMs: decision.triggeredAtMs + order.trigger.windowMs };
  }
  if (decision.action === 'wait' && order.kind === 'stop' && order.trailingBps !== undefined &&
    decision.peakRefPrice !== undefined && decision.peakRefPrice > (order.peakRefPrice ?? 0)) {
    return { ...order, peakRefPrice: decision.peakRefPrice,
      triggerRefPrice: decision.peakRefPrice * (1 - order.trailingBps / 10_000) };
  }
  if (decision.action === 'trade' && order.kind === 'smart' && order.deadlineAttemptedAtMs === undefined &&
    decision.deadlineAttemptedAtMs !== undefined) return { ...order, deadlineAttemptedAtMs: decision.deadlineAttemptedAtMs };
  if (decision.action === 'expire') return { ...order, status: 'expired' };
  if (decision.action === 'complete') return { ...order, status: 'completed' };
  return order;
}

export function applyFill<T extends Order>(order: T, fill: Fill): T {
  if (fill.orderId !== order.id || fill.amountInRaw <= 0n || fill.amountOutRaw <= 0n ||
    !validTimestamp(fill.timestampMs) || fill.timestampMs < order.createdAtMs) throw new RangeError('Invalid order fill.');
  const duplicate = fill.txHash && order.fills.find(previous => previous.txHash?.toLowerCase() === fill.txHash?.toLowerCase());
  if (duplicate) {
    if (duplicate.amountInRaw !== fill.amountInRaw || duplicate.amountOutRaw !== fill.amountOutRaw) {
      throw new RangeError('The existing transaction fill has different amounts.');
    }
    return order;
  }
  const filledInRaw = order.filledInRaw + fill.amountInRaw;
  if (filledInRaw > order.amountInRaw) throw new RangeError('Fill exceeds the remaining order amount.');
  const status = filledInRaw === order.amountInRaw ? 'completed'
    : order.kind === 'smart' && order.deadlineAttemptedAtMs !== undefined && order.status === 'active'
      ? 'expired' : order.status;
  const fills = [...order.fills, { ...fill }].sort((a, b) => a.timestampMs - b.timestampMs);
  return { ...order, status, filledInRaw, filledOutRaw: order.filledOutRaw + fill.amountOutRaw, fills };
}

export function dcaDue(plan: DcaPlan, nowMs: number): SmartOrder | null {
  if (nowMs < plan.nextRunMs) return null;
  return createSmartOrder({ ...plan.childDefaults, id: `${plan.id ?? `${plan.asset}:DCA`}:${plan.nextRunMs}`,
    asset: plan.asset, side: 'buy', amountInRaw: plan.usdtPerPeriodRaw, createdAtMs: nowMs, deadlineMs: nowMs + plan.windowMs });
}

export function advanceDcaPlan(plan: DcaPlan, nowMs: number): DcaPlan {
  if (nowMs < plan.nextRunMs) return plan;
  const elapsedPeriods = Math.floor((nowMs - plan.nextRunMs) / plan.periodMs);
  return createDcaPlan({ ...plan, nextRunMs: plan.nextRunMs + (elapsedPeriods + 1) * plan.periodMs });
}
