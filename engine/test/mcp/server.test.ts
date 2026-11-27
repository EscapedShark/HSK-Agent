import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { AgentBackendError } from '../../src/agent/backend.ts';
import type { AgentBackend } from '../../src/agent/backend.ts';
import { dispatchTool, TOOL_DEFINITIONS } from '../../src/agent/tools.ts';
import {
  createMcpServer, DEFAULT_PROTOCOL_VERSION, DENIED_TOOLS, ENGLISH_DESCRIPTIONS, listMcpTools, SUPPORTED_PROTOCOL_VERSIONS,
} from '../../src/mcp/server.ts';

// Parsed JSON-RPC messages; the tests check their shape field by field.
type Message = Record<string, any>;

const HAN = /[\u3400-\u9fff\uf900-\ufaff]/;

function fakeBackend(overrides: Partial<AgentBackend> = {}) {
  const calls: [string, unknown?][] = [];
  const record = (name: string, result: unknown) => async (arg?: unknown) => {
    calls.push([name, arg]);
    return result;
  };
  const backend: AgentBackend = {
    getMarket: record('getMarket', { WETH: { poolMid: 2000.5, liquidityRaw: 123456789012345678901234567890n } }),
    estimateWait: record('estimateWait', { probability: 0.5 }),
    draftOrder: record('draftOrder', { id: 'draft-1' }),
    draftRebalance: record('draftRebalance', { drafts: [] }),
    listOrders: record('listOrders', []),
    cancelOrder: record('cancelOrder', { id: 'order-1', status: 'cancelled' }),
    getReport: record('getReport', {}),
    getScoreboard: record('getScoreboard', {}),
    getAutoGap: record('getAutoGap', {}),
    backtestAutoGap: record('backtestAutoGap', { deltaTotalUsdt: -1 }),
    getOpportunities: record('getOpportunities', { opportunities: [] }),
    proposeAutoGapChange: record('proposeAutoGapChange', { applied: false }),
    proposeLimitChange: record('proposeLimitChange', { applied: false }),
    getAiReview: record('getAiReview', null),
    safetyCheck: record('safetyCheck', { known: true }),
    ...overrides,
  };
  return { backend, calls };
}

/** Sends each line to a server over in-memory streams, ends the input and returns everything the server wrote. */
async function exchange(lines: readonly unknown[], backend: AgentBackend = fakeBackend().backend) {
  const written: string[] = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      written.push(String(chunk));
      done();
    },
  });
  const logs: string[] = [];
  const input = Readable.from(lines.map(line => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`));
  await createMcpServer({ backend, input, output, log: message => { logs.push(message); } }).closed;
  const text = written.join('');
  const messages: Message[] = text.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const byId = (id: unknown): Message => {
    const message = messages.find(item => !Array.isArray(item) && item.id === id);
    assert.ok(message, `no response with id ${JSON.stringify(id)}`);
    return message;
  };
  return { text, logs, messages, byId };
}

const request = (id: unknown, method: string, params?: unknown) =>
  ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const call = (id: unknown, name: string, args?: unknown) =>
  request(id, 'tools/call', args === undefined ? { name } : { name, arguments: args });

test('initialize echoes a supported protocol version and says that a human confirms', async () => {
  const unknownVersion = '1999-01-01';
  const versions = [...SUPPORTED_PROTOCOL_VERSIONS, unknownVersion];
  const { byId } = await exchange([
    ...versions.map((protocolVersion, index) => request(index, 'initialize',
      { protocolVersion, capabilities: {}, clientInfo: { name: 'test-client', version: '0.0.1' } })),
    request('bare', 'initialize'),
    request('ping', 'ping'),
  ]);

  versions.forEach((version, index) => {
    assert.equal(byId(index).result.protocolVersion, version === unknownVersion ? DEFAULT_PROTOCOL_VERSION : version);
  });
  const { result } = byId('bare');
  assert.equal(result.protocolVersion, '2025-06-18');
  assert.deepEqual(result.capabilities, { tools: {} });
  assert.deepEqual(result.serverInfo, { name: 'nunchi', version: '1.0.0' });
  assert.match(result.instructions, /take effect only after a human confirms them in the Nunchi dashboard/);
  assert.doesNotMatch(result.instructions, HAN);
  assert.deepEqual(byId('ping'), { jsonrpc: '2.0', id: 'ping', result: {} });
});

test('tools/list derives the tools from TOOL_DEFINITIONS, leaves out cancel_order and uses English descriptions',
  async t => {
    const { byId } = await exchange([request(1, 'tools/list', {})]);
    const tools: Message[] = byId(1).result.tools;

    assert.deepEqual([...DENIED_TOOLS], ['cancel_order']);
    assert.ok(!tools.some(tool => tool.name === 'cancel_order'));
    assert.deepEqual(tools.map(tool => tool.name),
      TOOL_DEFINITIONS.map(tool => tool.function.name).filter(name => !DENIED_TOOLS.has(name)));
    for (const tool of tools) {
      const definition = TOOL_DEFINITIONS.find(item => item.function.name === tool.name);
      assert.ok(definition);
      assert.deepEqual(Object.keys(tool), ['name', 'description', 'inputSchema']);
      assert.deepEqual(tool.inputSchema, JSON.parse(JSON.stringify(definition.function.parameters)));
      assert.equal(tool.description, ENGLISH_DESCRIPTIONS.get(tool.name) ?? definition.function.description);
    }
    for (const [name, description] of ENGLISH_DESCRIPTIONS) assert.doesNotMatch(description, HAN, name);
    assert.match(tools.find(tool => tool.name === 'get_market')?.description, /^Read live market data/);
    assert.match(tools.find(tool => tool.name === 'draft_order')?.description, /nothing trades until a human clicks Confirm/);
    for (const name of ['backtest_autogap', 'get_opportunities', 'draft_rebalance']) {
      assert.ok(tools.some(tool => tool.name === name && tool.description === ENGLISH_DESCRIPTIONS.get(name)));
    }

    // New tools fall back to their original description; name them in the report instead of failing the suite.
    const untranslated = tools.filter(tool => !ENGLISH_DESCRIPTIONS.has(tool.name)).map(tool => tool.name);
    if (untranslated.length) t.diagnostic(`MCP tools without an English description: ${untranslated.join(', ')}`);
  });

test('a tool missing from the English map keeps its original description, and denied tools stay hidden', () => {
  const parameters = { type: 'object', properties: {}, required: [], additionalProperties: false };
  const market = TOOL_DEFINITIONS.find(tool => tool.function.name === 'get_market');
  assert.ok(market);
  const tools = listMcpTools([
    { function: { name: 'future_tool', description: '以后添加的只读工具。', parameters } },
    { function: { name: 'cancel_order', description: 'Cancel an order.', parameters } },
    market,
  ]);
  assert.deepEqual(tools.map(tool => tool.name), ['future_tool', 'get_market']);
  assert.deepEqual(tools[0], { name: 'future_tool', description: '以后添加的只读工具。', inputSchema: parameters });
  assert.equal(tools[1].description, ENGLISH_DESCRIPTIONS.get('get_market'));
});

test('tools/call returns the backend result as bigint-safe JSON text', async () => {
  const { backend, calls } = fakeBackend();
  const { byId } = await exchange([
    call(1, 'get_market', { asset: 'WETH' }),
    call(2, 'list_orders'),
    call(3, 'get_market', { asset: null }),
  ], backend);

  assert.deepEqual(byId(1), { jsonrpc: '2.0', id: 1, result: { content: [{
    type: 'text', text: '{"WETH":{"poolMid":2000.5,"liquidityRaw":"123456789012345678901234567890"}}',
  }] } });
  assert.deepEqual(byId(2).result, { content: [{ type: 'text', text: '[]' }] });
  assert.equal(byId(3).result.isError, undefined);
  assert.deepEqual(calls, [['getMarket', 'WETH'], ['listOrders', undefined], ['getMarket', undefined]]);
});

test('validation errors, cancel_order and unknown tools return isError without reaching the backend', async () => {
  const { backend, calls } = fakeBackend();
  const invalidAsset = await dispatchTool(backend, 'get_market', '{"asset":"DOGE"}')
    .then(() => assert.fail('DOGE should be rejected'), (error: Error) => error.message);
  const { byId } = await exchange([
    call(1, 'get_market', { asset: 'DOGE' }),
    call(2, 'draft_order', { kind: 'stop', asset: 'WETH', side: 'sell', amount_usdt: 50 }),
    call(3, 'list_orders', { unexpected: true }),
    call(4, 'get_market', 'not an object'),
    call(5, 'cancel_order', { order_id: 'order-1' }),
    call(6, 'confirm_order', { order_id: 'order-1' }),
    request(7, 'tools/call', { arguments: {} }),
  ], backend);

  for (const id of [1, 2, 3, 4, 5, 6]) {
    const { result } = byId(id);
    assert.equal(result.isError, true);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    assert.ok(result.content[0].text.length > 0);
  }
  assert.equal(byId(1).result.content[0].text, invalidAsset);
  assert.match(byId(5).result.content[0].text, /^cancel_order is not available over MCP/);
  assert.match(byId(6).result.content[0].text, /^Unknown tool "confirm_order"/);
  assert.equal(byId(7).error.code, -32602);
  assert.deepEqual(calls, []);
});

test('engine errors keep their message and unexpected errors stay in the log', async () => {
  const { backend } = fakeBackend({
    getScoreboard: async () => { throw new AgentBackendError('connection'); },
    getAutoGap: async () => { throw new Error('EACCES: C:\\private\\state.json'); },
  });
  const { byId, logs } = await exchange([call(1, 'get_scoreboard', {}), call(2, 'get_autogap', {})], backend);

  assert.deepEqual(byId(1).result, {
    content: [{ type: 'text', text: new AgentBackendError('connection').message }], isError: true,
  });
  const hidden = byId(2).result;
  assert.equal(hidden.isError, true);
  assert.doesNotMatch(hidden.content[0].text, /private/);
  assert.ok(logs.some(line => line.includes('C:\\private\\state.json')));
});

test('an unknown method gets -32601 and invalid JSON gets -32700 with a null id', async () => {
  const { messages, byId } = await exchange([
    request(1, 'resources/list'),
    '{"jsonrpc":"2.0","id":2,"method":"ping"',
    request(3, 'ping'),
  ]);
  assert.deepEqual(byId(1), { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found: resources/list' } });
  assert.deepEqual(byId(null), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.deepEqual(byId(3), { jsonrpc: '2.0', id: 3, result: {} });
  assert.equal(messages.length, 3);
});

test('notifications get no response and run no tool', async () => {
  const { backend, calls } = fakeBackend();
  const { text } = await exchange([
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'test' } },
    { jsonrpc: '2.0', method: 'notifications/unknown' },
    { jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_market', arguments: { asset: 'WETH' } } },
    { jsonrpc: '2.0', id: 9, result: {} },
    '',
    '   ',
  ], backend);
  assert.equal(text, '');
  assert.deepEqual(calls, []);
});

test('malformed requests get -32600 and a batch gets one array of responses', async () => {
  const { messages, byId } = await exchange([
    { jsonrpc: '1.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', id: 2, method: 7 },
    { jsonrpc: '2.0', id: null, method: 'ping' },
    42,
    [],
    [request(3, 'ping'), { jsonrpc: '2.0', method: 'notifications/initialized' }, request(4, 'tools/list')],
    [{ jsonrpc: '2.0', method: 'notifications/initialized' }],
  ]);
  assert.equal(byId(1).error.code, -32600);
  assert.equal(byId(2).error.code, -32600);
  const anonymous = messages.filter(message => !Array.isArray(message) && message.id === null);
  assert.deepEqual(anonymous.map(message => message.error.code), [-32600, -32600, -32600]);
  const batches = messages.filter(message => Array.isArray(message));
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].map((message: Message) => message.id), [3, 4]);
  assert.deepEqual(batches[0][0].result, {});
  assert.ok(Array.isArray(batches[0][1].result.tools));
  assert.equal(messages.length, 6);
});
