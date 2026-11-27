import type { Asset } from '../config.ts';

export type OrderSide = 'buy' | 'sell';
export type Side = OrderSide;
export type OrderStatus = 'active' | 'completed' | 'expired' | 'cancelled';

export interface Fill {
  readonly orderId: string;
  readonly timestampMs: number;
  readonly block?: string;
  readonly amountInRaw: bigint;
  readonly amountOutRaw: bigint;
  readonly effectivePrice: number;
  readonly refPriceAtDecision: number;
  readonly edgeBps: number;
  readonly txHash?: string;
}

interface OrderState {
  readonly id: string;
  readonly asset: Asset;
  readonly side: OrderSide;
  readonly amountInRaw: bigint;
  readonly createdAtMs: number;
  readonly clipMaxUsdt: number;
  readonly clipMinUsdt: number;
  readonly status: OrderStatus;
  readonly filledInRaw: bigint;
  readonly filledOutRaw: bigint;
  readonly fills: readonly Fill[];
}

export interface SmartOrderSettings {
  readonly targetEdgeBps: number;
  readonly worstEdgeBps: number;
  readonly maxPremiumPct?: number;
  readonly urgencyStartFraction: number;
  readonly clipMaxUsdt: number;
  readonly clipMinUsdt: number;
  readonly forceCompleteAtDeadline: boolean;
}

/** A condition on the exchange reference that must be met before a smart order starts executing.
 * take_profit sells once the exchange rises to the price; buy_dip buys once it falls to it. After the trigger
 * the order runs as a normal smart order for windowMs, so it still waits for the lagging pool. */
export interface ConditionTrigger {
  readonly kind: 'take_profit' | 'buy_dip';
  readonly direction: 'above' | 'below';
  readonly refPrice: number;
  readonly windowMs: number;
  readonly expiresAtMs: number;
}

export interface SmartOrder extends OrderState, SmartOrderSettings {
  readonly kind: 'smart';
  readonly deadlineMs: number;
  readonly deadlineAttemptedAtMs?: number;
  readonly trigger?: ConditionTrigger;
  readonly triggeredAtMs?: number;
}

export interface StopOrder extends OrderState {
  readonly kind: 'stop';
  readonly side: 'sell';
  readonly triggerRefPrice: number;
  readonly maxDiscountBps: number;
  readonly urgentWindowMs: number;
  readonly triggeredAtMs?: number;
  /** Trailing stop: the trigger stays this many bps below the highest exchange reference seen. */
  readonly trailingBps?: number;
  readonly peakRefPrice?: number;
}

export interface DcaPlan {
  readonly id?: string;
  readonly kind: 'dca';
  readonly asset: Asset;
  readonly usdtPerPeriodRaw: bigint;
  readonly periodMs: number;
  readonly windowMs: number;
  readonly nextRunMs: number;
  readonly childDefaults: Partial<SmartOrderSettings>;
}

export type Order = SmartOrder | StopOrder;

export interface Snapshot {
  readonly asset: Asset;
  readonly timestampMs: number;
  readonly block: string | null;
  readonly poolMid: number | null;
  readonly refMid: number | null;
  readonly referenceReliable: boolean;
  readonly prevPoolMid: number | null;
}

export interface DecisionContext {
  readonly enginePaused: boolean;
  readonly contractPaused: boolean;
  readonly risk: { readonly allowed: boolean; readonly reasons: readonly string[] };
  readonly operatorGasOk: boolean;
  readonly lastFillAtMs?: number;
  readonly lastFillBlock?: string;
  readonly contractCapUsdt?: number;
  readonly contractCapInRaw?: bigint;
  readonly dailyRemainingUsdt?: number;
  readonly dailySwapsRemaining?: number;
}

export type ReasonCode =
  | 'ORDER_INACTIVE' | 'ORDER_NOT_STARTED' | 'ORDER_FILLED' | 'SNAPSHOT_ASSET_MISMATCH'
  | 'REFERENCE_MISSING' | 'REFERENCE_UNRELIABLE' | 'POOL_MISSING' | 'POOL_JUMP' | 'BLOCK_MISSING'
  | 'ENGINE_PAUSED' | 'CONTRACT_PAUSED' | 'RISK_BLOCKED' | 'GAS_LOW'
  | 'FILL_COOLDOWN' | 'SAME_BLOCK' | 'DAILY_LIMIT_REACHED'
  | 'STOP_NOT_TRIGGERED' | 'STOP_TRIGGERED' | 'STOP_WINDOW_EXPIRED' | 'STOP_EDGE_ACCEPTED'
  | 'TRIGGER_NOT_REACHED' | 'CONDITION_TRIGGERED' | 'TRIGGER_EXPIRED'
  | 'DEADLINE_EXPIRED' | 'DEADLINE_ATTEMPT_USED' | 'DEADLINE_EDGE_ACCEPTED'
  | 'CLIP_UNAVAILABLE' | 'QUOTE_UNAVAILABLE' | 'EDGE_BELOW_THRESHOLD' | 'EDGE_ACCEPTED';

export interface Decision {
  readonly action: 'wait' | 'trade' | 'expire' | 'complete' | 'trigger';
  readonly amountInRaw: bigint;
  readonly minAmountOutRaw: bigint;
  readonly expectedOutRaw: bigint;
  readonly edgeBps: number | null;
  readonly thresholdBps: number;
  readonly reasonCode: ReasonCode;
  readonly reasonText: string;
  readonly deadlineAttemptedAtMs?: number;
  readonly triggeredAtMs?: number;
  /** A trailing stop's new peak; applied even when the decision is to wait. */
  readonly peakRefPrice?: number;
}
