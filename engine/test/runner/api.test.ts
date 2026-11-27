import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { OrderDraft } from '../../src/api/drafts.ts';
import type { RunnerApi } from '../../src/api/runner.ts';
import { createServer } from '../../src/api/server.ts';
import { POOLS } from '../../src/config.ts';
import { formatJsonl } from '../../src/monitor.ts';
import type { MonitorRecord } from '../../src/monitor.ts';
import { assetAmountAtPrice } from '../../src/orders/amounts.ts';
import { decide } from '../../src/orders/decide.ts';
import { openStateStore } from '../../src/store/index.ts';

// Never read the real key in the repository's .env from tests.
process.env.HSK_ENV_FILE = join(tmpdir(), 'hsk-test-no-such-env-file');

const START_MS = Date.parse('2026-11-26T12:00:00Z');
const HOUR = 3_600_000;
const INPUT = { kind: 'smart', asset: 'WETH', side: 'buy', amountUsdt: 100, deadlineHours: 1 };

function record(timestampMs: number): MonitorRecord {
  return {
    timestamp: new Date(timestampMs).toISOString(), intervalMs: 10_000, asset: 'WETH', pool: POOLS.WETH.address,
    block: '0x123', sqrtPriceX96: '1', poolTick: '0', liquidity: '100', poolMid: 2000, refMid: 2020,
    disagreementBps: 1, gapBps: -100, oracle: null, usdtOracle: null, oracleDeviationBps: null, sources: [], rpcErrors: [],
    flags: { noReference: false, unreliableReference: false, rpcError: false, sourceErrors: [] },
    quotes: [{ sizeUsdt: 100, buyEdgeBps: 100, sellEdgeBps: -100, sell: null, buy: {
      amountInRaw: '100000000', amountOutRaw: '50000000000000000', sqrtPriceX96After: '1',
      initializedTicksCrossed: '0', gasEstimate: '100000', effectivePrice: 2000,
    } }],
  };
}

async function fixture(t: TestContext, withRunner = true, overrides: Partial<Pick<RunnerApi, 'mode' | 'balances' | 'getMarket'>> = {}) {
  const logDir = await mkdtemp(join(tmpdir(), 'hsk-runner-api-'));
  let current = START_MS;
  const now = () => current;
  const store = await openStateStore({ dir: join(logDir, 'state'), nowMs: now() });
  const runner: RunnerApi = {
    mode: 'shadow', store, riskLimits: { dailyLossLimitUsdt: 25 },
    getMarket: () => ({ WETH: record(now()) }),
    withState: callback => callback(),
    captureArrival: async order => ({ arrivalReference: 2020, immediateQuote: {
      amountInRaw: order.amountInRaw, amountOutRaw: 50_000_000_000_000_000n,
    } }),
    ...overrides,
  };
  const server = createServer({ logDir, now, runner: withRunner ? runner : undefined });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(logDir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const get = (path: string) => fetch(`${origin}${path}`);
  const post = (path: string, payload: unknown, headers: Record<string, string> = {}) => fetch(`${origin}${path}`, {
    method: 'POST', body: JSON.stringify(payload), headers: {
      'Content-Type': 'application/json', 'X-HSK-Local': '1', ...headers,
    },
  });
  return { logDir, now, origin, store, get, post, advance: (ms: number) => { current += ms; } };
}

async function json(response: Response, status = 200) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

test('partial chat setting changes preserve a user disable and reject empty or unrecognized patches', async t => {
  const { post } = await fixture(t);
  const route = '/api/autogap/WETH';
  await json(await post(route, { enabled: true, entryEdgeBps: 90 }));
  await json(await post(route, { enabled: false }));
  const { config } = await json(await post(route, { clipUsdt: 30 }));
  assert.deepEqual([config.enabled, config.entryEdgeBps, config.clipUsdt], [false, 90, 30]);
  await json(await post(route, {}), 400);
  await json(await post(route, { budgetUsdt: 99 }), 400);
});

test('backtests of an asset that is off replay both settings as if on unless enabled is given', async t => {
  const { post } = await fixture(t);
  const route = '/api/autogap/WETH/backtest';
  // WETH starts off. A settings question compares both settings switched on.
  const assumed = await json(await post(route, { cooldownMs: 1_800_000 }));
  assert.equal(assumed.assumedEnabled, true);
  assert.ok(assumed.current.buys > 0 && assumed.proposed.buys > 0);
  // Switching on is compared with staying off.
  const switchOn = await json(await post(route, { enabled: true, cooldownMs: 1_800_000 }));
  assert.equal(switchOn.assumedEnabled, undefined);
  assert.equal(switchOn.current.buys, 0);
  assert.ok(switchOn.proposed.buys > 0);
  assert.equal(switchOn.proposed.totalPnlUsdt, assumed.proposed.totalPnlUsdt);
  // With WETH on, an explicit switch-off replays as off.
  await json(await post('/api/autogap/WETH', { enabled: true }));
  const switchOff = await json(await post(route, { enabled: false }));
  assert.equal(switchOff.assumedEnabled, undefined);
  assert.ok(switchOff.current.buys > 0);
  assert.equal(switchOff.proposed.buys, 0);
});

test('drafts use monitor wait estimates, confirm explicitly and record arrival benchmarks', async t => {
  const { logDir, origin, get, post, now, advance } = await fixture(t);
  const history = [record(now() - HOUR), record(now())];
  await writeFile(join(logDir, '2026-11-26.jsonl'), formatJsonl(history));
  const draft = await json(await post('/api/orders/draft', INPUT, { Origin: origin }));
  assert.equal(draft.estimateWait.source, 'monitor');
  assert.equal(draft.estimateWait.probability, 1);
  assert.equal(draft.estimateWait.medianWaitMs, 0);
  assert.equal(draft.amountInRaw, '100000000');
  assert.equal(draft.worstEdgeBps, -30);
  assert.deepEqual(await json(await get('/api/orders')), []);
  await json(await post(`/api/orders/${draft.id}/confirm`, { confirm: false }), 400);
  const order = await json(await post(`/api/orders/${draft.id}/confirm`, { confirm: true }));
  assert.equal(order.status, 'active');
  assert.equal(order.progress, 0);
  assert.equal(order.thresholdBps, 50);
  assert.deepEqual(await json(await get('/api/orders')), [order]);
  assert.equal((await json(await get('/api/market'))).WETH.stale, false);
  advance(45_000);
  const report = await json(await get(`/api/reports/${order.id}`));
  assert.ok(Math.abs(report.benchmarkPrices.immediate - 2000) < 1e-9);
  assert.equal(report.benchmarkPrices.arrivalReference, 2020);
  assert.ok(Math.abs(report.benchmarkPrices.hourlyEqualClips - 2000) < 1e-9);
  assert.equal(report.referenceCoveredMs, 30_000);
  assert.equal(report.fillCount, 0);
  await json(await post(`/api/orders/${order.id}/cancel`, {}));
  assert.equal((await json(await get(`/api/orders/${order.id}`))).status, 'cancelled');
});

test('expired or cancelled drafts cannot be activated', async t => {
  const { get, post, advance } = await fixture(t);
  const draft = await json(await post('/api/orders/draft', INPUT));
  assert.equal(draft.estimateWait.source, 'research');
  advance(15 * 60_000);
  assert.deepEqual(await json(await post(`/api/orders/${draft.id}/confirm`, { confirm: true }), 410),
    { error: 'draft expired' });
  const other = await json(await post('/api/orders/draft', INPUT));
  await json(await post(`/api/orders/${other.id}/cancel`, {}));
  await json(await post(`/api/orders/${other.id}/confirm`, { confirm: true }), 404);
  assert.deepEqual(await json(await get('/api/orders')), []);
});

test('a 10 percent buy premium at reference 100 admits 110 and rejects higher prices', async t => {
  const { post, store } = await fixture(t, true, { getMarket: () => ({ WETH: { ...record(START_MS), refMid: 100 } }) });
  const draft = await json(await post('/api/orders/draft', { ...INPUT, amountUsdt: 55, maxPremiumPct: 10, forceCompleteAtDeadline: true }));
  assert.equal(draft.worstEdgeBps, -909);
  await json(await post(`/api/orders/${draft.id}/confirm`, { confirm: true }));
  const order = store.state.orders[draft.id];
  assert.ok(order.kind === 'smart');
  const snapshot = { asset: 'WETH' as const, block: '0x1', timestampMs: order.deadlineMs, refMid: 100,
    referenceReliable: true, poolMid: 110, prevPoolMid: null };
  for (const price of [110, 110.0001, 111]) {
    const decision = await decide(order, snapshot, {
      quoteBuy: async (asset, input) => assetAmountAtPrice(asset, input, price),
      quoteSell: async () => assert.fail('unexpected sell'),
    }, { enginePaused: false, contractPaused: false, risk: { allowed: true, reasons: [] }, operatorGasOk: true });
    assert.equal(decision.reasonCode, price === 110 ? 'DEADLINE_EDGE_ACCEPTED' : 'EDGE_BELOW_THRESHOLD');
    if (price === 110) assert.equal(decision.minAmountOutRaw, 500_000_000_000_000_000n);
  }
});

test('rebalance converts each leg at its own side and accepts legacy basis-point limits', async t => {
  const market = record(START_MS);
  const { post } = await fixture(t, true, { getMarket: () => ({ WETH: market, WBTC: { ...market, asset: 'WBTC' } }) });
  const args = { holdings: { WETH: 1 }, targets: { WBTC: 100 } };
  const rebalance = (limit: object) => post('/api/orders/rebalance/draft', { ...args, ...limit }).then(response => json(response));
  const plan = await rebalance({ maxPremiumPct: 10 });
  assert.deepEqual(plan.drafts.map((draft: OrderDraft) => [draft.side, draft.worstEdgeBps]), [['sell', -1000], ['buy', -909]]);
  const legacy = await rebalance({ worstEdgeBps: -1000 });
  assert.deepEqual(legacy.drafts.map((draft: OrderDraft) => draft.worstEdgeBps), [-1000, -1000]);
});

test('a trailing stop starts below the confirmation reference and bounds its draft fallback', async t => {
  let market = { ...record(START_MS - 10_000), refMid: 100 };
  const { now, post, advance, store } = await fixture(t, true, { getMarket: () => ({ WETH: market }) });
  const draft = () => post('/api/orders/draft', { ...INPUT, deadlineHours: undefined, kind: 'trailing_stop',
    side: 'sell', trailingPct: 5 }).then(response => json(response));
  const fresh = await draft();
  const fallback = await draft();
  const bounded = await draft();
  const missing = await draft();
  assert.equal(fresh.initialStopPrice, 95);
  advance(1000);
  market = { ...record(now()), refMid: 94 };
  const confirm = (id: string) => post(`/api/orders/${id}/confirm`, { confirm: true }).then(response => json(response));
  const stop = await confirm(fresh.id);
  assert.equal(stop.peakRefPrice, 94);
  assert.equal(stop.triggerRefPrice, 89.30);
  const decision = await decide(store.state.orders[fresh.id], { asset: 'WETH', timestampMs: now(), poolMid: 94,
    refMid: 94, prevPoolMid: null, referenceReliable: true, block: '0x1' }, {
    quoteBuy: async () => assert.fail('unexpected buy'), quoteSell: async () => assert.fail('unexpected sell'),
  }, { enginePaused: false, contractPaused: false, risk: { allowed: true, reasons: [] }, operatorGasOk: true });
  assert.equal(decision.reasonCode, 'STOP_NOT_TRIGGERED');
  // This newer observation was delivered late and sampled before the draft was created.
  market = { ...record(START_MS - 5000), refMid: 94, flags: { ...market.flags, unreliableReference: true } };
  assert.equal((await confirm(bounded.id)).triggerRefPrice, 89.30);
  market = { ...market, refMid: 97 };
  assert.equal((await confirm(fallback.id)).triggerRefPrice, 95);
  market = { ...market, refMid: 0 };
  assert.equal((await confirm(missing.id)).triggerRefPrice, 95);
});

test('live rebalance rejects supplied holdings and sizes exclusively from contract balances', async t => {
  const onChain = { USDT: 100_000_000n, WHSK: 0n, WETH: 0n, WBTC: 0n };
  let balances: typeof onChain | null = onChain;
  const { post, get } = await fixture(t, true, { mode: 'live', balances: () => balances });
  const route = '/api/orders/rebalance/draft';
  const targets = { WETH: 100 };
  const fake = { targets, holdings: { USDT: 1000 } };
  assert.match((await json(await post(route, fake), 400)).error, /executor contract balances/);
  assert.deepEqual(await json(await get('/api/orders/drafts')), []);
  const { drafts, holdingsSource } = await json(await post(route, { targets }));
  assert.equal(holdingsSource, 'contract');
  assert.equal(drafts[0].amountUsdt, 100);
  balances = null;
  assert.match((await json(await post(route, fake), 400)).error, /executor contract balances/);
  await json(await post(route, { targets }), 409);
});

test('stop and DCA validation preserve their raw units and strategy defaults', async t => {
  const { get, post, store } = await fixture(t);
  await json(await post('/api/orders/draft', { ...INPUT, kind: 'stop' }), 400);
  await json(await post('/api/orders/draft', { ...INPUT, kind: 'dca', side: 'sell' }), 400);
  await json(await post('/api/orders/draft', { ...INPUT, worstEdgeBps: -1100 }), 400);
  const stop = await json(await post('/api/orders/draft', {
    asset: 'WETH', amountUsdt: 100, kind: 'stop', side: 'sell', triggerRefPrice: 1980,
  }));
  assert.equal(stop.amountInRaw, '49504950495049504');
  assert.equal(stop.deadlineHours, 0.25);
  const activeStop = await json(await post(`/api/orders/${stop.id}/confirm`, { confirm: true }));
  assert.equal(activeStop.maxDiscountBps, 100);
  assert.equal(activeStop.triggerRefPrice, 1980);
  const dca = await json(await post('/api/orders/draft', { ...INPUT, kind: 'dca', deadlineHours: undefined }));
  const plan = await json(await post(`/api/orders/${dca.id}/confirm`, { confirm: true }));
  assert.equal(plan.windowMs, 20 * HOUR);
  assert.equal(plan.periodMs, 24 * HOUR);
  assert.equal(plan.nextRunMs, START_MS);
  assert.equal(store.state.plans[dca.id].usdtPerPeriodRaw, 100_000_000n);
  assert.equal((await json(await get('/api/orders'))).length, 2);
});

test('runner POST routes require a local header, matching origin and JSON', async t => {
  const { get, post, origin } = await fixture(t);
  await json(await fetch(`${origin}/api/engine/pause`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: '{}' }), 403);
  await json(await post('/api/engine/pause', {}, { Origin: 'http://evil.example', Host: 'evil.example' }), 403);
  await json(await post('/api/engine/pause', {}, { 'Content-Type': 'text/plain' }), 415);
  await json(await post('/api/engine/pause', undefined, { Origin: origin }), 400);
  await json(await post('/api/engine/pause', [], { Origin: origin }), 400);
  await json(await post('/api/agent/chat', {}, { Origin: 'http://evil.example' }), 403);
  // Task 09 wired the chat endpoint: an empty body is rejected with 503 when no OPENAI_API_KEY is
  // configured, or with 400 (missing sessionId/message) once a key exists in .env.
  const chat = await post('/api/agent/chat', {}, { Origin: origin });
  assert.ok([400, 503].includes(chat.status), `chat returned ${chat.status}`);
  await chat.body?.cancel();
  assert.equal((await json(await get('/api/risk'))).paused, false);
  assert.equal((await json(await post('/api/engine/pause', {}, { Origin: origin }))).paused, true);
  assert.equal((await json(await post('/api/engine/resume', {}))).paused, false);
  await json(await post('/api/autogap/WETH', { enabled: true, clipUsdt: 110 }), 400);
  await json(await post('/api/autogap/WETH', { enabled: true, maxInventoryUsdt: 20 }), 400);
  const config = await json(await post('/api/autogap/WETH', { enabled: true, entryEdgeBps: 90 }));
  assert.equal(config.config.enabled, true);
  assert.equal(config.config.entryEdgeBps, 90);
  assert.equal((await json(await get('/api/autogap'))).WETH.pnl.edgeCaptureUsdt, 0);
  assert.deepEqual(await json(await get('/api/fills')), []);
});

test('standalone API returns 503 for runner routes', async t => {
  const { get, post } = await fixture(t, false);
  for (const response of await Promise.all([
    ...['orders', 'fills', 'reports/example', 'scoreboard', 'autogap', 'risk'].map(path => get(`/api/${path}`)),
    ...['orders/draft', 'orders/example/confirm', 'orders/example/cancel', 'autogap/WETH',
      'engine/pause', 'engine/resume'].map(path => post(`/api/${path}`, {})),
  ])) {
    assert.deepEqual(await json(response, 503), { error: 'runner not running' });
  }
});
