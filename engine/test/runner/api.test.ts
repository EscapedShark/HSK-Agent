import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { RunnerApi } from '../../src/api/runner.ts';
import { createServer } from '../../src/api/server.ts';
import { POOLS } from '../../src/config.ts';
import { formatJsonl } from '../../src/monitor.ts';
import type { MonitorRecord } from '../../src/monitor.ts';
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

async function fixture(t: TestContext, withRunner = true) {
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
