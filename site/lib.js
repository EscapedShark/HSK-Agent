// Pure helpers for the live evidence page: no DOM and no network, so the engine's test suite can run them.

export const SWAP_TOPIC = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
export const EXECUTED_TOPIC = '0x7a8863e00009fa8731640616fd043c166cda3c57aceed9e8b698ffbc9179d74b';

const Q96 = 2 ** 96;
const USDT_DECIMALS = 6;

/** The index-th 32-byte word of ABI-encoded hex data, as an unsigned integer. */
export function word(data, index) {
  const start = 2 + 64 * index;
  const hex = data.slice(start, start + 64);
  if (hex.length !== 64) throw new RangeError('ABI data is shorter than expected');
  return BigInt('0x' + hex);
}

export function signed(value) {
  return value >= 1n << 255n ? value - (1n << 256n) : value;
}

/** USDT per whole asset from a V3 square-root price. Every main pool has the asset as token0 and USDT as token1. */
export function priceFromSqrt(sqrtPriceX96, assetDecimals) {
  const ratio = Number(sqrtPriceX96) / Q96;
  return ratio * ratio * 10 ** (assetDecimals - USDT_DECIMALS);
}

export function decodeSlot0(result) {
  return { sqrtPriceX96: word(result, 0), tick: Number(signed(word(result, 1))) };
}

// The node's eth_getLogs carries blockTimestamp; the explorer's logs API calls the same field timeStamp.
function logHeader(log) {
  return {
    timeS: Number(BigInt(log.blockTimestamp ?? log.timeStamp)),
    block: Number(BigInt(log.blockNumber)),
    txHash: log.transactionHash,
    logIndex: Number(BigInt(log.logIndex ?? '0x0')),
  };
}

/** A pool Swap log. The price is the pool's price after the swap. */
export function decodeSwap(log, assetDecimals) {
  return { ...logHeader(log), price: priceFromSqrt(word(log.data, 2), assetDecimals) };
}

/** An AgentExecutor Executed log. amountIn is what the order asked to spend, which a swap may not use in full. */
export function decodeExecuted(log) {
  const { data, topics } = log;
  return {
    ...logHeader(log),
    orderId: topics[1],
    pool: '0x' + topics[2].slice(-40),
    zeroForOne: word(data, 0) !== 0n,
    amountIn: word(data, 1),
    amountOut: word(data, 2),
    execPriceE18: word(data, 3),
    oraclePriceE18: word(data, 4),
    oracleUsed: word(data, 5) !== 0n,
    reasonHash: '0x' + data.slice(2 + 64 * 7, 2 + 64 * 8),
  };
}

/**
 * Human amounts and price of a fill. Spending token0 sells the asset; spending token1 buys it.
 * The contract prices a fill from what the swap actually paid, so the spent side is derived from that price
 * and the received amount, not from the requested input.
 */
export function describeFill(executed, assetDecimals) {
  const side = executed.zeroForOne ? 'sell' : 'buy';
  const price = Number(executed.execPriceE18) / 1e18;
  const received = Number(executed.amountOut);
  if (!(price > 0) || !(received > 0)) return { side, assetAmount: null, usdtAmount: null, price: null };
  if (side === 'sell') {
    const usdtAmount = received / 10 ** USDT_DECIMALS;
    return { side, assetAmount: usdtAmount / price, usdtAmount, price };
  }
  const assetAmount = received / 10 ** assetDecimals;
  return { side, assetAmount, usdtAmount: assetAmount * price, price };
}

/** Positive when the fill beat the reference: bought below it or sold above it. Same definition as the engine's. */
export function edgeBps(side, price, reference) {
  if (!(price > 0) || !(reference > 0)) return null;
  return (side === 'buy' ? reference / price - 1 : price / reference - 1) * 10_000;
}

/** The latest row at or before time t in rows sorted by ascending t, or null. */
export function latestAtOrBefore(rows, t) {
  let low = 0, high = rows.length - 1, found = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (rows[middle].t <= t) { found = rows[middle]; low = middle + 1; } else high = middle - 1;
  }
  return found;
}

/**
 * Pool price against the exchange at each bar close. The pool keeps its last traded price between swaps.
 * bars: [{ t, close }] ascending; trades: [{ timeS, price }] ascending; startPrice: the pool price when the window opened.
 */
export function gapSeries(bars, trades, startPrice) {
  const series = [];
  let next = 0, pool = startPrice;
  for (const bar of bars) {
    while (next < trades.length && trades[next].timeS <= bar.t) pool = trades[next++].price;
    if (!(pool > 0) || !(bar.close > 0)) continue;
    series.push({ t: bar.t, pool, ref: bar.close, gap: pool / bar.close - 1 });
  }
  return series;
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

/** Summary of one pool's window. Quiet spells count the stretches before the first trade and after the last one. */
export function gapStats(series, trades, windowStartS, nowS) {
  const absolute = series.map(point => Math.abs(point.gap));
  const times = [windowStartS, ...trades.map(trade => trade.timeS), nowS];
  let longestQuietS = 0;
  for (let index = 1; index < times.length; index++) longestQuietS = Math.max(longestQuietS, times[index] - times[index - 1]);
  return {
    aboveOnePercentShare: absolute.length ? absolute.filter(gap => gap > 0.01).length / absolute.length : null,
    medianAbsoluteGap: median(absolute),
    tradeCount: trades.length,
    longestQuietS,
    lastTradeS: trades.length ? trades[trades.length - 1].timeS : null,
  };
}

/** A symmetric axis bound in whole percent that contains every gap, at least 1%. */
export function axisBound(maxAbsoluteGap) {
  return Math.max(1, Math.ceil((maxAbsoluteGap ?? 0) * 100 - 1e-9)) / 100;
}

export function formatPrice(value) {
  if (!(value > 0)) return '—';
  const digits = value >= 1000 ? 2 : value >= 1 ? 4 : 5;
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function formatPercent(fraction, digits = 2) {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return '—';
  const value = fraction * 100;
  const text = Math.abs(value).toFixed(digits);
  return (Number(text) === 0 ? '' : value > 0 ? '+' : '−') + text + '%';
}

export function formatBps(bps) {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) return '—';
  const text = Math.abs(bps).toFixed(1);
  return (Number(text) === 0 ? '' : bps > 0 ? '+' : '−') + text + ' bps';
}

export function formatAge(seconds) {
  if (!(seconds >= 0)) return '—';
  if (seconds < 90) return 'a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

export function formatAmount(value) {
  if (!(value > 0)) return '—';
  return value.toLocaleString('en-US', { maximumSignificantDigits: 5 });
}

export function shortHash(hash) {
  return hash ? `${hash.slice(0, 8)}…${hash.slice(-4)}` : '—';
}
