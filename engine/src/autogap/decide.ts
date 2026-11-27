import { USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import {
  BPS_SCALE, assetAmountAtPrice, clipAmountRaw, edgeBps, effectivePrice, positivePrice,
  thresholdOutputRaw, usdtToRaw,
} from '../orders/amounts.ts';
import { DECISION_DEFAULTS } from '../orders/config.ts';
import type { QuoteProvider } from '../orders/quotes.ts';
import type { Side, Snapshot } from '../orders/types.ts';
import { URGENT_EXIT_EDGE_BPS } from './config.ts';
import type {
  AutoGapConfig, AutoGapContext, AutoGapDecision, AutoGapFill, AutoGapState,
  AutoGapTradeReason, AutoGapWaitReason,
} from './types.ts';

const TRADE_TEXT: Record<AutoGapTradeReason, string> = {
  ENTRY_EDGE_ACCEPTED: 'A buy clip meets the entry edge and fits the budget and inventory caps.',
  TAKE_PROFIT_EDGE_ACCEPTED: 'A sell clip meets the take-profit edge versus the exchange reference.',
  STOP_EDGE_ACCEPTED: 'The reference reached the stop-loss price and a sell clip meets the urgent exit edge.',
  HARD_UNWIND_EDGE_ACCEPTED: 'The inventory exceeded the hard hold time and a sell clip meets the urgent exit edge.',
  SOFT_UNWIND_EDGE_ACCEPTED: 'The inventory exceeded the hold time and a sell clip meets the unwind edge.',
};

function wait(thresholdBps: number, reasonCode: AutoGapWaitReason, reasonText: string,
  edge: number | null = null): AutoGapDecision {
  return { action: 'wait', amountInRaw: 0n, minAmountOutRaw: 0n, expectedOutRaw: 0n,
    edgeBps: edge, thresholdBps, reasonCode, reasonText };
}

function sellClips(asset: Asset, state: AutoGapState, config: AutoGapConfig,
  poolMid: number, ctx: AutoGapContext): bigint[] {
  const minRaw = clipAmountRaw(asset, 'sell', config.minClipUsdt, poolMid, true);
  const clipUsdt = Math.min(config.clipUsdt, ctx.contractCapUsdt ?? Infinity, ctx.dailyRemainingUsdt ?? Infinity);
  if (!positivePrice(clipUsdt)) return [];
  let maxRaw = clipAmountRaw(asset, 'sell', clipUsdt, poolMid);
  if (maxRaw > state.inventoryRaw) maxRaw = state.inventoryRaw;
  if (ctx.contractCapInRaw !== undefined && maxRaw > ctx.contractCapInRaw) maxRaw = ctx.contractCapInRaw;
  if (maxRaw <= 0n) return [];
  // Allow the whole remainder when it falls below the normal minimum clip.
  if (maxRaw < minRaw) return maxRaw === state.inventoryRaw ? [maxRaw] : [];
  return [...new Set([maxRaw, maxRaw * 60n / 100n, maxRaw * 35n / 100n, minRaw])]
    .filter(amount => amount >= minRaw);
}

async function quoteClips(asset: Asset, side: Side, amounts: readonly bigint[], refMid: number,
  quotes: QuoteProvider, threshold: number, tradeReason: AutoGapTradeReason,
  inventoryRoomRaw: bigint | null, dailyLimitRaw: bigint | null): Promise<AutoGapDecision> {
  if (amounts.length === 0) {
    return wait(threshold, 'CLIP_UNAVAILABLE', 'The available amount and limits do not fit a clip.');
  }
  let bestEdge: number | null = null;
  let exceededInventoryCap = false;
  let exceededDailyLimit = false;
  for (const amountInRaw of amounts) {
    let expectedOutRaw: bigint;
    try {
      expectedOutRaw = await (side === 'buy'
        ? quotes.quoteBuy(asset, amountInRaw) : quotes.quoteSell(asset, amountInRaw));
    } catch {
      continue;
    }
    const edge = edgeBps(side, effectivePrice(asset, side, amountInRaw, expectedOutRaw), refMid);
    if (edge === null) continue;
    if (inventoryRoomRaw !== null && expectedOutRaw > inventoryRoomRaw) {
      exceededInventoryCap = true;
      continue;
    }
    if (side === 'sell' && dailyLimitRaw !== null && expectedOutRaw > dailyLimitRaw) {
      exceededDailyLimit = true;
      continue;
    }
    bestEdge = Math.max(bestEdge ?? -Infinity, edge);
    const [requiredOut, requiredScale] = thresholdOutputRaw(asset, side, amountInRaw, refMid, threshold);
    if (expectedOutRaw * requiredScale < requiredOut) continue;

    const thresholdFloor = requiredOut / requiredScale;
    const slippageFloor = expectedOutRaw * (BPS_SCALE - BigInt(DECISION_DEFAULTS.quoteSlippageBps)) / BPS_SCALE;
    const minAmountOutRaw = thresholdFloor > slippageFloor ? thresholdFloor : slippageFloor;
    return { action: side, amountInRaw, minAmountOutRaw, expectedOutRaw, edgeBps: edge,
      thresholdBps: threshold, reasonCode: tradeReason, reasonText: TRADE_TEXT[tradeReason] };
  }

  if (bestEdge !== null) return wait(threshold, 'EDGE_BELOW_THRESHOLD', 'No eligible quote meets the edge threshold.', bestEdge);
  if (exceededInventoryCap) return wait(threshold, 'INVENTORY_CAP_REACHED', 'The quoted inventory would exceed the reference-valued cap.');
  if (exceededDailyLimit) return wait(threshold, 'DAILY_LIMIT_REACHED', 'The quotes exceed the remaining daily USDT allowance.');
  return wait(threshold, 'QUOTE_UNAVAILABLE', 'The quote provider returned no usable quote for the eligible clips.');
}

export async function decideAutoGap(asset: Asset, state: AutoGapState, config: AutoGapConfig,
  snapshot: Snapshot, quotes: QuoteProvider, ctx: AutoGapContext, nowMs: number): Promise<AutoGapDecision> {
  const { block, refMid, poolMid, prevPoolMid } = snapshot;
  const entryThreshold = config.entryEdgeBps;
  const pause = (code: AutoGapWaitReason, message: string) => wait(entryThreshold, code, message);
  const disabled = () => pause('AUTO_GAP_DISABLED', 'New Mode B entries are disabled for this asset.');
  if (!config.enabled && state.inventoryRaw === 0n) return disabled();
  if (asset !== snapshot.asset) return pause('SNAPSHOT_ASSET_MISMATCH', 'This market sample belongs to another asset.');
  if (!positivePrice(refMid)) return pause('REFERENCE_MISSING', 'A valid exchange reference is unavailable.');
  if (!snapshot.referenceReliable) return pause('REFERENCE_UNRELIABLE', 'The exchange reference is flagged as unreliable.');
  if (!positivePrice(poolMid)) return pause('POOL_MISSING', 'A valid pool mid is unavailable.');
  const poolJump = edgeBps('sell', poolMid, prevPoolMid);
  if (poolJump !== null && Math.abs(poolJump) - DECISION_DEFAULTS.maxPoolJumpBps > 1e-9) {
    return pause('POOL_JUMP', `The pool mid moved more than ${DECISION_DEFAULTS.maxPoolJumpBps} bps since the previous sample.`);
  }
  if (ctx.enginePaused) return pause('ENGINE_PAUSED', 'The engine is paused.');
  if (ctx.contractPaused) return pause('CONTRACT_PAUSED', 'The execution contract is paused.');
  if (!ctx.risk.allowed) {
    const reasons = ctx.risk.reasons.join(', ');
    return pause('RISK_BLOCKED', reasons ? `Risk checks blocked the trade (${reasons}).` : 'Risk checks blocked the trade.');
  }
  if (!ctx.operatorGasOk) return pause('GAS_LOW', `The operator gas balance is below ${DECISION_DEFAULTS.minOperatorGasHsk} HSK.`);
  const lastFillMs = state.lastFillMs ?? -Infinity;
  const lastEngineFillMs = Math.max(lastFillMs, ctx.lastFillAtMs ?? -Infinity);
  if (nowMs - lastFillMs < config.cooldownMs || nowMs - lastEngineFillMs < DECISION_DEFAULTS.minFillIntervalMs) {
    return pause('FILL_COOLDOWN', 'The asset cooldown or engine fill interval is still active.');
  }
  if (ctx.userOrderActive[asset]) return pause('USER_ORDER_ACTIVE', 'Mode B gives the active user order exclusive use of this asset.');
  if (block === null) return pause('BLOCK_MISSING', 'The sample has no block to verify against the last fill.');
  if (block === state.fills.at(-1)?.block || block === ctx.lastFillBlock) {
    return pause('SAME_BLOCK', 'Wait for a new block before quoting and filling again.');
  }
  if ((ctx.dailySwapsRemaining !== undefined && !(ctx.dailySwapsRemaining >= 1)) ||
      (ctx.dailyRemainingUsdt !== undefined && !positivePrice(ctx.dailyRemainingUsdt))) {
    return pause('DAILY_LIMIT_REACHED', 'The contract has no daily swap or USDT allowance remaining.');
  }

  const dailyLimitRaw = ctx.dailyRemainingUsdt === undefined ? null : usdtToRaw(ctx.dailyRemainingUsdt);
  if (state.inventoryRaw > 0n) {
    const amounts = sellClips(asset, state, config, poolMid, ctx);
    const sell = (threshold: number, reason: AutoGapTradeReason) =>
      quoteClips(asset, 'sell', amounts, refMid, quotes, threshold, reason, null, dailyLimitRaw);
    // A discounted cost basis would buy at least this inventory at or below the stop price.
    const [stopAssetRaw, stopScale] = thresholdOutputRaw(asset, 'buy', state.costBasisUsdtRaw, refMid, -config.stopLossBps);
    if (state.inventoryRaw * stopScale <= stopAssetRaw) return sell(URGENT_EXIT_EDGE_BPS, 'STOP_EDGE_ACCEPTED');
    const heldMs = nowMs - (state.openedAtMs ?? nowMs);
    if (heldMs > config.hardUnwindMs) return sell(URGENT_EXIT_EDGE_BPS, 'HARD_UNWIND_EDGE_ACCEPTED');
    if (heldMs > config.maxHoldMs) return sell(config.unwindEdgeBps, 'SOFT_UNWIND_EDGE_ACCEPTED');
    const takeProfit = await sell(config.takeProfitEdgeBps, 'TAKE_PROFIT_EDGE_ACCEPTED');
    if (takeProfit.action === 'sell') return takeProfit;
  }

  if (!config.enabled) return disabled();
  const inventoryRoomRaw = assetAmountAtPrice(asset, usdtToRaw(config.maxInventoryUsdt), refMid) - state.inventoryRaw;
  if (inventoryRoomRaw <= 0n) return pause('INVENTORY_CAP_REACHED', 'The inventory is at or above its reference-valued cap.');
  const budgetRoomRaw = usdtToRaw(config.budgetUsdt) - state.costBasisUsdtRaw;
  const clipRaw = usdtToRaw(config.clipUsdt);
  const minRaw = usdtToRaw(config.minClipUsdt, true);
  if (budgetRoomRaw < minRaw || budgetRoomRaw <= 0n) return pause('BUDGET_CAP_REACHED', 'The remaining budget cannot fund a minimum clip.');
  const contractClipUsdt = Math.min(config.clipUsdt, ctx.contractCapUsdt ?? Infinity);
  const contractLimitRaw = positivePrice(contractClipUsdt) ? usdtToRaw(contractClipUsdt) : 0n;
  const amounts = [...new Set([clipRaw, clipRaw * 60n / 100n, minRaw])].filter(amount =>
    amount > 0n && amount >= minRaw && amount <= clipRaw && amount <= budgetRoomRaw && amount <= contractLimitRaw &&
    (ctx.contractCapInRaw === undefined || amount <= ctx.contractCapInRaw) &&
    (dailyLimitRaw === null || amount <= dailyLimitRaw));
  return quoteClips(asset, 'buy', amounts, refMid, quotes, entryThreshold, 'ENTRY_EDGE_ACCEPTED', inventoryRoomRaw, dailyLimitRaw);
}

export function createAutoGapState(): AutoGapState {
  return { inventoryRaw: 0n, costBasisUsdtRaw: 0n, realizedPnlUsdt: 0, openedAtMs: null, lastFillMs: null, fills: [] };
}

export function applyAutoGapFill(state: AutoGapState, fill: AutoGapFill): AutoGapState {
  if ((fill.side !== 'buy' && fill.side !== 'sell') || fill.amountInRaw <= 0n || fill.amountOutRaw <= 0n ||
      !Number.isSafeInteger(fill.timestampMs) || fill.timestampMs < 0) {
    throw new RangeError('Invalid Mode B fill.');
  }
  const duplicate = fill.txHash && state.fills.find(previous => previous.txHash?.toLowerCase() === fill.txHash?.toLowerCase());
  if (duplicate) {
    if (duplicate.side !== fill.side || duplicate.amountInRaw !== fill.amountInRaw || duplicate.amountOutRaw !== fill.amountOutRaw) {
      throw new RangeError('The existing transaction fill has a different side or amounts.');
    }
    return state;
  }
  if (state.lastFillMs !== null && fill.timestampMs < state.lastFillMs) throw new RangeError('Mode B fills must be applied in time order.');
  if (fill.side === 'sell' && fill.amountInRaw > state.inventoryRaw) throw new RangeError('Sell fill exceeds Mode B inventory.');

  const next = { ...state, lastFillMs: fill.timestampMs, fills: [...state.fills, { ...fill }] };
  if (fill.side === 'buy') {
    return { ...next, inventoryRaw: state.inventoryRaw + fill.amountOutRaw,
      costBasisUsdtRaw: state.costBasisUsdtRaw + fill.amountInRaw, openedAtMs: state.openedAtMs ?? fill.timestampMs };
  }

  const soldBasis = state.costBasisUsdtRaw * fill.amountInRaw / state.inventoryRaw;
  const inventoryRaw = state.inventoryRaw - fill.amountInRaw;
  return { ...next, inventoryRaw, costBasisUsdtRaw: state.costBasisUsdtRaw - soldBasis,
    realizedPnlUsdt: state.realizedPnlUsdt + Number(fill.amountOutRaw - soldBasis) / 10 ** USDT.decimals,
    openedAtMs: inventoryRaw > 0n ? state.openedAtMs : null };
}
