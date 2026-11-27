import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpAgentBackend } from '../../src/agent/backend.ts';
import { CHAIN_ID, POOLS } from '../../src/config.ts';

test('the local backend uses the documented read and draft/cancel endpoints', async () => {
  const calls: { path: string; method?: string; body?: unknown }[] = [];
  const backend = new HttpAgentBackend({
    fetch: async (url, options) => {
      assert.equal(typeof url, 'string');
      const target = new URL(url as string);
      assert.equal(target.origin, 'http://127.0.0.1:8787');
      assert.equal(new Headers(options?.headers).get('X-HSK-Local'), '1');
      assert.equal(options?.redirect, 'error');
      const path = target.pathname;
      const body = options?.body ? JSON.parse(options.body as string) : undefined;
      if (options?.method === 'POST') assert.equal(new Headers(options.headers).get('Content-Type'), 'application/json');
      calls.push({ path, method: options?.method, body });
      return Response.json({ id: 'draft-1', status: 'draft' });
    },
  });

  await backend.listOrders();
  const inputs = {
    kind: 'smart' as const, asset: 'WBTC' as const, side: 'buy' as const, amount_usdt: 50,
    deadline_hours: 24, max_premium_pct: 3, target_edge_bps: 50, confirm: true,
  };
  assert.deepEqual(await backend.draftOrder(inputs), {
    id: 'draft-1', status: 'draft', summary: '已生成订单草稿。只有在界面点击确认后，订单才会生效。',
  });
  await backend.cancelOrder('plan-1:1734398799');
  await backend.getReport('plan-1:1734398799');
  await backend.getScoreboard();
  await backend.getAutoGap();

  assert.deepEqual(calls, [
    { path: '/api/orders', method: 'GET', body: undefined },
    { path: '/api/orders/draft', method: 'POST', body: {
      kind: 'smart', asset: 'WBTC', side: 'buy', amountUsdt: 50, deadlineHours: 24,
      worstEdgeBps: -291, targetEdgeBps: 50,
    } },
    { path: '/api/orders/plan-1%3A1734398799/cancel', method: 'POST', body: {} },
    { path: '/api/reports/plan-1%3A1734398799', method: 'GET', body: undefined },
    { path: '/api/scoreboard', method: 'GET', body: undefined },
    { path: '/api/autogap', method: 'GET', body: undefined },
  ]);
  await assert.rejects(backend.cancelOrder('../draft-1/confirm'), /订单编号格式无效/);
  assert.equal(calls.length, 6);
});

test('stop and DCA drafts use the runner contract without silently accepting an unsupported cadence', async () => {
  const drafts: unknown[] = [];
  const backend = new HttpAgentBackend({ fetch: async (_, options) => {
    drafts.push(JSON.parse(options!.body as string));
    return Response.json({ id: 'draft-2', summary: '引擎草稿' });
  } });
  const dca = { kind: 'dca', side: 'buy', asset: 'WETH', amount_usdt: 20 } as const;
  await assert.rejects(backend.draftOrder({ ...dca, period_hours: 12 }), /只支持默认定投周期/);
  assert.equal(drafts.length, 0);
  const draft = await backend.draftOrder({ ...dca, period_hours: 24 });
  assert.equal(draft.periodHours, 24);
  assert.equal(draft.summary, '引擎草稿');

  await backend.draftOrder({
    kind: 'stop', side: 'sell', asset: 'WBTC', amount_usdt: 45, trigger_price: 90_000, max_premium_pct: 1.5,
  });
  assert.deepEqual(drafts, [
    { kind: 'dca', side: 'buy', asset: 'WETH', amountUsdt: 20 },
    { kind: 'stop', side: 'sell', asset: 'WBTC', amountUsdt: 45, triggerRefPrice: 90_000, worstEdgeBps: -150 },
  ]);
});

test('market output selects the requested asset and retains the 100 USDT tier and oracle age', async () => {
  const backend = new HttpAgentBackend({
    fetch: async url => {
      assert.equal(url, 'http://127.0.0.1:8787/api/market');
      return Response.json({
        WETH: {
          timestamp: '2026-11-26T01:00:00.000Z', ageSeconds: 31, stale: true,
          poolMid: 2600, refMid: 2590, gapBps: 38.6,
          flags: { noReference: false, unreliableReference: true },
          quotes: [
            { sizeUsdt: 50, buyEdgeBps: -41, sellEdgeBps: 35 },
            { sizeUsdt: 100, buyEdgeBps: -45, sellEdgeBps: 30 },
          ],
          oracle: { feed: 'ETH/USD', priceUsd: 2594, ageSeconds: '8' },
        },
        WBTC: { poolMid: 96_000 },
      });
    },
  });
  assert.deepEqual(await backend.getMarket('WETH'), {
    WETH: {
      timestamp: '2026-11-26T01:00:00.000Z', ageSeconds: 31, stale: true,
      poolMid: 2600, refMid: 2590, gapBps: 38.6, referenceReliable: false,
      quoteSizeUsdt: 100, buyEdgeBps: -45, sellEdgeBps: 30,
      oracle: { feed: 'ETH/USD', priceUsd: 2594, ageSecondsAtSample: '8' },
    },
  });
});

test('strategy/limit proposals and address checks make no local HTTP calls', async () => {
  const backend = new HttpAgentBackend({ fetch: async () => assert.fail('Unexpected HTTP request') });
  assert.deepEqual(await backend.proposeAutoGapChange({ asset: 'WETH', enabled: true, clip_usdt: 50 }), {
    asset: 'WETH', applied: false, changes: { enabled: true, clipUsdt: 50 },
    summary: '自动价差设置提案。请在界面核对并手动应用。',
  });
  const ownerInstructions = await backend.proposeLimitChange({
    max_swaps_per_day: 2, asset: 'WETH', max_buy_usdt: 50, max_sell_tokens: 0.02,
  });
  assert.match(ownerInstructions, /setDailyLimits.*2.*setPool.*WETH.*50 USDT.*0\.02 WETH.*MetaMask/);

  const known = POOLS.WETH.token0.address.toLowerCase();
  assert.deepEqual(await backend.safetyCheck(known), {
    known: true, chainId: CHAIN_ID, token: { symbol: 'WETH', ...POOLS.WETH.token0 }, lookalikeOf: [],
  });
  const shortenedMatch = `${known.slice(0, 6)}${'0'.repeat(32)}${known.slice(-4)}`;
  assert.deepEqual((await backend.safetyCheck(shortenedMatch)).lookalikeOf, ['WETH']);
  const typo = `${known.slice(0, -1)}1`;
  assert.deepEqual((await backend.safetyCheck(typo)).lookalikeOf, ['WETH']);
  assert.equal((await backend.safetyCheck(`0x${'0'.repeat(40)}`)).known, false);
});

test('local HTTP errors omit response details and requests time out even if fetch ignores abort', async () => {
  const text = 'Sensitive in either remote transport error or response body';
  const unavailable = new HttpAgentBackend({ fetch: async () => Response.json({ error: text }, { status: 503 }) });
  await assert.rejects(unavailable.listOrders(), { message: '本地引擎尚未提供此功能。' });

  const failing = new HttpAgentBackend({ fetch: async () => { throw new Error(text); } });
  await assert.rejects(failing.listOrders(), { message: '无法连接本地引擎，请检查引擎是否已启动。' });

  let signal: AbortSignal | null | undefined;
  const hanging = new HttpAgentBackend({ fetch: (_, options) => {
    signal = options?.signal;
    return new Promise<Response>(() => {});
  }, timeoutMs: 5 });
  await assert.rejects(hanging.listOrders(), { message: '本地引擎请求超时，请稍后重试。' });
  assert.equal(signal?.aborted, true);
});
