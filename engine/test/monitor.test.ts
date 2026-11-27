import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { RpcClient } from '../src/chain/rpc.ts';
import type { RpcCall, RpcTransport } from '../src/chain/rpc.ts';
import { EXCHANGE_SOURCES, POOLS } from '../src/config.ts';
import { parseTicker } from '../src/feeds/index.ts';
import type { FeedSample } from '../src/feeds/index.ts';
import { createMonitor, formatJsonl, parseMonitorArgs, relativeBps } from '../src/monitor.ts';
import { parseMonitorLine } from '../src/summary.ts';

test('gap and edge basis points preserve direction and missing inputs', () => {
  assert.ok(Math.abs(relativeBps(101, 100)! - 100) < 1e-10);
  assert.ok(Math.abs(relativeBps(98, 100)! + 200) < 1e-10);
  assert.equal(relativeBps(100, 100), 0);
  assert.equal(relativeBps(null, 100), null);
  assert.equal(relativeBps(100, null), null);
  assert.equal(relativeBps(100, 0), null);
});

test('monitor CLI accepts decimal seconds and rejects malformed arguments', () => {
  assert.equal(parseMonitorArgs(['--once', '--interval', '1.001']).intervalMs, 1001);
  assert.equal(parseMonitorArgs(['--once']).once, true);
  assert.throws(() => parseMonitorArgs(['--interval', '0']), /positive seconds/);
  assert.throws(() => parseMonitorArgs(['--interval', '1.0001']), /millisecond precision/);
  assert.throws(() => parseMonitorArgs(['--out', '--once']), /requires a directory/);
  assert.throws(() => parseMonitorArgs(['--unknown']), /Unknown argument/);
});

test('one tick records all assets and isolates chain, feed, and cached oracle states', async () => {
  const chain = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'chain_block_30646775.json'), 'utf8')) as {
    blockNumber: number;
    blockTimestamp: number;
    calls: { to: string; data: string; block: string; result: string }[];
  };
  const exchanges = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'cex_tickers.json'), 'utf8')) as {
    sources: Record<string, { rawBody: string }>;
  };
  const block = `0x${chain.blockNumber.toString(16)}`;
  const responses = new Map(chain.calls.map(({ to, data, block, result }) =>
    [`${to}:${data}:${block}`, result]));
  let now = chain.blockTimestamp * 1000;
  let oracleCalls = 0;
  let blockAvailable = true;
  const transport: RpcTransport = async (_url, init) => {
    type Request = RpcCall & { id: number };
    const payload = JSON.parse(String(init.body)) as Request | Request[];
    function reply(request: Request) {
      const meta = { jsonrpc: '2.0', id: request.id };
      const error = { ...meta, error: { code: -32000, message: 'fixture response unavailable' } };
      if (request.method === 'eth_blockNumber') return blockAvailable ? { ...meta, result: block } : error;
      const [{ to, data }, pinnedBlock] = request.params;
      assert.equal(pinnedBlock, block);
      if (data === '0xfeaf968c') oracleCalls++;
      if (to === POOLS.WETH.address && data === '0x1a686502') return error;
      const result = responses.get(`${to.toLowerCase()}:${data}:${pinnedBlock}`);
      return result ? { ...meta, result } : error;
    }
    return Response.json(Array.isArray(payload) ? payload.map(reply).reverse() : reply(payload));
  };
  const monitor = createMonitor({
    rpc: new RpcClient({ transport, retries: 0 }),
    now: () => now,
    feeds: {
      async poll(): Promise<FeedSample[]> {
        return EXCHANGE_SOURCES.map(config => {
          const ticker = parseTicker(config, JSON.parse(exchanges.sources[`${config.source}_${config.symbol}`].rawBody), now);
          return config.source === 'kucoin'
            ? { config, status: 'backoff', ticker, error: 'fixture failure' }
            : { config, status: 'ok', ticker, error: null };
        });
      },
    },
  });

  const records = await monitor.collect();
  const [hsk, eth, btc] = records;
  assert.deepEqual(records.map(record => record.asset), ['WHSK', 'WETH', 'WBTC']);
  assert.ok(records.every(record => record.block === block && record.sources.length === 4));
  assert.deepEqual(hsk.flags.sourceErrors, [{
    source: 'kucoin', symbol: 'HSK-USDT', status: 'backoff', error: 'fixture failure',
  }]);
  assert.equal(eth.liquidity, null);
  assert.ok(eth.flags.rpcError && eth.quotes[0].buy && eth.poolMid);
  assert.equal(eth.sources.find(source => source.source === 'coinbase')?.quote, 'USD');
  assert.equal(btc.flags.rpcError, false);
  assert.equal(btc.quotes[0].buy?.amountOutRaw, '168250');
  assert.equal(btc.quotes[0].sell?.amountOutRaw, '99475881');
  assert.ok(Math.abs(btc.poolMid! - 59123.976301366005) < 1e-7);
  assert.equal(btc.refMid, 60611.45);
  assert.equal(btc.gapBps, relativeBps(btc.poolMid, btc.refMid));
  assert.equal(btc.quotes[0].buyEdgeBps, relativeBps(btc.refMid, btc.quotes[0].buy?.effectivePrice ?? null));
  assert.equal(btc.quotes[0].sellEdgeBps, relativeBps(btc.quotes[0].sell?.effectivePrice ?? null, btc.refMid));
  assert.equal(btc.oracle?.ageSeconds, '6124');
  assert.equal(btc.usdtOracle?.ageSeconds, '3816');
  assert.equal(oracleCalls, 4);

  const lines = formatJsonl(records).split('\n');
  assert.equal(lines.pop(), '');
  assert.deepEqual(lines.map(line => JSON.parse(line)), records);
  assert.deepEqual(lines.map(line => parseMonitorLine(line).asset), ['WHSK', 'WETH', 'WBTC']);

  now += 5000;
  blockAvailable = false;
  const failedTick = await monitor.collect();
  assert.ok(failedTick.every(record => record.flags.rpcError && record.block === null && record.poolMid === null));
  assert.ok(failedTick.every(record => record.refMid !== null && record.gapBps === null));
  assert.equal(failedTick[2].oracle?.ageSeconds, '6129');
  assert.equal(oracleCalls, 4);

  blockAvailable = true;
  now += 55_000;
  await monitor.collect();
  assert.equal(oracleCalls, 8);
});
