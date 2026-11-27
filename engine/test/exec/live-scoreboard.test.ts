import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { custom } from 'viem';
import { createRunnerRoutes } from '../../src/api/runner.ts';
import type { RunnerApi } from '../../src/api/runner.ts';
import { POOLS } from '../../src/config.ts';
import { readPreflight } from '../../src/exec/preflight.ts';
import type { MonitorRecord } from '../../src/monitor.ts';
import { createRunner } from '../../src/runner/engine.ts';
import { openStateStore } from '../../src/store/index.ts';
import { preflightRpc } from './preflight-fixture.ts';

test('a confirmed draft settles on the live scoreboard with its receipt, oracle evidence and paid input', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hsk-live-scoreboard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  const store = await openStateStore({ dir, nowMs: now });
  const executorAddress = '0x2222222222222222222222222222222222222222';
  const request = preflightRpc({ executorAddress, operator: '0x3333333333333333333333333333333333333333', tokenBalance: 0n });
  const state = await readPreflight({ executorAddress, rpcUrl: 'http://127.0.0.1:8545', transport: custom({ request }) });
  const record: MonitorRecord = {
    asset: 'WETH', timestamp: new Date(now).toISOString(), intervalMs: 10_000, block: '0x123', pool: POOLS.WETH.address,
    sqrtPriceX96: '1', poolTick: '0', liquidity: '1', poolMid: 10, refMid: 10, disagreementBps: 0, gapBps: 0,
    quotes: [], sources: [], rpcErrors: [], oracleDeviationBps: 0,
    oracle: { feed: 'ETH/USD', block: '0x123', priceUsd: 10, answerRaw: '1000000000', decimals: '8', updatedAt: '1', ageSeconds: '5' },
    usdtOracle: { feed: 'USDT/USD', block: '0x123', priceUsd: 1, answerRaw: '100000000', decimals: '8', updatedAt: '2', ageSeconds: '4' },
    flags: { noReference: false, unreliableReference: false, rpcError: false, sourceErrors: [] },
  };
  const expectedOut = 2_020_000_000_000_000_000n;
  const txHash = '0x' + 'ab'.repeat(32);
  const runner = createRunner({
    store, now: () => now, monitor: { collect: async () => [record] },
    quoteProviderForBlock: () => ({ quoteBuy: async () => expectedOut, quoteSell: async () => 0n }),
    live: { evidence: state.evidence, maxNotionalUsdtRaw: 20_000_000n,
      readState: async () => ({ ...state, balances: { ...state.balances, USDT: 20_000_000n } }) },
    executor: { kind: 'contract', execute: async req => {
      assert.equal(req.remainingNotionalUsdtRaw, 20_000_000n);
      await req.beforeBroadcast!({ txHash, nonce: 0 });
      return { ok: true, simulated: false, evidence: state.evidence, txHash, block: '0x124', gasUsed: '100', feeWei: '500',
        amountInRaw: 19_999_999n, amountOutRaw: expectedOut + 1n, chargedNotionalUsdtRaw: '20000000' };
    } },
  });
  const find = createRunnerRoutes(dir, () => now);
  const api = runner as RunnerApi;
  const draft = await find('/api/orders/draft')!.run(api, {
    kind: 'smart', side: 'buy', asset: 'WETH', amountUsdt: 20, deadlineHours: 1,
  }) as { id: string };
  assert.equal((await runner.tick()).attempts, 0);
  await find('/api/orders/' + draft.id + '/confirm')!.run(api, { confirm: true });
  const summary = await runner.tick();
  assert.equal(summary.mode, 'live');
  assert.equal(summary.processNotionalUsdtRaw, '20000000');
  const board = await find('/api/scoreboard')!.run(api, {}) as {
    live: { fillCount: number }; simulated: { fillCount: number }; fills: Array<Record<string, unknown>>;
  };
  assert.equal(board.live.fillCount, 1);
  assert.equal(board.simulated.fillCount, 0);
  const [fill] = board.fills;
  assert.equal(fill.orderId, draft.id);
  assert.equal(fill.evidence, 'anvil fork');
  assert.equal(fill.txHash, txHash);
  assert.equal(fill.block, '0x124');
  assert.equal(fill.gasUsed, '100');
  assert.equal(fill.feeWei, '500');
  assert.equal(fill.amountOutRaw, expectedOut + 1n);
  assert.deepEqual(fill.oracle, record.oracle);
  assert.deepEqual(fill.usdtOracle, record.usdtOracle);
  const reopened = await openStateStore({ dir });
  assert.equal(reopened.state.orders[draft.id].filledInRaw, 19_999_999n);
  assert.equal(reopened.fills[0].txHash, txHash);
  assert.ok(!('pendingLiveExecution' in reopened.state.risk));
});
