import { ASSETS, POOLS, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import { SMART_ORDER_DEFAULTS } from '../orders/config.ts';
import { RequestError } from './request.ts';

/**
 * Smart rebalancing: turns target weights into buy and sell legs, valued at the exchange reference. The legs run
 * as ordinary smart orders, so each one still waits for the pool to be on the right side of the exchange price
 * instead of swapping at once. Nothing executes until the user confirms the drafts.
 */

export const REBALANCE_SYMBOLS = ['USDT', ...ASSETS] as const;
export type RebalanceSymbol = typeof REBALANCE_SYMBOLS[number];
type Amounts = Record<RebalanceSymbol, number>;

export const REBALANCE_DEFAULTS = { bandPct: 2, deadlineHours: 24, maxLegUsdt: 100_000 } as const;
export const LIVE_HOLDINGS_ERROR = 'Live rebalances use executor contract balances. Omit user-supplied holdings.';

function decimals(symbol: RebalanceSymbol) {
  return symbol === 'USDT' ? USDT.decimals : POOLS[symbol].token0.decimals;
}

function readAmounts(value: unknown, label: string, max: number): Partial<Amounts> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, `${label} must be an object`);
  const entries = Object.entries(value as Record<string, unknown>);
  const result: Partial<Amounts> = {};
  for (const [symbol, amount] of entries) {
    if (!REBALANCE_SYMBOLS.includes(symbol as RebalanceSymbol)) throw new RequestError(400, `${label} has an unknown asset ${symbol}`);
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > max) {
      throw new RequestError(400, `${label}.${symbol} must be a number from 0 to ${max}`);
    }
    result[symbol as RebalanceSymbol] = amount;
  }
  return result;
}

export function parseTargets(value: unknown) {
  const targets = readAmounts(value, 'targets', 100);
  const sum = REBALANCE_SYMBOLS.reduce((total, symbol) => total + (targets[symbol] ?? 0), 0);
  if (Math.abs(sum - 100) > 0.5) throw new RequestError(400, `target weights must add up to 100%, not ${sum}%`);
  return Object.fromEntries(REBALANCE_SYMBOLS.map(symbol => [symbol, targets[symbol] ?? 0])) as Amounts;
}

export function parseHoldings(value: unknown) {
  const holdings = readAmounts(value, 'holdings', 1e12);
  return Object.fromEntries(REBALANCE_SYMBOLS.map(symbol => [symbol, holdings[symbol] ?? 0])) as Amounts;
}

/** Converts the executor contract's raw balances (live mode) into token units. */
export function holdingsFromBalances(balances: Readonly<Record<string, bigint | null>>) {
  return Object.fromEntries(REBALANCE_SYMBOLS.map(symbol => {
    const raw = balances[symbol];
    if (raw === null || raw === undefined) throw new RequestError(409, `the contract ${symbol} balance is unavailable`);
    return [symbol, Number(raw) / 10 ** decimals(symbol)];
  })) as Amounts;
}

export function planRebalance({ holdings, targets, prices, bandPct = REBALANCE_DEFAULTS.bandPct,
  minLegUsdt = SMART_ORDER_DEFAULTS.clipMinUsdt }: {
  holdings: Amounts;
  targets: Amounts;
  prices: Partial<Record<Asset, number | null>>;
  bandPct?: number;
  minLegUsdt?: number;
}) {
  const price = (symbol: RebalanceSymbol) => {
    if (symbol === 'USDT') return 1;
    const value = prices[symbol];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    if (holdings[symbol] > 0 || targets[symbol] > 0) {
      throw new RequestError(409, `a recent reliable exchange reference for ${symbol} is required`);
    }
    return 0;
  };
  const valued = REBALANCE_SYMBOLS.map(symbol => ({ symbol, units: holdings[symbol], price: price(symbol),
    valueUsdt: holdings[symbol] * price(symbol) }));
  const totalValueUsdt = valued.reduce((total, row) => total + row.valueUsdt, 0);
  if (!(totalValueUsdt > 0)) throw new RequestError(400, 'there is nothing to rebalance: the holdings are worth 0 USDT');
  const threshold = Math.max(minLegUsdt, totalValueUsdt * bandPct / 100);
  const rows = valued.map(row => {
    const targetValueUsdt = totalValueUsdt * targets[row.symbol] / 100;
    return { ...row, currentPct: row.valueUsdt / totalValueUsdt * 100, targetPct: targets[row.symbol],
      deltaUsdt: targetValueUsdt - row.valueUsdt };
  });
  const legs = rows.filter(row => row.symbol !== 'USDT' && Math.abs(row.deltaUsdt) >= threshold)
    .map(row => ({ asset: row.symbol as Asset, side: row.deltaUsdt > 0 ? 'buy' as const : 'sell' as const,
      amountUsdt: Math.min(Math.abs(row.deltaUsdt), REBALANCE_DEFAULTS.maxLegUsdt) }))
    // Sells first: in live mode their USDT funds the buys.
    .sort((a, b) => (a.side === b.side ? b.amountUsdt - a.amountUsdt : a.side === 'sell' ? -1 : 1));
  const skipped = rows.filter(row => row.symbol !== 'USDT' && Math.abs(row.deltaUsdt) > 0.005 && Math.abs(row.deltaUsdt) < threshold)
    .map(row => ({ asset: row.symbol, deltaUsdt: row.deltaUsdt }));
  return { totalValueUsdt, thresholdUsdt: threshold, bandPct, rows, legs, skipped };
}

export type RebalancePlan = ReturnType<typeof planRebalance>;
