import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decodeAbiParameters, parseAbiParameters, toHex } from 'viem';
import type { Hex } from 'viem';
import { ASSETS } from '../../src/config.ts';
import { SELECTORS, encodeUint } from '../../src/chain/abi.ts';
import { readOracles } from '../../src/chain/oracles.ts';
import { readPools } from '../../src/chain/pools.ts';
import type { RpcCall } from '../../src/chain/rpc.ts';
import type { MarketDeployment } from '../../src/exec/deployment.ts';
import { loadDeployment } from '../../src/exec/deployment.ts';
import { createLiveQuoteProvider } from '../../src/orders/quotes.ts';
import { marketRpc } from '../../src/runner/market-rpc.ts';

const a = (n: number) => toHex(n, { size: 20 });
const testnet: MarketDeployment = {
  usdt: a(1), quoter: a(2),
  pools: { WHSK: { address: a(3), asset: a(4) }, WETH: { address: a(5), asset: a(6) },
    WBTC: { address: a(7), asset: a(8) } },
  oracles: { 'ETH/USD': a(9), 'BTC/USD': a(10), 'HSK/USD': a(11), 'USDT/USD': a(12) },
};
const words = (...values: bigint[]) => '0x' + values.map(value => encodeUint(value)).join('');

test('a custom deployment file is accepted only for 133 and must identify distinct venues', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hsk-venue-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'markets.json');
  await writeFile(file, JSON.stringify(testnet));
  const actual = loadDeployment(133, file);
  assert.deepEqual(actual.pools, testnet.pools);
  assert.equal(actual.quoter, testnet.quoter);
  assert.equal(actual.usdt, testnet.usdt);
  assert.deepEqual(Object.keys(actual.oracles).sort(), Object.keys(testnet.oracles).sort());
  assert.throws(() => loadDeployment(177, file), /only.*testnet/i);
  await writeFile(file, JSON.stringify({ ...testnet, quoter: testnet.usdt }));
  assert.throws(() => loadDeployment(133, file), /duplicate/i);
});

test('custom testnet monitor and order quotes use the configured pools, feeds, token pairs and pinned head', async t => {
  const url = 'https://offline.invalid';
  const rpcHead = '0xabc';
  const seen: string[] = [];
  function respond(call: RpcCall & { id: number }) {
    let result: string;
    if (call.method === 'eth_blockNumber') result = rpcHead;
    else {
      const [{ to, data }, block] = call.params;
      assert.equal(block, rpcHead);
      const selector = data.slice(0, 10);
      if (to === testnet.quoter) {
        assert.equal(selector, SELECTORS.quoteExactInputSingle);
        const [tokenIn, tokenOut, amount, fee, limit] = decodeAbiParameters(
          parseAbiParameters('address, address, uint256, uint24, uint160'), ('0x' + data.slice(10)) as Hex,
        );
        assert.equal(fee, 3000);
        assert.equal(limit, 0n);
        seen.push([tokenIn.toLowerCase(), tokenOut.toLowerCase(), amount].join(' '));
        result = words(amount + 1n, 1n << 95n, 0n, 100_000n);
      } else {
        seen.push(to.toLowerCase() + ' ' + selector);
        switch (selector) {
          case SELECTORS.slot0: result = words(1n << 95n, 0n, 0n, 0n, 0n, 0n, 1n); break;
          case SELECTORS.liquidity: result = words(1_000_000n); break;
          case SELECTORS.latestRoundData: result = words(1n, 100_000_000n, 5n, 5n, 1n); break;
          case SELECTORS.decimals: result = words(8n); break;
          default: throw new Error('Unexpected contract read');
        }
      }
    }
    return { jsonrpc: '2.0', id: call.id, result };
  }
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    assert.equal(input, url);
    const payload = JSON.parse(String(init.body));
    return Response.json(Array.isArray(payload) ? payload.map(respond) : respond(payload));
  });
  const client = marketRpc(url, testnet);
  const head = await client.getBlockNumber();
  const pools = await readPools(client, head, [20]);
  for (const pool of pools) assert.deepEqual(pool.errors, []);
  const feeds = await readOracles(client, head, 9n);
  for (const sample of Object.values(feeds)) assert.equal(sample.sample?.block, rpcHead);
  const quotes = createLiveQuoteProvider(client, head);
  assert.equal(await quotes.quoteBuy('WBTC', 123n), 124n);
  assert.equal(await quotes.quoteSell('WETH', 456n), 457n);
  const expected = [
    ...ASSETS.flatMap(asset => {
      const { address, asset: token } = testnet.pools[asset];
      return [address + ' ' + SELECTORS.slot0, address + ' ' + SELECTORS.liquidity,
        [testnet.usdt, token, 20_000_000n].join(' '), [token, testnet.usdt, 80_000_000n].join(' ')];
    }),
    ...Object.values(testnet.oracles).flatMap(feed => [feed + ' ' + SELECTORS.latestRoundData, feed + ' ' + SELECTORS.decimals]),
    [testnet.usdt, testnet.pools.WBTC.asset, 123n].join(' '),
    [testnet.pools.WETH.asset, testnet.usdt, 456n].join(' '),
  ];
  assert.deepEqual(seen.sort(), expected.sort());
});
