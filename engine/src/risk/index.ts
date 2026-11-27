import { POOLS, USDT } from "../config.ts";
import type { Asset } from "../config.ts";
import { RISK_DEFAULTS } from "../orders/config.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;

export type PortfolioBalances = {
  readonly usdtRaw: bigint;
  readonly assetRaw: Readonly<Partial<Record<Asset, bigint>>>;
};

export function markToReferenceUsdt(
  balances: PortfolioBalances,
  references: Readonly<Partial<Record<Asset, number | null>>>,
): number | null {
  if (balances.usdtRaw < 0n) throw new RangeError("USDT balance must be nonnegative");
  let value = Number(balances.usdtRaw) / 10 ** USDT.decimals;
  for (const asset of Object.keys(balances.assetRaw) as Asset[]) {
    const raw = balances.assetRaw[asset] ?? 0n;
    if (raw < 0n) throw new RangeError("Asset balance must be nonnegative");
    if (raw === 0n) continue;
    const reference = references[asset];
    if (reference == null || !Number.isFinite(reference) || reference <= 0) return null;
    value += Number(raw) / 10 ** POOLS[asset].token0.decimals * reference;
  }
  return Number.isFinite(value) ? value : null;
}

export type RiskState = {
  readonly utcDayStartMs: number;
  readonly markedAtMs: number;
  readonly startValueUsdt: number | null;
  readonly currentValueUsdt: number | null;
  readonly consecutiveFailedSends: number;
  readonly recentRpcResults: readonly boolean[];
  readonly killSwitch: boolean;
};

export type RiskLimits = {
  readonly dailyLossLimitUsdt: number;
  readonly maxRpcErrorRate?: number;
  readonly minRpcSamples?: number;
};

export type RiskReasonCode =
  | "manual_kill_switch"
  | "portfolio_mark_missing"
  | "daily_loss_limit"
  | "consecutive_failed_sends"
  | "rpc_error_rate";

export type RiskVerdict = { allowed: boolean; reasons: readonly RiskReasonCode[] };

function utcDayStart(nowMs: number): number {
  if (!Number.isSafeInteger(nowMs)) throw new RangeError("Timestamp must be an integer in milliseconds");
  return Math.floor(nowMs / DAY_MS) * DAY_MS;
}

function validateMark(valueUsdt: number | null): void {
  if (valueUsdt !== null && (!Number.isFinite(valueUsdt) || valueUsdt < 0)) {
    throw new RangeError("Portfolio mark must be a finite, nonnegative USDT value or null");
  }
}

export function createRiskState(nowMs: number, valueUsdt: number | null = null): RiskState {
  validateMark(valueUsdt);
  return {
    utcDayStartMs: utcDayStart(nowMs), markedAtMs: nowMs,
    startValueUsdt: valueUsdt, currentValueUsdt: valueUsdt,
    consecutiveFailedSends: 0, recentRpcResults: [], killSwitch: false,
  };
}

export function recordPortfolioMark(state: RiskState, nowMs: number, valueUsdt: number | null): RiskState {
  const day = utcDayStart(nowMs);
  validateMark(valueUsdt);
  if (nowMs < state.markedAtMs) return state;
  return {
    ...state,
    utcDayStartMs: day,
    markedAtMs: nowMs,
    startValueUsdt: (day === state.utcDayStartMs ? state.startValueUsdt : null) ?? valueUsdt,
    currentValueUsdt: valueUsdt,
  };
}

export function recordSendResult(state: RiskState, succeeded: boolean): RiskState {
  return { ...state, consecutiveFailedSends: succeeded ? 0 : state.consecutiveFailedSends + 1 };
}

export function recordRpcResult(state: RiskState, succeeded: boolean): RiskState {
  return {
    ...state,
    recentRpcResults: [...state.recentRpcResults, succeeded].slice(-RISK_DEFAULTS.rpcWindowSize),
  };
}

export function setKillSwitch(state: RiskState, enabled: boolean): RiskState {
  return { ...state, killSwitch: enabled };
}

export function assessRisk(state: RiskState, limits: RiskLimits): RiskVerdict {
  const {
    dailyLossLimitUsdt, maxRpcErrorRate = RISK_DEFAULTS.maxRpcErrorRate,
    minRpcSamples = RISK_DEFAULTS.minRpcSamples,
  } = limits;
  if (!Number.isFinite(dailyLossLimitUsdt) || dailyLossLimitUsdt < 0) {
    throw new RangeError("Daily loss limit must be a finite, nonnegative USDT value");
  }
  if (!Number.isFinite(maxRpcErrorRate) || maxRpcErrorRate < 0 || maxRpcErrorRate > 1 ||
      !Number.isInteger(minRpcSamples) || minRpcSamples < 1 || minRpcSamples > RISK_DEFAULTS.rpcWindowSize) {
    throw new RangeError("RPC error rate and minimum sample count must fit the RPC window");
  }

  const reasons: RiskReasonCode[] = [];
  if (state.killSwitch) reasons.push("manual_kill_switch");
  if (state.startValueUsdt === null || state.currentValueUsdt === null) {
    reasons.push("portfolio_mark_missing");
  } else {
    const loss = state.startValueUsdt - state.currentValueUsdt;
    const rounding = Math.max(state.startValueUsdt, state.currentValueUsdt, dailyLossLimitUsdt) * Number.EPSILON;
    if (loss - dailyLossLimitUsdt > rounding) reasons.push("daily_loss_limit");
  }
  if (state.consecutiveFailedSends >= RISK_DEFAULTS.maxConsecutiveFailedSends) reasons.push("consecutive_failed_sends");
  if (state.recentRpcResults.length >= minRpcSamples) {
    const errors = state.recentRpcResults.filter(succeeded => !succeeded).length;
    if (errors / state.recentRpcResults.length > maxRpcErrorRate) reasons.push("rpc_error_rate");
  }
  return { allowed: reasons.length === 0, reasons };
}
