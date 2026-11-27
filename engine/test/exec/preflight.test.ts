import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { custom, isAddressEqual } from 'viem';
import type { Address } from 'viem';
import { assertLivePreflight, expectedChainId, formatPreflight, readPreflight, validateMarketIdentity } from '../../src/exec/preflight.ts';
import { marketDeployment } from '../../src/exec/deployment.ts';
import { preflightRpc } from './preflight-fixture.ts';

const executorAddress: Address = '0x2222222222222222222222222222222222222222';
const operator: Address = '0x3333333333333333333333333333333333333333';
const stranger: Address = '0x4444444444444444444444444444444444444444';
const live = { chainId: 177, operatorAddress: operator, confirmMainnet: true };
type Fixtures = Partial<Parameters<typeof preflightRpc>[0]>;

function inspect(fixture: Fixtures = {}, rpcUrl = 'http://127.0.0.1:8545') {
  const request = preflightRpc({ operator, executorAddress, ...fixture });
  return readPreflight({ rpcUrl, executorAddress, transport: custom({ request }, { retryCount: 0 }) });
}

test('read-only inspection reports actual executor, limits, balances and both pool tokens', async () => {
  const snapshot = await inspect({ swaps: 2n });
  const summary = JSON.parse(formatPreflight(snapshot, operator));
  assert.equal(summary.executorAddress, executorAddress);
  assert.equal(summary.operator, operator);
  assert.equal(summary.signerAddress, operator);
  assert.equal(summary.evidence, 'anvil fork');
  assert.equal(summary.forkIdentity, '0x' + '02'.repeat(32));
  assert.equal(summary.chainId, 177);
  assert.equal(summary.operatorHsk, '1');
  assert.equal(summary.paused, false);
  assert.equal(summary.daily.swaps, '2');
  assert.equal(summary.daily.maxNotionalUsdt, '1000000000');
  assert.equal(summary.balances.USDT, String(10n ** 25n));
  assert.equal(summary.pools.WETH.maxUsdtIn, '100000000');
  assert.equal(summary.pools.WETH.fee, 3000);
  assert.ok(isAddressEqual(summary.pools.WETH.token0, marketDeployment.pools.WETH.asset));
  assert.ok(isAddressEqual(summary.pools.WETH.token1, marketDeployment.usdt));
  assert.doesNotThrow(() => assertLivePreflight(snapshot, live));
});

test('live validation checks actual chain, explicit mainnet confirmation and both roles', async () => {
  const mainnet = await inspect({}, 'https://mainnet.hsk.xyz');
  assert.equal(mainnet.evidence, 'mainnet live');
  assert.throws(() => assertLivePreflight(mainnet, { ...live, chainId: 133 }), /wrong chain/i);
  assert.throws(() => assertLivePreflight(mainnet, { ...live, confirmMainnet: false }), /--confirm-mainnet/);
  assert.throws(() => assertLivePreflight(mainnet, { ...live, operatorAddress: stranger }), /operator/i);
  assert.throws(() => assertLivePreflight(mainnet, { ...live, ownerAddress: stranger }), /owner/i);
  const fork = await inspect();
  assert.throws(() => assertLivePreflight(fork, { ...live, confirmMainnet: false }), /--confirm-mainnet/);
  const testnet = await inspect({ chainId: 133 }, 'https://testnet.hsk.xyz');
  assert.equal(testnet.evidence, 'testnet');
  assert.doesNotThrow(() => assertLivePreflight(testnet, { ...live, chainId: 133, confirmMainnet: false }));
});

test('unsupported chain and missing executor code abort inspection', async () => {
  await assert.rejects(inspect({ chainId: 1 }), /unsupported chain/i);
  await assert.rejects(inspect({ code: '0x' }), /no executor code/i);
  await assert.rejects(inspect({ forked: false }), /must be forked/i);
  const noIdentity = await inspect({ instanceId: '' });
  assert.throws(() => assertLivePreflight(noIdentity, live), /instanceId/);
});

test('canonical RPC hosts reject conflicting configured chain IDs', () => {
  assert.throws(() => expectedChainId('https://testnet.hsk.xyz', 177), /HSK_CHAIN_ID/);
  assert.throws(() => expectedChainId('https://mainnet.hsk.xyz', 133), /HSK_CHAIN_ID/);
  assert.equal(expectedChainId('https://testnet.hsk.xyz'), 133);
  assert.equal(expectedChainId('http://127.0.0.1:8545'), 177);
  assert.equal(expectedChainId('https://example.invalid/rpc', 133), 133);
});

test('paused, unaffordable gas, pending nonce and exhausted daily allowance refuse live startup', async () => {
  for (const [fixture, message] of [
    [{ paused: true }, /paused/i],
    [{ operatorBalance: 0n }, /gas/i],
    [{ pendingNonce: 1 }, /pending transaction/i],
    [{ swaps: 50n }, /daily limits/i],
  ] as const) {
    const snapshot = await inspect(fixture);
    assert.throws(() => assertLivePreflight(snapshot, live), message);
  }
});

test('inspection survives unconfigured testnet, but live startup rejects missing tokens and wrong pool identity', async () => {
  const testnet = await inspect({ chainId: 133, poolEnabled: false, usdt: stranger, missingCodeAt: stranger });
  assert.equal(testnet.balances.USDT, null);
  assert.equal(testnet.pools.WETH.enabled, false);
  assert.throws(() => assertLivePreflight(testnet, { ...live, chainId: 133 }), /USDT/);
  const disabled = await inspect({ poolEnabled: false });
  assert.doesNotThrow(() => validateMarketIdentity(disabled));
  assert.throws(() => assertLivePreflight(disabled, live), /allowlist/);
  const mismatched = await inspect({ poolToken1: stranger });
  assert.throws(() => assertLivePreflight(mismatched, live), /pool tokens/i);
  assert.throws(() => validateMarketIdentity(mismatched), /pool tokens/i);
});

test('RPC error details are redacted even for failed read-only inspection', async () => {
  const sensitive = 'af'.repeat(32);
  const transport = custom({ request: async () => {
    throw new Error(`RPC error 0x${sensitive} ${sensitive}`);
  } }, { retryCount: 0 });
  await assert.rejects(readPreflight({ executorAddress, rpcUrl: 'https://mainnet.hsk.xyz', transport }), error =>
    error instanceof Error && error.message.includes('[REDACTED]') && !error.message.includes(sensitive));
});

test('check-executor is read-only and the live CLI prints pre-flight then refuses an unconfirmed chain 177', async () => {
  const fixtureKey = generatePrivateKey();
  const signer = privateKeyToAccount(fixtureKey).address;
  const request = preflightRpc({ operator: signer, executorAddress });
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const calls = JSON.parse(payload);
    const replies = await Promise.all((Array.isArray(calls) ? calls : [calls]).map(async call => {
      requests.push(call.method);
      try {
        return { jsonrpc: '2.0', id: call.id, result: await request(call) };
      } catch {
        return { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'Unexpected method' } };
      }
    }));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(Array.isArray(calls) ? replies : replies[0]));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const listener = server.address();
    assert.ok(listener && typeof listener !== 'string');
    const script = fileURLToPath(new URL('../../scripts/check-executor.ts', import.meta.url));
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script,
      '--rpc', `http://127.0.0.1:${listener.port}`, '--executor', executorAddress,
    ], { env: { SystemRoot: process.env.SystemRoot, HSK_CHAIN_ID: '177', OPERATOR_PRIVATE_KEY: 'invalid' } });
    const summary = JSON.parse(stdout);
    assert.equal(stderr, '');
    assert.equal(summary.executorAddress, executorAddress);
    assert.equal(summary.operatorHsk, '1');
    assert.equal(summary.evidence, 'anvil fork');
    const runner = fileURLToPath(new URL('../../src/runner/run.ts', import.meta.url));
    await assert.rejects(promisify(execFile)(process.execPath, [runner,
      '--mode', 'live', '--rpc', `http://127.0.0.1:${listener.port}`, '--executor', executorAddress, '--once',
    ], { env: { SystemRoot: process.env.SystemRoot, HSK_CHAIN_ID: '177', OPERATOR_PRIVATE_KEY: fixtureKey } }), error => {
      const failure = error as Error & { code: number; stderr: string; stdout: string };
      assert.ok(!failure.stdout.includes(fixtureKey) && !failure.stderr.includes(fixtureKey), 'Unexpected signing material in CLI output');
      assert.equal(failure.code, 1);
      assert.match(failure.stderr, /--confirm-mainnet/);
      const preflight = JSON.parse(failure.stdout);
      assert.equal(preflight.signerAddress, signer);
      assert.equal(preflight.operator, signer);
      assert.equal(preflight.chainId, 177);
      return true;
    });
    assert.ok(requests.includes('eth_call'));
    assert.ok(requests.every(method => !/send|sign/i.test(method)));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
