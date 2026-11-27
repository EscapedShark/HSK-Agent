import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBackend } from '../../src/agent/backend.ts';
import { dispatchTool, TOOL_DEFINITIONS, ToolInputError } from '../../src/agent/tools.ts';

function fakeBackend() {
  const calls: [string, unknown?][] = [];
  const record = (name: string, result: unknown) => async (arg?: unknown) => {
    calls.push([name, arg]);
    return result;
  };
  const backend: AgentBackend = {
    getMarket: record('getMarket', { poolMid: 100 }),
    estimateWait: record('estimateWait', { probability: 0.75 }),
    draftOrder: record('draftOrder', { draftId: 'draft-1', active: false }),
    listOrders: record('listOrders', []),
    cancelOrder: record('cancelOrder', { cancelled: true }),
    getReport: record('getReport', {}),
    getScoreboard: record('getScoreboard', {}),
    getAutoGap: record('getAutoGap', {}),
    getOpportunities: record('getOpportunities', { opportunities: [] }),
    backtestAutoGap: record('backtestAutoGap', { deltaTotalUsdt: 1 }),
    proposeAutoGapChange: record('proposeAutoGapChange', { applied: false }),
    proposeLimitChange: record('proposeLimitChange', '在 MetaMask 核对限额。'),
    getAiReview: record('getAiReview', { review: null }),
    draftRebalance: record('draftRebalance', { plan: {} }),
    safetyCheck: record('safetyCheck', { known: true }),
  };
  return { backend, calls };
}

test('strict tool schemas expose exactly the permitted capabilities', () => {
  assert.deepEqual(TOOL_DEFINITIONS.map(tool => tool.function.name), [
    'get_market', 'estimate_wait', 'draft_order', 'draft_rebalance', 'list_orders', 'cancel_order', 'get_report',
    'get_scoreboard', 'get_autogap', 'get_opportunities', 'backtest_autogap', 'propose_autogap_change', 'propose_limit_change',
    'get_ai_review', 'safety_check',
  ]);
  for (const { type, function: { strict, parameters } } of TOOL_DEFINITIONS) {
    assert.equal(type, 'function');
    assert.equal(strict, true);
    assert.equal(parameters.type, 'object');
    assert.equal(parameters.additionalProperties, false);
    assert.deepEqual(parameters.required, Object.keys(parameters.properties));
  }
  const market = TOOL_DEFINITIONS.find(tool => tool.function.name === 'get_market');
  assert.deepEqual(market?.function.parameters.properties.asset.type, ['string', 'null']);
  assert.ok(market?.function.parameters.properties.asset.enum?.includes(null));
  const properties = (name: string) => TOOL_DEFINITIONS.find(tool => tool.function.name === name)!.function.parameters.properties;
  assert.ok(properties('propose_autogap_change').enabled);
  assert.deepEqual(properties('backtest_autogap'), properties('propose_autogap_change'));
});

test('dispatch normalizes nullable arguments and preserves valid zero and false proposals', async () => {
  const { backend, calls } = fakeBackend();
  assert.deepEqual(await dispatchTool(backend, 'get_market', '{"asset":null}'), { poolMid: 100 });
  assert.deepEqual(await dispatchTool(backend, 'estimate_wait',
    '{"asset":"WETH","side":"sell","edge_bps":-10,"horizon_hours":24}'), { probability: 0.75 });
  assert.deepEqual(await dispatchTool(backend, 'get_report', '{"order_id":"plan-DCA:128"}'), {});
  assert.deepEqual(await dispatchTool(backend, 'propose_autogap_change',
    '{"asset":"WETH","enabled":false,"clip_usdt":null,"entry_edge_bps":0}'), { applied: false });
  assert.equal(await dispatchTool(backend, 'propose_limit_change',
    '{"asset":"WETH","max_buy_usdt":0,"max_swaps_per_day":0}'), '在 MetaMask 核对限额。');
  assert.deepEqual(await dispatchTool(backend, 'propose_autogap_change',
    '{"asset":"WBTC","cooldown_minutes":30,"stop_loss_bps":200}'), { applied: false });
  assert.deepEqual(await dispatchTool(backend, 'get_ai_review', '{}'), { review: null });
  assert.deepEqual(await dispatchTool(backend, 'get_opportunities', '{}'), { opportunities: [] });
  assert.deepEqual(await dispatchTool(backend, 'backtest_autogap', '{"asset":"WBTC","enabled":true,"take_profit_edge_bps":0}'), { deltaTotalUsdt: 1 });

  assert.deepEqual(calls, [
    ['getMarket', undefined],
    ['estimateWait', { asset: 'WETH', side: 'sell', edge_bps: -10, horizon_hours: 24 }],
    ['getReport', 'plan-DCA:128'],
    ['proposeAutoGapChange', { asset: 'WETH', enabled: false, entry_edge_bps: 0 }],
    ['proposeLimitChange', { asset: 'WETH', max_buy_usdt: 0, max_swaps_per_day: 0 }],
    ['proposeAutoGapChange', { asset: 'WBTC', cooldown_minutes: 30, stop_loss_bps: 200 }],
    ['getAiReview', undefined],
    ['getOpportunities', undefined],
    ['backtestAutoGap', { asset: 'WBTC', enabled: true, take_profit_edge_bps: 0 }],
  ]);
});

test('invalid tool names and malformed arguments never reach the backend', async () => {
  const { backend, calls } = fakeBackend();
  const invalid = [
    ['confirm_order', '{}'], ['sign_transaction', '{}'], ['__proto__', '{}'],
    ['list_orders', 'not JSON'], ['list_orders', '[]'], ['list_orders', '{"__proto__":{}}'],
    ['get_market', '{"asset":"DOGE"}'], ['get_market', '{"asset":42}'],
    ['cancel_order', '{}'], ['cancel_order', '{"order_id":"../escape"}'],
    ['estimate_wait', '{"asset":"WETH","side":"buy","edge_bps":1e309,"horizon_hours":24}'],
    ['safety_check', '{"token_address":"invalid-input"}'],
    ['propose_autogap_change', '{"asset":"WETH","enabled":"true"}'],
    ['propose_autogap_change', '{"asset":"WETH","enabled":null}'],
    ['propose_autogap_change', '{"asset":"WETH","entry_edge_bps":-10}'],
    ['propose_autogap_change', '{"asset":"WETH","take_profit_edge_bps":0.5}'],
    ['propose_autogap_change', '{"asset":"WETH","clip_usdt":101}'],
    ['propose_autogap_change', '{"asset":"WETH","clip_usdt":60,"max_inventory_usdt":40}'],
    ['propose_autogap_change', '{"asset":"WETH","cooldown_minutes":0}'],
    ['propose_autogap_change', '{"asset":"WETH","stop_loss_bps":10}'],
    ['propose_autogap_change', '{"asset":"WETH","stop_loss_bps":150.5}'],
    ['get_opportunities', '{"scan":true}'],
    ['backtest_autogap', '{"asset":"WETH"}'],
    ['backtest_autogap', '{"asset":"WETH","enabled":"false"}'],
    ['backtest_autogap', '{"asset":"WETH","clip_usdt":60,"max_inventory_usdt":40}'],
    ['propose_limit_change', '{"max_buy_usdt":1}'],
    ['propose_limit_change', '{"max_swaps_per_day":1.5}'],
    ['draft_rebalance', '{"target_usdt_pct":60,"target_weth_pct":30}'],
    ['draft_order', '{"kind":"take_profit","asset":"WETH","side":"buy","amount_usdt":50,"trigger_price":2000}'],
    ['draft_order', '{"kind":"trailing_stop","asset":"WETH","side":"sell","amount_usdt":50}'],
    ['draft_order', '{"kind":"buy_dip","asset":"WETH","side":"buy","amount_usdt":50,"trigger_price":1500,"trailing_pct":5}'],
  ];
  for (const [name, argumentsJson] of invalid) {
    await assert.rejects(dispatchTool(backend, name, argumentsJson), ToolInputError);
  }
  assert.deepEqual(calls, []);
});

test('draft dispatch validates order-specific settings and only creates a draft', async () => {
  const { backend, calls } = fakeBackend();
  const base = { kind: 'smart', asset: 'WETH', side: 'buy', amount_usdt: 50 };
  for (const changes of [
    { amount_usdt: 19 }, { amount_usdt: 100_001 }, { deadline_hours: 169 }, { target_edge_bps: 0.5 },
    { trigger_price: 1 }, { period_hours: 24 }, { side: 'sell', max_premium_pct: 10.5 },
    { kind: 'stop', side: 'sell' }, { kind: 'stop', trigger_price: 100 },
    { kind: 'stop', side: 'sell', trigger_price: 1e10 },
    { kind: 'stop', side: 'sell', trigger_price: 100, deadline_hours: 1 },
    { kind: 'dca', side: 'sell' }, { kind: 'dca', deadline_hours: 25 },
  ]) {
    await assert.rejects(dispatchTool(backend, 'draft_order', JSON.stringify({ ...base, ...changes })), ToolInputError);
  }
  assert.deepEqual(calls, []);

  const stop = { ...base, kind: 'stop', side: 'sell', trigger_price: 100, max_premium_pct: 0.3 };
  const dca = { ...base, kind: 'dca', period_hours: 48 };
  for (const order of [base, stop, dca]) {
    assert.deepEqual(await dispatchTool(backend, 'draft_order', JSON.stringify(order)), { draftId: 'draft-1', active: false });
  }
  assert.deepEqual(calls, [['draftOrder', base], ['draftOrder', stop], ['draftOrder', dca]]);
});
