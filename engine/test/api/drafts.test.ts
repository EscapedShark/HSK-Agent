import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDraft } from '../../src/api/drafts.ts';
import type { OrderDraft } from '../../src/api/drafts.ts';
import { RequestError } from '../../src/api/request.ts';
import { createRunnerRoutes } from '../../src/api/runner.ts';
import type { RunnerApi } from '../../src/api/runner.ts';
import { POOLS } from '../../src/config.ts';
import type { MonitorRecord } from '../../src/monitor.ts';
import { openStateStore } from '../../src/store/index.ts';

const logDir = join(tmpdir(), 'nunchi-no-logs');
const now = () => 1_800_000_000_000;
const at = (price: number | null) => () => price;
const status = (code: number) => (error: unknown) => error instanceof RequestError && error.status === code;

test('conditional drafts check the trigger against the market and carry their windows', async () => {
  const takeProfit = await createDraft({ kind: 'take_profit', asset: 'WETH', side: 'sell', amountUsdt: 50,
    triggerRefPrice: 2000 }, logDir, now, at(1700));
  assert.equal(takeProfit.kind, 'take_profit');
  assert.equal(takeProfit.deadlineHours, 12);
  assert.equal(takeProfit.validHours, 168);
  await assert.rejects(createDraft({ kind: 'take_profit', asset: 'WETH', side: 'sell', amountUsdt: 50,
    triggerRefPrice: 1600 }, logDir, now, at(1700)), status(400));
  await assert.rejects(createDraft({ kind: 'take_profit', asset: 'WETH', side: 'buy', amountUsdt: 50,
    triggerRefPrice: 2000 }, logDir, now, at(1700)), status(400));
  const dip = await createDraft({ kind: 'buy_dip', asset: 'WBTC', side: 'buy', amountUsdt: 50, triggerRefPrice: 55_000,
    validHours: 48 }, logDir, now, at(60_000));
  assert.equal(dip.validHours, 48);
  await assert.rejects(createDraft({ kind: 'buy_dip', asset: 'WBTC', side: 'buy', amountUsdt: 50,
    triggerRefPrice: 65_000 }, logDir, now, at(60_000)), status(400));
});

test('trailing-stop drafts need a live reference and a distance in range', async () => {
  const trailing = await createDraft({ kind: 'trailing_stop', asset: 'WETH', side: 'sell', amountUsdt: 50,
    trailingPct: 5 }, logDir, now, at(2000));
  assert.equal(trailing.trailingBps, 500);
  assert.equal(trailing.initialStopPrice, 1900);
  assert.equal(trailing.deadlineHours, 0.25);
  await assert.rejects(createDraft({ kind: 'trailing_stop', asset: 'WETH', side: 'sell', amountUsdt: 50,
    trailingPct: 0.1 }, logDir, now, at(2000)), status(400));
  await assert.rejects(createDraft({ kind: 'trailing_stop', asset: 'WETH', side: 'sell', amountUsdt: 50,
    trailingPct: 5 }, logDir, now, at(null)), status(409));
});

test('pending drafts list the original orders and rebalance legs by time, and omit discarded and expired drafts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-pending-drafts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let nowMs = now();
  const clock = () => nowMs;
  const market: MonitorRecord = {
    asset: 'WETH', timestamp: new Date(nowMs).toISOString(), pool: POOLS.WETH.address, block: '0x1',
    refMid: 2000, poolMid: 2000, gapBps: 0, intervalMs: 10_000, sqrtPriceX96: null, liquidity: null,
    poolTick: null, disagreementBps: null, oracle: null, usdtOracle: null, oracleDeviationBps: null,
    sources: [], rpcErrors: [], flags: { noReference: false, unreliableReference: false, rpcError: false, sourceErrors: [] },
    quotes: [{ sizeUsdt: 100, buy: null, sell: null, buyEdgeBps: 0, sellEdgeBps: 0 }],
  };
  await writeFile(join(dir, market.timestamp.slice(0, 10) + '.jsonl'), JSON.stringify(market) + '\n');
  const store = await openStateStore({ dir: join(dir, 'state'), nowMs });
  const runner: RunnerApi = { store, mode: 'shadow', riskLimits: { dailyLossLimitUsdt: 25 },
    getMarket: () => ({ WETH: market }), withState: callback => callback(),
    captureArrival: async () => assert.fail('listing or discarding activated a draft'),
  };
  const find = createRunnerRoutes(dir, clock);
  const request = (path: string, body = {}) => find(path)!.run(runner, body);
  const list = async () => await request('/api/orders/drafts') as (OrderDraft & { type: string })[];
  assert.deepEqual(await list(), []);
  const trailing = await request('/api/orders/draft', { kind: 'trailing_stop', asset: 'WETH', side: 'sell',
    amountUsdt: 100, trailingPct: 5, source: 'mcp' }) as OrderDraft;
  nowMs += 1000;
  const dip = await request('/api/orders/draft', { kind: 'buy_dip', asset: 'WETH', side: 'buy',
    amountUsdt: 100, triggerRefPrice: 1800, validHours: 48 }) as OrderDraft;
  nowMs += 1000;
  const plan = await request('/api/orders/rebalance/draft', { holdings: { USDT: 100 }, targets: { WETH: 100 },
    source: 'mcp' }) as { drafts: OrderDraft[] };
  const [leg, second, first] = await list();
  assert.deepEqual([leg.id, second.id, first.id], [plan.drafts[0].id, dip.id, trailing.id]);
  assert.equal(leg.source, 'mcp');
  assert.equal(first.source, 'mcp');
  assert.equal(second.source, undefined);
  assert.deepEqual([first.type, first.kind, first.asset, first.side, first.amountUsdt, first.trailingBps, first.initialStopPrice],
    ['trailing_stop', 'trailing_stop', 'WETH', 'sell', 100, 500, 1900]);
  assert.deepEqual([second.type, second.triggerRefPrice, second.validHours], ['buy_dip', 1800, 48]);
  assert.deepEqual(first.estimateWait, trailing.estimateWait);
  assert.equal(first.expiresAtMs - first.createdAtMs, 15 * 60_000);
  await request(`/api/orders/${dip.id}/cancel`, { draftOnly: true });
  nowMs = trailing.expiresAtMs;
  assert.deepEqual((await list()).map(item => item.id), [leg.id]);
  nowMs = leg.expiresAtMs;
  assert.deepEqual(await list(), []);
  assert.deepEqual(store.state.orders, {});
});
