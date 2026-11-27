import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { ASSETS, ENGINE_DIR, POOLS } from '../../src/config.ts';
import type { Asset } from '../../src/config.ts';
import type { ExecutionRequest } from '../../src/exec/types.ts';
import { createShadowExecutor } from '../../src/exec/shadow.ts';
import { formatJsonl } from '../../src/monitor.ts';
import type { MonitorRecord } from '../../src/monitor.ts';
import { assetAmountAtPrice, usdtToRaw } from '../../src/orders/amounts.ts';
import { createDcaPlan, createSmartOrder, createStopOrder } from '../../src/orders/decide.ts';
import { createRunner } from '../../src/runner/engine.ts';
import { openStateStore } from '../../src/store/index.ts';

const START = Date.parse('2026-11-01T12:00:00Z');

function market(asset: Asset, tick: number): MonitorRecord {
  const price = asset === 'WBTC' ? 50_000 : 10;
  return {
    asset, timestamp: new Date(START + tick * 10_000).toISOString(), intervalMs: 10_000,
    block: `0x${(tick + 100).toString(16)}`, pool: POOLS[asset].address,
    sqrtPriceX96: '1', poolTick: '0', liquidity: '1', poolMid: price, refMid: price,
    disagreementBps: 0, gapBps: 0, quotes: [], oracle: null, usdtOracle: null, oracleDeviationBps: null,
    sources: [], flags: { noReference: false, unreliableReference: false, rpcError: false, sourceErrors: [] }, rpcErrors: [],
  };
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'hsk-tick-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const store = await openStateStore({ dir: stateDir, nowMs: START });
  return { root, stateDir, store };
}

test('sequential pinned ticks progress a smart order, trigger a stop, and reserve Mode B for active user orders', async t => {
  const { root, stateDir, store } = await setup(t);
  const monitorLogDir = join(root, 'monitor');
  await store.commit({
    ...store.state,
    orders: {
      smart: createSmartOrder({ id: 'smart', asset: 'WETH', side: 'buy', amountInRaw: usdtToRaw(150), createdAtMs: START }),
      next: createSmartOrder({ id: 'next', asset: 'WETH', side: 'buy', amountInRaw: usdtToRaw(30), createdAtMs: START }),
      stop: createStopOrder({ id: 'stop', asset: 'WBTC', amountInRaw: 100_000n, triggerRefPrice: 51_000, createdAtMs: START }),
    },
    plans: { dca: createDcaPlan({ id: 'dca', asset: 'WHSK', usdtPerPeriodRaw: usdtToRaw(40), nextRunMs: START }) },
    autoGap: { ...store.state.autoGap, WETH: { ...store.state.autoGap.WETH,
      config: { ...store.state.autoGap.WETH.config, enabled: true } } },
  });

  let tick = 0;
  let inFlight = false;
  const requests: ExecutionRequest[] = [];
  const shadow = createShadowExecutor();
  const runner = createRunner({
    store, monitorLogDir, monitor: { collect: async () => ASSETS.map(asset => market(asset, tick)) },
    quoteProviderForBlock: block => {
      assert.equal(block, market('WETH', tick).block);
      return {
        quoteBuy: async (asset, input) => assetAmountAtPrice(asset, input * 105n / 100n, 10),
        quoteSell: async (asset, input) =>
          input * usdtToRaw(market(asset, tick).refMid! * 1.05) / 10n ** BigInt(POOLS[asset].token0.decimals),
      };
    },
    executor: { kind: 'shadow', async execute(request) {
      assert.equal(inFlight, false);
      inFlight = true;
      requests.push(request);
      try { return await shadow.execute(request); } finally { inFlight = false; }
    } },
  });

  const first = await runner.tick();
  assert.equal(first.fills, 3);
  assert.deepEqual(requests.map(request => request.asset), ['WETH', 'WBTC', 'WHSK']);
  assert.equal(store.state.orders.smart.filledInRaw, usdtToRaw(100));
  assert.equal(store.state.orders.next.filledInRaw, 0n);
  const stop = store.state.orders.stop;
  assert.ok(stop.kind === 'stop');
  assert.equal(stop.triggeredAtMs, START);
  assert.equal(stop.status, 'completed');
  const child = `dca:${START}`;
  assert.equal(store.state.orders[child].status, 'completed');
  assert.ok(store.state.plans.dca.nextRunMs > START);
  assert.equal(store.state.lastDecisions['autogap:WETH'].decision.reasonCode, 'USER_ORDER_ACTIVE');

  tick++;
  assert.equal((await runner.tick()).fills, 1);
  assert.equal(store.state.orders.smart.status, 'completed');
  assert.equal(store.state.orders.next.filledInRaw, 0n);
  assert.equal(store.state.reports.smart.endedAtMs, START + 10_000);
  assert.equal(store.state.lastDecisions['autogap:WETH'].decision.reasonCode, 'USER_ORDER_ACTIVE');
  assert.equal(store.fills[0].quote.amountOutRaw, store.fills[0].amountOutRaw);
  assert.equal(store.fills[0].block, requests[0].block);
  assert.equal(store.fills[0].reasonHash, requests[0].reasonHash);
  assert.equal(store.fills[0].evidence, 'mainnet live, read-only');

  tick++;
  assert.equal((await runner.tick()).fills, 1);
  assert.equal(store.state.orders.next.status, 'completed');
  assert.equal(store.state.autoGap.WETH.state.inventoryRaw, 0n);
  tick++;
  assert.equal((await runner.tick()).fills, 1);
  assert.equal(store.fills.at(-1)?.orderId, 'autogap:WETH');
  assert.ok(store.state.autoGap.WETH.state.inventoryRaw > 0n);

  const reopened = await openStateStore({ dir: stateDir });
  assert.deepEqual(reopened.state.orders, store.state.orders);
  assert.equal(reopened.fills.length, 6);
  const log = await readFile(join(monitorLogDir, '2026-11-01.jsonl'), 'utf8');
  assert.ok(log.startsWith(formatJsonl(ASSETS.map(asset => market(asset, 0)))));
  assert.equal(log.trimEnd().split('\n').length, 4 * ASSETS.length);
  assert.match(await readFile(join(stateDir, 'decisions.jsonl'), 'utf8'), /"reasonCode":"STOP_TRIGGERED"/);
});

test('an execution failure consumes the asset slot and trips the send risk gate after three failures', async t => {
  const { store } = await setup(t);
  const orders = Object.fromEntries(['one', 'two'].map(id => [id,
    createSmartOrder({ id, asset: 'WETH', side: 'buy', amountInRaw: usdtToRaw(50), createdAtMs: START })]));
  await store.commit({ ...store.state, orders });
  let tick = 0;
  let attempts = 0;
  const runner = createRunner({
    store, monitor: { collect: async () => [market('WETH', tick++)] },
    quoteProviderForBlock: () => ({
      quoteBuy: async (asset, amount) => assetAmountAtPrice(asset, amount, 9),
      quoteSell: async () => 0n,
    }),
    executor: { kind: 'shadow', async execute() { attempts++; throw new Error('fake failure'); } },
  });
  for (let i = 0; i < 4; i++) await runner.tick();
  assert.equal(attempts, 3);
  assert.equal(store.fills.length, 0);
  assert.equal(store.state.risk.consecutiveFailedSends, 3);
  assert.equal(store.state.lastDecisions.one.decision.reasonCode, 'RISK_BLOCKED');
  assert.match(store.state.lastDecisions.two.decision.reasonText, /consecutive_failed_sends/);
});

test('a disabled asset still sells its inventory on stop-loss, take-profit and timed unwinds', async t => {
  for (const [rule, cost, heldHours, sellPrice] of [
    ['STOP_EDGE_ACCEPTED', 21, 1, 9.99],
    ['TAKE_PROFIT_EDGE_ACCEPTED', 20, 1, 10.1],
    ['SOFT_UNWIND_EDGE_ACCEPTED', 20, 25, 9.99],
    ['HARD_UNWIND_EDGE_ACCEPTED', 20, 49, 9.95],
    ['AUTO_GAP_DISABLED', 20, 1, 9.95],
  ] as const) {
    const { store } = await setup(t);
    const entry = store.state.autoGap.WHSK;
    assert.equal(entry.config.enabled, false);
    await store.commit({ ...store.state, autoGap: { ...store.state.autoGap, WHSK: { ...entry, state: {
      ...entry.state, inventoryRaw: 2n * 10n ** 18n, costBasisUsdtRaw: usdtToRaw(cost),
      openedAtMs: START - heldHours * 3_600_000,
    } } } });
    let buys = 0;
    const runner = createRunner({ store, monitor: { collect: async () => [market('WHSK', 0)] },
      quoteProviderForBlock: () => ({
        quoteBuy: async () => { buys++; return 5n * 10n ** 18n; },
        quoteSell: async (_, input) => input * usdtToRaw(sellPrice) / 10n ** 18n,
      }) });
    const result = await runner.tick();
    assert.equal(buys, 0);
    assert.equal(store.state.lastDecisions['autogap:WHSK'].decision.reasonCode, rule);
    assert.equal(result.fills, rule === 'AUTO_GAP_DISABLED' ? 0 : 1);
    if (result.fills) {
      assert.equal(store.fills[0].side, 'sell');
      assert.equal(store.state.autoGap.WHSK.state.inventoryRaw, 0n);
    }
  }
});

test('a final deadline attempt is persisted and recorded before the executor runs', async t => {
  const { store, stateDir } = await setup(t);
  const order = createSmartOrder({ id: 'deadline', asset: 'WETH', side: 'buy', amountInRaw: usdtToRaw(50),
    createdAtMs: START, deadlineMs: START + 10_000, forceCompleteAtDeadline: true });
  await store.commit({ ...store.state, orders: { [order.id]: order } });
  let tick = 1;
  let handedOff = 0;
  const runner = createRunner({
    store, monitor: { collect: async () => [market('WETH', tick++)] },
    quoteProviderForBlock: () => ({
      quoteBuy: async (asset, amount) => assetAmountAtPrice(asset, amount, 10),
      quoteSell: async () => 0n,
    }),
    executor: { kind: 'shadow', async execute(request) {
      const checkpoint = await openStateStore({ dir: stateDir });
      const reserved = checkpoint.state.orders[order.id];
      assert.equal(reserved.kind === 'smart' && reserved.deadlineAttemptedAtMs, START + 10_000);
      assert.equal(checkpoint.state.lastDecisions[order.id].reasonHash, request.reasonHash);
      assert.equal(checkpoint.state.lastDecisions[order.id].phase, 'reserved');
      handedOff++;
      return { ok: false, simulated: true, amountOutRaw: 0n, error: 'injected' };
    } },
  });
  const result = await runner.tick();
  assert.equal(result.attempts, 1);
  assert.equal(handedOff, 1);
  assert.equal(store.state.lastDecisions[order.id].execution?.error, 'injected');
  await runner.tick();
  assert.equal(handedOff, 1);
  assert.equal(store.state.orders[order.id].status, 'expired');
});

test('the CLI refuses live mode before starting the server or collecting market data', () => {
  const result = spawnSync(process.execPath, ['src/runner/run.ts', '--mode', 'live', '--once'], {
    cwd: ENGINE_DIR, encoding: 'utf8', timeout: 5_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /EXECUTOR_ADDRESS|--confirm-mainnet/);
  assert.equal(result.stdout, '');
});
