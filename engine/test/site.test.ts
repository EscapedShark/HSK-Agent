import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAbiParameters, pad, toEventSelector } from 'viem';
import { POOLS } from '../src/config.ts';
import { agentExecutorAbi } from '../src/exec/agentExecutorAbi.ts';
import { edgeBps as engineEdgeBps } from '../src/orders/amounts.ts';
import {
  EXECUTED_TOPIC, SWAP_TOPIC, axisBound, decodeExecuted, decodeSlot0, decodeSwap, describeFill, edgeBps, formatAge,
  formatBps, formatPercent, formatPrice, gapSeries, gapStats, latestAtOrBefore, priceFromSqrt,
} from '../../site/lib.js';

const word = (value: bigint) => pad(`0x${(value < 0n ? value + (1n << 256n) : value).toString(16)}`, { size: 32 }).slice(2);

test('the page reads the same events the contract and the pools emit', () => {
  const executed = agentExecutorAbi.find(item => item.type === 'event' && item.name === 'Executed')!;
  assert.equal(EXECUTED_TOPIC, toEventSelector(executed));
  assert.equal(SWAP_TOPIC, toEventSelector('Swap(address,address,int256,int256,uint160,uint128,int24)'));
});

test('pool prices decode from slot0 and from Swap logs', () => {
  // WETH/USDT at block 30,765,131: sqrtPriceX96 from the recorded slot0, 1,670.51 USDT per WETH.
  const sqrtPriceX96 = 3238203868266217168496806n;
  const slot0 = '0x' + word(sqrtPriceX96) + word(-202112n) + word(0n).repeat(5);
  assert.deepEqual(decodeSlot0(slot0), { sqrtPriceX96, tick: -202112 });
  assert.ok(Math.abs(priceFromSqrt(sqrtPriceX96, 18) - 1670.513) < 0.01);
  const swap = decodeSwap({
    data: '0x' + word(-11_000_000_000_000_000n) + word(20_000_000n) + word(sqrtPriceX96) + word(1_012_957_283_335_421n) + word(-202112n),
    topics: [SWAP_TOPIC], blockNumber: '0x1d56f0b', blockTimestamp: '0x6b0a1f00', transactionHash: '0xabc', logIndex: '0x3',
  }, 18);
  assert.deepEqual({ ...swap, price: Math.round(swap.price * 100) / 100 },
    { timeS: 0x6b0a1f00, block: 0x1d56f0b, txHash: '0xabc', logIndex: 3, price: 1670.51 });
  // The explorer's logs API names the timestamp differently.
  assert.equal(decodeSwap({ data: swap ? '0x' + word(0n).repeat(2) + word(sqrtPriceX96) + word(1n) + word(0n) : '', topics: [],
    blockNumber: '0x1', timeStamp: '0x10', transactionHash: '0x1' }, 18).timeS, 16);
});

test('an Executed log becomes a fill with the engine’s edge definition', () => {
  const pool = POOLS.WETH.address;
  const types = [{ type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }, { type: 'int24' }, { type: 'bytes32' }] as const;
  // The contract's price: USDT base units per asset base unit, scaled to 18 decimals of USDT per whole asset.
  const execPrice = (usdtRaw: bigint, assetRaw: bigint, decimals: bigint) => usdtRaw * 10n ** (12n + decimals) / assetRaw;
  const soldAsset = 30_507_988_516_793_122n, soldFor = 50_748_817n;
  const event = decodeExecuted({
    data: encodeAbiParameters(types, [true, soldAsset, soldFor, execPrice(soldFor, soldAsset, 18n), 0n, false, -202180, pad('0x1234', { size: 32 })]),
    topics: [EXECUTED_TOPIC, pad('0x07', { size: 32 }), pad(pool.toLowerCase() as `0x${string}`, { size: 32 })],
    blockNumber: '0x10', blockTimestamp: '0x20', transactionHash: '0xfeed', logIndex: '0x0',
  });
  assert.equal(event.pool, pool.toLowerCase());
  assert.equal(event.zeroForOne, true);
  assert.equal(event.oracleUsed, false);
  assert.equal(event.reasonHash, pad('0x1234', { size: 32 }));
  const sell = describeFill(event, 18);
  assert.equal(sell.side, 'sell');
  assert.ok(Math.abs(sell.price! - 1663.46) < 0.01);
  assert.ok(Math.abs(sell.usdtAmount! - 50.748817) < 1e-9 && Math.abs(sell.assetAmount! - 0.030507988516793122) < 1e-12);
  assert.ok(Math.abs(edgeBps('sell', sell.price, 1638.755)! - engineEdgeBps('sell', sell.price, 1638.755)!) < 1e-9);

  // A swap that could use only half of the requested 100 USDT: the event still says 100, the price says 50 was paid.
  const boughtAsset = 85_200n, paid = 50_000_000n;
  const partial = describeFill({ ...event, zeroForOne: false, amountIn: 100_000_000n, amountOut: boughtAsset,
    execPriceE18: execPrice(paid, boughtAsset, 8n) }, 8);
  assert.equal(partial.side, 'buy');
  assert.ok(Math.abs(partial.assetAmount! - 0.000852) < 1e-12 && Math.abs(partial.usdtAmount! - 50) < 1e-6);
  assert.ok(Math.abs(edgeBps('buy', partial.price, 59_000)! - engineEdgeBps('buy', partial.price, 59_000)!) < 1e-9);
  assert.equal(edgeBps('buy', partial.price, null), null);
  // Without a recorded price there is nothing to show.
  assert.deepEqual(describeFill({ ...event, execPriceE18: 0n }, 18), { side: 'sell', assetAmount: null, usdtAmount: null, price: null });
});

test('the gap series holds the pool at its last trade and summarises the window', () => {
  const bars = [100, 200, 300, 400].map(t => ({ t, close: 100 }));
  const trades = [{ timeS: 150, price: 102 }, { timeS: 300, price: 99.5 }];
  const series = gapSeries(bars, trades, 100.5);
  assert.deepEqual(series.map(point => point.pool), [100.5, 102, 99.5, 99.5]);
  assert.deepEqual(series.map(point => Math.round(point.gap * 1e4)), [50, 200, -50, -50]);
  assert.equal(latestAtOrBefore(series, 250)!.t, 200);
  assert.equal(latestAtOrBefore(series, 50), null);
  const stats = gapStats(series, trades, 0, 1000);
  // Only the 2% point is more than 1% away; the quiet spell after the last trade is the longest.
  assert.ok(Math.abs(stats.medianAbsoluteGap! - 0.005) < 1e-12);
  assert.deepEqual({ ...stats, medianAbsoluteGap: null },
    { aboveOnePercentShare: 0.25, medianAbsoluteGap: null, tradeCount: 2, longestQuietS: 700, lastTradeS: 300 });
  assert.deepEqual(gapStats([], [], 0, 60), { aboveOnePercentShare: null, medianAbsoluteGap: null, tradeCount: 0, longestQuietS: 60, lastTradeS: null });
});

test('axis bounds and labels are stable', () => {
  assert.deepEqual([0, 0.004, 0.01, 0.0101, 0.055].map(axisBound), [0.01, 0.01, 0.01, 0.02, 0.06]);
  assert.deepEqual([0.0131, -0.0039, 0, -0.00001, null].map(value => formatPercent(value)), ['+1.31%', '−0.39%', '0.00%', '0.00%', '—']);
  assert.deepEqual([92.34, -311.94, 0, null].map(formatBps), ['+92.3 bps', '−311.9 bps', '0.0 bps', '—']);
  assert.deepEqual([1670.513, 59120.6989, 0.079714, 0].map(formatPrice), ['1,670.51', '59,120.70', '0.07971', '—']);
  assert.deepEqual([30, 600, 86_940, 200_000].map(formatAge), ['a minute', '10 min', '24 h 9 min', '2 d 7 h']);
});
