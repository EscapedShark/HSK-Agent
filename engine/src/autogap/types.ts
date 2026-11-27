import type { Asset } from '../config.ts';
import type { Decision, DecisionContext, Fill, ReasonCode, Side } from '../orders/types.ts';

export interface AutoGapConfig {
  readonly enabled: boolean;
  readonly entryEdgeBps: number;
  readonly takeProfitEdgeBps: number;
  readonly clipUsdt: number;
  readonly minClipUsdt: number;
  readonly maxInventoryUsdt: number;
  readonly budgetUsdt: number;
  readonly maxHoldMs: number;
  readonly unwindEdgeBps: number;
  readonly hardUnwindMs: number;
  readonly stopLossBps: number;
  readonly cooldownMs: number;
}

export interface AutoGapContext extends DecisionContext {
  readonly userOrderActive: Readonly<Partial<Record<Asset, boolean>>>;
}

export type AutoGapTradeReason = 'ENTRY_EDGE_ACCEPTED' | 'TAKE_PROFIT_EDGE_ACCEPTED'
  | 'STOP_EDGE_ACCEPTED' | 'SOFT_UNWIND_EDGE_ACCEPTED' | 'HARD_UNWIND_EDGE_ACCEPTED';

export type AutoGapWaitReason = Exclude<ReasonCode, AutoGapTradeReason>
  | 'AUTO_GAP_DISABLED' | 'USER_ORDER_ACTIVE' | 'INVENTORY_CAP_REACHED' | 'BUDGET_CAP_REACHED';

export interface AutoGapFill extends Fill {
  readonly side: Side;
  readonly reasonCode: AutoGapTradeReason;
}

export interface AutoGapState {
  readonly inventoryRaw: bigint;
  readonly costBasisUsdtRaw: bigint;
  readonly realizedPnlUsdt: number;
  readonly openedAtMs: number | null;
  readonly lastFillMs: number | null;
  readonly fills: readonly AutoGapFill[];
}

export type AutoGapDecision = Pick<Decision,
  'amountInRaw' | 'minAmountOutRaw' | 'expectedOutRaw' | 'thresholdBps' | 'reasonText'
> & (
  | { readonly action: 'wait'; readonly edgeBps: number | null; readonly reasonCode: AutoGapWaitReason }
  | { readonly action: Side; readonly edgeBps: number; readonly reasonCode: AutoGapTradeReason }
);
