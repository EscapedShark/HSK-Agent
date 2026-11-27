import assert from 'node:assert/strict';
import test from 'node:test';
import {
  custom, decodeFunctionData, encodeAbiParameters, encodeErrorResult, encodeEventTopics, encodeFunctionResult,
  erc20Abi, isAddressEqual, keccak256, parseAbiParameters, parseTransaction, stringToHex, toHex,
} from 'viem';
import type { Address, ContractFunctionArgs, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { agentExecutorAbi } from '../../src/exec/agentExecutorAbi.ts';
import { createContractExecutor, parseNotionalCap } from '../../src/exec/contract.ts';
import { marketDeployment } from '../../src/exec/deployment.ts';
import type { ExecutionRequest } from '../../src/exec/types.ts';
import { parseStateJson, stringifyJson } from '../../src/store/json.ts';
import { preflightRpc } from './preflight-fixture.ts';

const signer = privateKeyToAccount(generatePrivateKey());
const executorAddress = '0x2222222222222222222222222222222222222222';
const clock = Date.UTC(2026, 10, 26);
const reasonHash = keccak256(stringToHex('the decision'));
const buy: ExecutionRequest = {
  orderId: '用户-order-7', reasonHash, asset: 'WETH', side: 'buy', block: '0x123',
  amountInRaw: 20_000_000n, expectedOutRaw: 200n, minAmountOutRaw: 191n,
  quote: { amountInRaw: 20_000_000n, amountOutRaw: 200n },
};
const sell: ExecutionRequest = {
  ...buy, side: 'sell', amountInRaw: 200n, expectedOutRaw: 20_000_000n, minAmountOutRaw: 19_000_000n,
  quote: { amountInRaw: 200n, amountOutRaw: 20_000_000n },
};

type ExecuteArgs = ContractFunctionArgs<typeof agentExecutorAbi, 'nonpayable', 'execute'>;
type RpcMessage = Parameters<ReturnType<typeof preflightRpc>>[0];

async function exchange(options: {
  cap?: string; simulationError?: Error; estimate?: bigint; output?: bigint; simulatedOut?: bigint;
  paid?: bigint; reverted?: boolean; timeout?: boolean; foreignEvent?: boolean; lostBroadcast?: boolean;
  changedNonce?: boolean; resetFork?: boolean;
  tokenBalance?: bigint; receiptGate?: Promise<void>; atReceipt?: () => void;
} = {}) {
  const startup = preflightRpc({ operator: signer.address, executorAddress, tokenBalance: options.tokenBalance });
  const signed: ReturnType<typeof parseTransaction>[] = [];
  const calls: string[] = [];
  let latest: ExecuteArgs;
  let nonce = 8;
  let lastHash: Hex;
  let ready = false;

  async function request(message: RpcMessage) {
    const { method, params = [] } = message;
    if (method === 'eth_getTransactionCount') return toHex(ready && options.changedNonce ? nonce + 1 : nonce);
    if (!ready) return startup(message);
    calls.push(method);
    if (method === 'anvil_metadata' && options.resetFork) return { instanceId: '0x' + '03'.repeat(32) };
    if (method === 'eth_call') {
      const { to, from, data } = params[0] as { to: Address; from?: Address; data: Hex };
      if (isAddressEqual(to, executorAddress)) {
        const decoded = decodeFunctionData({ abi: agentExecutorAbi, data });
        assert.equal(decoded.functionName, 'execute');
        latest = decoded.args as ExecuteArgs;
        assert.equal(params[1], 'latest');
        assert.ok(isAddressEqual(from!, signer.address));
        if (options.simulationError) throw options.simulationError;
        return encodeFunctionResult({ abi: agentExecutorAbi, functionName: 'execute',
          result: options.simulatedOut ?? (latest[1] ? sell.expectedOutRaw : buy.expectedOutRaw) });
      }
      assert.equal(params[1], 'latest');
    }
    if (method === 'eth_estimateGas') return toHex(options.estimate ?? 100_001n);
    if (method === 'eth_gasPrice') return toHex(500_000_000_000n);
    if (method === 'eth_sendRawTransaction') {
      const serialized = params[0] as Hex;
      const tx = parseTransaction(serialized);
      assert.deepEqual(decodeFunctionData({ abi: agentExecutorAbi, data: tx.data! }).args, latest);
      signed.push(tx);
      lastHash = keccak256(serialized);
      if (options.lostBroadcast) throw new Error('HTTP connection lost during broadcast');
      return lastHash;
    }
    if (method === 'eth_getTransactionReceipt') {
      assert.equal(params[0], lastHash);
      options.atReceipt?.();
      await options.receiptGate;
      if (options.timeout) return null;
      nonce++;
      const [pool, zeroForOne, amountIn, , , orderId, decision] = latest;
      const tokenIn = zeroForOne ? marketDeployment.pools.WETH.asset : marketDeployment.usdt;
      const executed = {
        address: options.foreignEvent ? pool : executorAddress,
        topics: encodeEventTopics({ abi: agentExecutorAbi, eventName: 'Executed', args: { orderId, pool } }),
        data: encodeAbiParameters(parseAbiParameters('bool, uint256, uint256, uint256, uint256, bool, int24, bytes32'),
          [zeroForOne, amountIn, options.output ?? (zeroForOne ? 20_000_010n : 203n), 5n, 0n, false, -1, decision]),
      };
      const transfer = {
        address: tokenIn,
        topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: executorAddress, to: pool } }),
        data: encodeAbiParameters([{ type: 'uint256' }], [options.paid ?? amountIn]),
      };
      return { from: signer.address, to: executorAddress, transactionHash: lastHash, blockNumber: '0x125',
        gasUsed: '0x1111', effectiveGasPrice: toHex(500_000_000_000n), status: options.reverted ? '0x0' : '0x1',
        logs: options.reverted ? [] : [transfer, executed] };
    }
    return startup(message);
  }
  const executor = await createContractExecutor({ rpcUrl: 'http://127.0.0.1:8545', chainId: 177, executorAddress,
    privateKeySource: () => signer, confirmMainnet: true, onPreflight: () => {},
    transport: custom({ request }, { retryCount: 0 }), now: () => clock, maxNotionalUsdt: options.cap,
    receiptTimeoutMs: options.timeout ? 30 : 1000 });
  ready = true;
  return { executor, signed, calls };
}

test('signs exact buys and sells with explicit sequential nonces and records receipt amounts and cost', async () => {
  const { executor, signed, calls } = await exchange({ paid: 137n });
  const journal: { txHash: string; nonce: number }[] = [];
  for (const [index, request] of [buy, sell].entries()) {
    const result = await executor.execute({ ...request, beforeBroadcast: async tx => {
      assert.equal(signed.length, index);
      journal.push(tx);
    } });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.simulated, false);
    assert.equal(result.evidence, 'anvil fork');
    assert.equal(result.amountInRaw, 137n);
    assert.deepEqual(parseStateJson(stringifyJson(result)), result);
    assert.equal(result.amountOutRaw, index ? 20_000_010n : 203n);
    assert.equal(result.chargedNotionalUsdtRaw, index ? '20000010' : '20000000');
    assert.equal(result.block, '0x125');
    assert.equal(result.gasUsed, '4369');
    assert.equal(result.feeWei, String(4369n * 500_000_000_000n));
    assert.deepEqual(journal[index], { txHash: result.txHash, nonce: index + 8 });
    const tx = signed[index];
    assert.equal(tx.chainId, 177);
    assert.equal(tx.nonce, 8 + index);
    assert.equal(tx.gas, 130_002n);
    assert.deepEqual(decodeFunctionData({ abi: agentExecutorAbi, data: tx.data! }).args, [
      marketDeployment.pools.WETH.address, Boolean(index), request.amountInRaw, request.minAmountOutRaw,
      BigInt(clock / 1000 + 120), keccak256(stringToHex(request.orderId)), reasonHash,
    ]);
  }
  assert.ok(calls.indexOf('eth_call') < calls.indexOf('eth_sendRawTransaction'));
});

test('decodes named guard reverts in simulation and skips them without latching', async () => {
  for (const errorName of ['InsufficientOutput', 'DailySwapLimit', 'TwapDeviation', 'IsPaused'] as const) {
    const simulationError = Object.assign(new Error('execution reverted'), {
      code: 3, data: encodeErrorResult({ abi: agentExecutorAbi, errorName }),
    });
    const { executor, signed, calls } = await exchange({ simulationError });
    for (let i = 1; i <= 4; i++) {
      const result = await executor.execute(buy);
      assert.equal(result.error, errorName);
      assert.equal(result.skipped, true);
      assert.ok(!result.blocked);
    }
    assert.equal(signed.length, 0);
    assert.ok(!calls.includes('eth_estimateGas'));
  }
});

test('unknown simulation errors still count; three consecutive failures latch until restart', async () => {
  const { executor, signed } = await exchange({ simulationError: new Error('upstream node failure') });
  for (let i = 1; i <= 3; i++) {
    const result = await executor.execute(buy);
    assert.ok(!result.skipped);
    assert.equal(!!result.blocked, i === 3);
  }
  assert.equal((await executor.execute(buy)).error, 'LIVE_EXECUTOR_BLOCKED');
  assert.equal(signed.length, 0);
});

test('only one in-flight transaction, including while waiting for its receipt', async () => {
  let release!: () => void;
  let waiting!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { waiting = resolve; });
  const { executor, signed } = await exchange({ receiptGate: gate, atReceipt: waiting, estimate: 500_000n });
  const first = executor.execute(buy);
  await started;
  try {
    const other = await executor.execute(sell);
    assert.equal(other.error, 'TRANSACTION_IN_FLIGHT');
    assert.equal(other.skipped, true);
    assert.equal(signed.length, 1);
  } finally { release(); }
  assert.ok((await first).ok);
  assert.equal(signed[0].gas, 600_000n);
});

test('reserves authorized notional, checks actual balance and honors a tighter runner budget', async () => {
  const capped = await exchange({ cap: '20' });
  assert.ok((await capped.executor.execute(buy)).ok);
  assert.equal((await capped.executor.execute(buy)).error, 'PROCESS_NOTIONAL_LIMIT');
  assert.equal(capped.signed.length, 1);
  const movedPrice = await exchange({ cap: '20', simulatedOut: 20_000_001n });
  assert.equal((await movedPrice.executor.execute(sell)).error, 'PROCESS_NOTIONAL_LIMIT');
  assert.equal(movedPrice.signed.length, 0);
  const runnerCap = await exchange();
  assert.equal((await runnerCap.executor.execute({ ...buy, remainingNotionalUsdtRaw: 19_999_999n })).error, 'PROCESS_NOTIONAL_LIMIT');
  assert.equal(runnerCap.signed.length, 0);
  const broke = await exchange({ tokenBalance: 0n });
  for (let i = 0; i < 4; i++) assert.equal((await broke.executor.execute(buy)).error, 'INSUFFICIENT_CONTRACT_BALANCE');
  assert.equal(broke.signed.length, 0);
});

test('mined reverts advance the nonce and three consecutive reverts stop further sends', async () => {
  const { executor, signed } = await exchange({ reverted: true });
  for (let i = 0; i < 3; i++) {
    const result = await executor.execute(buy);
    assert.equal(result.error, 'TRANSACTION_REVERTED');
    assert.ok(result.txHash);
    assert.equal(signed[i].nonce, i + 8);
    assert.equal(!!result.blocked, i === 2);
  }
  assert.ok((await executor.execute(buy)).blocked);
  assert.equal(signed.length, 3);
});

test('unresolved receipts and foreign Executed logs never permit a replacement send', async () => {
  for (const options of [{ timeout: true }, { foreignEvent: true }, { lostBroadcast: true }]) {
    const { executor, signed } = await exchange(options);
    const result = await executor.execute(buy);
    assert.equal(result.ok, false);
    assert.equal(result.uncertain, true);
    assert.ok(result.txHash);
    assert.ok(result.blocked);
    assert.equal((await executor.execute(buy)).error, 'LIVE_EXECUTOR_BLOCKED');
    assert.equal(signed.length, 1);
  }
});

test('redacts 64-hex data in errors returned to the runner', async () => {
  const secretLike = 'f8'.repeat(32);
  const { executor } = await exchange({ simulationError: new Error('RPC failed with ' + secretLike) });
  const result = await executor.execute(buy);
  assert.equal(result.ok, false);
  assert.match(result.error!, /\[REDACTED\]/);
  assert.ok(!result.error!.includes(secretLike));
});

test('decodes the selector supplied by a generic JSON-RPC server error', async () => {
  const data = encodeErrorResult({ abi: agentExecutorAbi, errorName: 'DailyNotionalLimit' });
  const simulationError = Object.assign(new Error('VM failed during call'), { code: -32002, data });
  const { executor, signed } = await exchange({ simulationError });
  assert.equal((await executor.execute(buy)).error, 'DailyNotionalLimit');
  assert.equal(signed.length, 0);
});

test('failed journal and unexpected operator nonce prevent submission', async () => {
  const { executor, signed } = await exchange();
  const result = await executor.execute({ ...buy, beforeBroadcast: async () => {
    throw new Error('journal unavailable ' + 'c'.repeat(64));
  } });
  assert.equal(result.error, 'journal unavailable [REDACTED]');
  assert.ok(result.blocked);
  assert.equal(result.uncertain, undefined);
  assert.ok((await executor.execute(buy)).blocked);
  assert.equal(signed.length, 0);
  const changed = await exchange({ changedNonce: true });
  assert.equal((await changed.executor.execute(buy)).error, 'OPERATOR_NONCE_MISMATCH');
  assert.equal(changed.signed.length, 0);
});

test('a fork reset with the same chain ID refuses the first send', async () => {
  const { executor, signed } = await exchange({ resetFork: true });
  assert.equal((await executor.execute(buy)).error, 'ANVIL_INSTANCE_CHANGED');
  assert.ok((await executor.execute(buy)).blocked);
  assert.equal(signed.length, 0);
});

test('notional parser rejects zero, ambiguous precision and uint256 overflow', () => {
  for (const bad of ['0', '-1', '1.0000001', '', 'Infinity', '1e2', '9'.repeat(78)]) {
    assert.throws(() => parseNotionalCap(bad));
  }
  assert.equal(parseNotionalCap('0.000001'), 1n);
});

test('expiry and a stop during journal persistence both prevent a broadcast', async () => {
  const { executor, signed } = await exchange();
  const expired = await executor.execute({ ...buy, referenceValidUntilMs: clock - 1 });
  assert.equal(expired.error, 'DECISION_NO_LONGER_CURRENT');
  const controller = new AbortController();
  const stopped = await executor.execute({ ...buy, signal: controller.signal, beforeBroadcast: async () => controller.abort() });
  assert.equal(stopped.skipped, true);
  assert.equal(signed.length, 0);
});
