const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const SMART_ORDER_DEFAULTS = {
  durationMs: 24 * HOUR_MS,
  targetEdgeBps: 50,
  worstEdgeBps: -30,
  urgencyStartFraction: 0.75,
  clipMaxUsdt: 100,
  clipMinUsdt: 20,
  forceCompleteAtDeadline: false,
} as const;

export const STOP_ORDER_DEFAULTS = {
  maxDiscountBps: 100,
  urgentWindowMs: 15 * MINUTE_MS,
  clipMaxUsdt: SMART_ORDER_DEFAULTS.clipMaxUsdt,
  clipMinUsdt: SMART_ORDER_DEFAULTS.clipMinUsdt,
} as const;

export const DCA_PLAN_DEFAULTS = { periodMs: 24 * HOUR_MS, windowMs: 20 * HOUR_MS } as const;

/** Take-profit and buy-the-dip: how long the condition stays armed, and the smart-execution window once it fires. */
export const CONDITIONAL_ORDER_DEFAULTS = {
  validForMs: 7 * 24 * HOUR_MS,
  maxValidForMs: 30 * 24 * HOUR_MS,
  windowMs: 12 * HOUR_MS,
} as const;

export const TRAILING_STOP_LIMITS = { minBps: 50, maxBps: 3000, defaultBps: 500 } as const;

export const DECISION_DEFAULTS = {
  maxPoolJumpBps: 300,
  minFillIntervalMs: 10_000,
  quoteSlippageBps: 10,
  minOperatorGasHsk: 0.5,
} as const;

export const REPLAY_LIQUIDITY = {
  WHSK: 1_475_813_786_831_558_685n,
  WETH: 1_012_957_283_335_421n,
  WBTC: 1_823_343_427n,
} as const;

export const REPLAY_SWAP_FEE_BPS = 30;

export const REPLAY_DEFAULTS = {
  everyHours: 4,
  sizeUsdt: 100,
  exchangeBarSeconds: 5 * 60,
  maxReferenceLookbackSeconds: 30 * 60,
  chainSampleIntervalMs: 10 * MINUTE_MS,
  stopLookaheadMs: 6 * HOUR_MS,
  stopDropBps: -150,
  stopCatchupBps: 30,
  stopSizeUsdt: 100,
} as const;

export const RISK_DEFAULTS = {
  maxConsecutiveFailedSends: 3,
  rpcWindowSize: 20,
  minRpcSamples: 10,
  maxRpcErrorRate: 0.3,
} as const;

export const WAIT_START_INTERVAL_MS = 30 * MINUTE_MS;
