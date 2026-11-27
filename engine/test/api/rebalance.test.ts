import assert from 'node:assert/strict';
import test from 'node:test';
import { holdingsFromBalances, parseHoldings, parseTargets, planRebalance } from '../../src/api/rebalance.ts';
import { RequestError } from '../../src/api/request.ts';

const prices = { WHSK: 0.08, WETH: 2000, WBTC: 60_000 };

test('rebalancing values holdings at the exchange and sells before it buys', () => {
  const holdings = parseHoldings({ USDT: 100, WETH: 0.1, WBTC: 0.005 });
  const plan = planRebalance({ holdings, targets: parseTargets({ USDT: 20, WETH: 50, WBTC: 30 }), prices });
  assert.equal(plan.totalValueUsdt, 600);
  assert.deepEqual(plan.legs.map(leg => [leg.side, leg.asset, Math.round(leg.amountUsdt)]), [
    ['sell', 'WBTC', 120], ['buy', 'WETH', 100],
  ]);
  const row = plan.rows.find(item => item.symbol === 'WETH')!;
  assert.ok(Math.abs(row.currentPct - 100 / 3) < 1e-9);
});

test('small drifts stay inside the band and invalid inputs are rejected', () => {
  const holdings = parseHoldings({ USDT: 500, WETH: 0.25 });
  const plan = planRebalance({ holdings, targets: parseTargets({ USDT: 49, WETH: 51 }), prices, bandPct: 2 });
  assert.equal(plan.legs.length, 0);
  assert.deepEqual(plan.skipped.map(item => item.asset), ['WETH']);
  assert.throws(() => parseTargets({ USDT: 60, WETH: 30 }), RequestError);
  assert.throws(() => parseTargets({ DOGE: 100 }), RequestError);
  assert.throws(() => parseHoldings({ WETH: -1 }), RequestError);
  assert.throws(() => planRebalance({ holdings: parseHoldings({}), targets: parseTargets({ USDT: 100 }), prices }), RequestError);
  assert.throws(() => planRebalance({ holdings: parseHoldings({ WBTC: 1 }), targets: parseTargets({ USDT: 100 }),
    prices: { ...prices, WBTC: null } }), RequestError);
  assert.deepEqual(holdingsFromBalances({ USDT: 25_000_000n, WHSK: 0n, WETH: 10n ** 17n, WBTC: 50_000n }),
    { USDT: 25, WHSK: 0, WETH: 0.1, WBTC: 0.0005 });
});
