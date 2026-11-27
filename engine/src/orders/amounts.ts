import { POOLS, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import type { OrderSide } from './types.ts';

const USDT_SCALE = 10n ** BigInt(USDT.decimals);
export const BPS_SCALE = 10_000n;

export function positivePrice(price: number | null): price is number {
  return price !== null && Number.isFinite(price) && price > 0;
}

function assetScale(asset: Asset): bigint {
  return 10n ** BigInt(POOLS[asset].token0.decimals);
}

// Prices are numbers, but decimal scaling and output rounding stay in raw integer units.
function decimalFraction(value: number): readonly [bigint, bigint] {
  const [coefficient, exponent = '0'] = value.toString().split('e');
  const [whole, decimals = ''] = coefficient.split('.');
  const digits = BigInt(whole + decimals);
  const power = Number(exponent) - decimals.length;
  return power >= 0 ? [digits * 10n ** BigInt(power), 1n] : [digits, 10n ** BigInt(-power)];
}

function divideRaw(numerator: bigint, denominator: bigint, roundUp: boolean): bigint {
  return (numerator + (roundUp ? denominator - 1n : 0n)) / denominator;
}

export function usdtToRaw(usdt: number, roundUp = false): bigint {
  if (!Number.isFinite(usdt) || usdt < 0) throw new RangeError('USDT amount must be finite and non-negative.');
  const [numerator, denominator] = decimalFraction(usdt);
  return divideRaw(numerator * USDT_SCALE, denominator, roundUp);
}

export function assetAmountAtPrice(asset: Asset, usdtRaw: bigint, price: number): bigint {
  if (usdtRaw < 0n || !positivePrice(price)) throw new RangeError('Invalid amount or asset price.');
  const [numerator, denominator] = decimalFraction(price);
  return usdtRaw * assetScale(asset) * denominator / (USDT_SCALE * numerator);
}

export function clipAmountRaw(asset: Asset, side: OrderSide, usdt: number, poolMid: number, roundUp = false): bigint {
  if (!Number.isFinite(usdt) || usdt < 0) throw new RangeError('USDT amount must be finite and non-negative.');
  if (side === 'buy') return usdtToRaw(usdt, roundUp);
  if (!positivePrice(poolMid)) throw new RangeError('Invalid pool price.');
  const [priceNumerator, priceDenominator] = decimalFraction(poolMid);
  const [usdtNumerator, usdtDenominator] = decimalFraction(usdt);
  return divideRaw(usdtNumerator * assetScale(asset) * priceDenominator, usdtDenominator * priceNumerator, roundUp);
}

export function clipNotionalUsdt(asset: Asset, side: OrderSide, amountInRaw: bigint, poolMid: number): number {
  return side === 'buy' ? Number(amountInRaw) / Number(USDT_SCALE) : Number(amountInRaw) / Number(assetScale(asset)) * poolMid;
}

export function effectivePrice(asset: Asset, side: OrderSide, amountInRaw: bigint, amountOutRaw: bigint): number | null {
  if (amountInRaw <= 0n || amountOutRaw <= 0n) return null;
  const [usdtRaw, assetRaw] = side === 'buy' ? [amountInRaw, amountOutRaw] : [amountOutRaw, amountInRaw];
  const price = Number(usdtRaw * assetScale(asset)) / Number(assetRaw * USDT_SCALE);
  return positivePrice(price) ? price : null;
}

export function edgeBps(side: OrderSide, price: number | null, reference: number | null): number | null {
  if (!positivePrice(price) || !positivePrice(reference)) return null;
  const edge = (side === 'buy' ? reference / price - 1 : price / reference - 1) * Number(BPS_SCALE);
  return Number.isFinite(edge) ? edge : null;
}

export function maxPremiumWorstEdgeBps(side: OrderSide, pct: number): number {
  // Buy edge divides by the effective buy price; sell edge divides by the reference.
  const exact = side === 'buy' ? -pct * 100 / (1 + pct / 100) : -pct * 100;
  return Math.ceil(exact) || 0;
}

export function thresholdOutputRaw(
  asset: Asset, side: OrderSide, amountInRaw: bigint, refMid: number, thresholdBps: number,
  buyPremiumPct?: number,
): readonly [bigint, bigint] {
  const [refNumerator, refDenominator] = decimalFraction(refMid);
  if (side === 'buy' && buyPremiumPct !== undefined) {
    // At the worst price, preserve the user's inclusive percentage cap in raw units.
    const [pct, scale] = decimalFraction(buyPremiumPct);
    return [amountInRaw * assetScale(asset) * refDenominator * 100n * scale,
      USDT_SCALE * refNumerator * (100n * scale + pct)];
  }
  const [edgeNumerator, edgeDenominator] = decimalFraction(thresholdBps);
  const multiplierDenominator = edgeDenominator * BPS_SCALE;
  const multiplierNumerator = multiplierDenominator + edgeNumerator;
  return side === 'buy'
    ? [amountInRaw * assetScale(asset) * refDenominator * multiplierNumerator,
      USDT_SCALE * refNumerator * multiplierDenominator]
    : [amountInRaw * USDT_SCALE * refNumerator * multiplierNumerator,
      assetScale(asset) * refDenominator * multiplierDenominator];
}
