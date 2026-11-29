import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { custom } from 'viem';
import { ASSETS, POOLS } from '../../src/config.ts';
import type { Asset } from '../../src/config.ts';
import { readPreflight } from '../../src/exec/preflight.ts';
import type { Executor } from '../../src/exec/types.ts';
import type { MonitorRecord } from '../../src/monitor.ts';
import { assetAmountAtPrice } from '../../src/orders/amounts.ts';
import { createSmartOrder } from '../../src/orders/decide.ts';
import { createRunner } from '../../src/runner/engine.ts';
import { claimLiveExecution, openLiveState } from '../../src/runner/live-state.ts';
import { buildScoreboard, openStateStore } from '../../src/store/index.ts';
import { preflightRpc } from './preflight-fixture.ts';

const now = Date.parse('2026-11-01T12:00:00Z');
const txHash = '0x' + 'ab'.repeat(32);
function market(asset: Asset, time: number): MonitorRecord {
  return {
    asset, timestamp: new Date(time).toISOString(), intervalMs: 10_000, block: '0x123', pool: POOLS[asset].address,
    sqrtPriceX96: null, poolTick: null, liquidity: null, poolMid: 10, refMid: 10,
    disagreementBps: 0, gapBps: 0, quotes: [], usdtOracle: null, oracleDeviationBps: null,
    oracle: { feed: 'ETH/USD', block: '0x123', priceUsd: 10, answerRaw: '1000', decimals: '2', updatedAt: '1', ageSeconds: '0' },
    sources: [], flags: { noReference: false, unreliableReference: false, rpcError: false, sourceErrors: [] }, rpcErrors: [],
  };
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hsk-real-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executorAddress = '0x2222222222222222222222222222222222222222';
  const operator = '0x3333333333333333333333333333333333333333';
  const chain = await readPreflight({ executorAddress, rpcUrl: 'http://127.0.0.1:8545',
    transport: custom({ request: preflightRpc({ executorAddress, operator }) }) });
  chain.balances = { USDT: 100_000_000n, WETH: 0n, WHSK: 0n, WBTC: 0n };
  const { store } = await openLiveState(chain, dir);
  const order = createSmartOrder({ id: 'user-order', asset: 'WETH', side: 'buy', amountInRaw: 20_000_000n, createdAtMs: now });
  await store.commit({ ...store.state, risk: { ...store.state.risk, markedAtMs: now }, orders: { [order.id]: order },
    autoGap: { ...store.state.autoGap, WBTC: { ...store.state.autoGap.WBTC,
      config: { ...store.state.autoGap.WBTC.config, enabled: true, clipUsdt: 20 } } } });
  let ticks = 0;
  function runner(execute: Executor['execute']) {
    return createRunner({ store, executor: { kind: 'contract', execute }, monitor: {
      collect: async () => { const time = now + ticks++ * 10_000; return ASSETS.map(asset => market(asset, time)); },
    }, live: { evidence: chain.evidence, maxNotionalUsdtRaw: 20_000_000n, readState: async () => chain },
    quoteProviderForBlock: () => ({
      quoteBuy: async (asset, amount) => assetAmountAtPrice(asset, amount, 9),
      quoteSell: async () => 0n,
    }) });
  }
  return { chain, dir, order, runner, store };
}

test('receipt fill and order settle together, scoreboard keeps APRO and actual costs, Mode B shares the cap', async t => {
  const { chain, dir, order, runner, store } = await fixture(t);
  let calls = 0;
  const engine = runner(async request => {
    calls++;
    assert.equal(request.orderId, order.id);
    assert.equal(request.remainingNotionalUsdtRaw, 20_000_000n);
    await request.beforeBroadcast!({ nonce: 9, txHash });
    const checkpoint = JSON.parse(await readFile(join(dir, 'orders.json'), 'utf8'));
    assert.equal(checkpoint.risk.pendingLiveExecution.txHash, txHash);
    assert.equal(checkpoint.orders[order.id].filledInRaw, '0');
    return { ok: true, simulated: false, amountInRaw: 19_000_000n, amountOutRaw: request.expectedOutRaw + 42n,
      txHash, gasUsed: '100000', feeWei: '50000000000000000', block: '0x124' };
  });
  const summary = await engine.tick();
  assert.equal(calls, 1);
  assert.equal(summary.fills, 1);
  assert.equal(summary.processNotionalUsdtRaw, '20000000');
  assert.equal(store.state.lastDecisions['autogap:WBTC'].execution?.error, 'PROCESS_NOTIONAL_LIMIT');
  const reopened = await openStateStore({ dir });
  const board = buildScoreboard(reopened.fills);
  assert.equal(board.live.fillCount, 1);
  const [fill] = board.fills;
  assert.equal(fill.simulated, false);
  assert.equal(fill.evidence, chain.evidence);
  assert.equal(fill.txHash, txHash);
  assert.equal(fill.block, '0x124');
  assert.equal(fill.amountOutRaw, fill.quote.amountOutRaw + 42n);
  assert.equal(fill.amountInRaw, 19_000_000n);
  assert.equal(fill.oracle?.priceUsd, 10);
  assert.equal(reopened.state.lastDecisions[order.id].execution?.amountInRaw, 19_000_000n);
  assert.equal(reopened.state.lastDecisions[order.id].execution?.feeWei, '50000000000000000');
  assert.equal(reopened.state.orders[order.id].filledInRaw, 19_000_000n);
  assert.equal(reopened.state.orders[order.id].status, 'active');
  assert.ok(!('pendingLiveExecution' in reopened.state.risk));
});

test('a lost broadcast response leaves the recorded hash and prevents another order or restart', async t => {
  const { chain, dir, runner } = await fixture(t);
  let calls = 0;
  const engine = runner(async request => {
    calls++;
    await request.beforeBroadcast!({ nonce: 1, txHash });
    throw new Error('Connection lost ' + 'cd'.repeat(32));
  });
  const first = await engine.tick();
  assert.equal(first.fills, 0);
  assert.equal(first.risk.allowed, false);
  await engine.tick();
  assert.equal(calls, 1);
  await assert.rejects(openLiveState(chain, dir), /reconcile/i);
  const journal = await readFile(join(dir, 'decisions.jsonl'), 'utf8');
  assert.ok(journal.includes(txHash));
  assert.ok(journal.includes('[REDACTED]'));
  assert.ok(!journal.includes('cd'.repeat(32)));
});

test('live storage refuses shadow or foreign state, and concurrent runners cannot claim a signer', async t => {
  const { chain, dir } = await fixture(t);
  await assert.rejects(openLiveState({ ...chain, evidence: 'mainnet live' }, dir), /another chain or executor/);
  const shadowDir = await mkdtemp(join(tmpdir(), 'hsk-shadow-state-'));
  t.after(() => rm(shadowDir, { recursive: true, force: true }));
  await writeFile(join(shadowDir, 'orders.json'), '{}');
  await assert.rejects(openLiveState(chain, shadowDir), /empty directory/);
  const release = await claimLiveExecution(chain);
  try {
    await assert.rejects(claimLiveExecution(chain), /operator lock/);
    await assert.rejects(claimLiveExecution({ ...chain, operator: chain.owner }), /operator lock/);
  }
  finally { await release(); }
});

test('a killed runner frees its claim', {
  skip: process.platform !== 'darwin' && 'covers the macOS file lock', timeout: 30_000,
}, async t => {
  // Addresses unique to this run keep concurrent suites on one machine apart.
  const address = () => '0x' + randomBytes(20).toString('hex');
  const snapshot = { chainId: 31337, operator: address(), executorAddress: address() } as Parameters<typeof claimLiveExecution>[0];
  // The holder leaves with this process: its stdin closes even when the teardown below never runs.
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { claimLiveExecution } from ${JSON.stringify(new URL('../../src/runner/live-state.ts', import.meta.url).href)};
    await claimLiveExecution(${JSON.stringify(snapshot)});
    console.log('held');
    process.stdin.on('close', () => process.exit()).resume();
  `], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) {
      holder.kill('SIGKILL');
      await once(holder, 'exit');
    }
    // Only this run used these two names, so removing its lock files cannot free anyone else's claim.
    await Promise.all([`operator-31337-${snapshot.operator}`, `executor-31337-${snapshot.executorAddress}`]
      .map(name => rm(`/var/tmp/hsk-${name}.lock`, { force: true })));
  });
  const [started] = await Promise.race([once(holder.stdout, 'data'), once(holder, 'exit')]);
  assert.equal(String(started).trim(), 'held');
  await assert.rejects(claimLiveExecution(snapshot), /operator lock/);
  holder.kill('SIGKILL');
  await once(holder, 'exit');
  await (await claimLiveExecution(snapshot))();
  await (await claimLiveExecution(snapshot))();
});

test('three determinate live failures block both strategies until a clean restart', async t => {
  const { chain, dir, runner, store } = await fixture(t);
  let attempts = 0;
  const engine = runner(async () => {
    attempts++;
    return { ok: false, simulated: false, amountOutRaw: 0n, error: 'InsufficientOutput' };
  });
  await engine.tick();
  await engine.tick();
  const blocked = await engine.tick();
  assert.equal(attempts, 3);
  assert.equal(store.state.risk.consecutiveFailedSends, 3);
  assert.ok(blocked.risk.reasons.includes('consecutive_failed_sends'));
  const restarted = await openLiveState(chain, dir);
  assert.equal(restarted.store.state.risk.consecutiveFailedSends, 0);
});
