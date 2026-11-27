import {
  BaseError, ContractFunctionRevertedError, createPublicClient, decodeErrorResult, encodeFunctionData, erc20Abi,
  getAddress, http, keccak256, maxUint256, numberToHex, parseEther, parseEventLogs, parseUnits, stringToHex,
} from 'viem';
import type { Address, Hex, TransactionReceipt, Transport } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { DECISION_DEFAULTS } from '../orders/config.ts';
import { agentExecutorAbi } from './agentExecutorAbi.ts';
import { marketDeployment } from './deployment.ts';
import type { MarketDeployment } from './deployment.ts';
import { assertLivePreflight, formatPreflight, liveRpcSchema, readPreflight } from './preflight.ts';
import { createOperatorAccount, redactError } from './security.ts';
import type { ExecutionRequest, ExecutionResult, Executor } from './types.ts';

interface ContractOptions {
  rpcUrl: string;
  chainId: number;
  executorAddress: Address;
  privateKeySource?: () => PrivateKeyAccount;
  maxNotionalUsdt?: number | string;
  confirmMainnet?: boolean;
  ownerAddress?: string;
  deployment?: MarketDeployment;
  onPreflight?: (summary: string) => void;
  transport?: Transport;
  now?: () => number;
  receiptTimeoutMs?: number;
}

export function parseNotionalCap(value: string | number = 100): bigint {
  const text = String(value);
  if (!/^\d{1,78}(?:\.\d{1,6})?$/.test(text)) {
    throw new Error('--max-notional-usdt requires a positive USDT amount with up to six decimals');
  }
  const raw = parseUnits(text, 6);
  if (raw === 0n || raw > maxUint256) throw new Error('--max-notional-usdt is outside the uint256 USDT range');
  return raw;
}

function errorReason(error: unknown) {
  const reverted = error instanceof BaseError
    ? error.walk(cause => cause instanceof ContractFunctionRevertedError)
    : undefined;
  if (reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName) {
    return reverted.data.errorName;
  }
  // Some nodes attach the revert selector to a generic JSON-RPC server error.
  // In that case viem preserves the bytes but does not build a ContractFunctionRevertedError.
  if (error instanceof BaseError) {
    const raw = error.walk(cause => typeof cause === 'object' && cause !== null && 'data' in cause
      && typeof cause.data === 'string' && /^0x[0-9a-f]{8}$/i.test(cause.data));
    if (raw && 'data' in raw) {
      try {
        return decodeErrorResult({ abi: agentExecutorAbi, data: raw.data as Hex }).errorName;
      } catch { /* Unrecognized selector; retain the redacted diagnostic below. */ }
    }
  }
  return redactError(error);
}

/** The executor's own checks can reject a trade for a while: for a few minutes after another trader moves a pool
 * further than maxTwapDevTicks from its TWAP, when the pool moved between quote and simulation, at a daily cap, or
 * while the owner has paused it. A rejected simulation sends nothing and costs no gas, so it is reported as skipped
 * and does not count toward the three-failure stop. Mined reverts and unknown errors still count. */
const GUARD_REVERTS: ReadonlySet<string> = new Set([
  'TwapDeviation', 'OracleDeviation', 'InsufficientOutput', 'IsPaused', 'DailySwapLimit', 'DailyNotionalLimit',
  'AmountTooLarge', 'PoolNotEnabled', 'Expired',
]);

function failure(error: string, fields: Partial<ExecutionResult> = {}): ExecutionResult {
  return { ok: false, simulated: false, amountOutRaw: 0n, error, ...fields };
}

function receiptAmounts(receipt: TransactionReceipt, request: ExecutionRequest, executor: Address,
  pool: Address, tokenIn: Address, orderHash: Hex) {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const emitted = parseEventLogs({ abi: agentExecutorAbi, eventName: 'Executed', strict: true,
    logs: receipt.logs.filter(log => same(log.address, executor)) });
  const event = emitted[0]?.args;
  if (emitted.length !== 1 || !event || !same(event.orderId, orderHash) || !same(event.pool, pool)
    || !same(event.reasonHash, request.reasonHash) || event.zeroForOne !== (request.side === 'sell')
    || event.amountIn !== request.amountInRaw || event.amountOut < request.minAmountOutRaw) {
    throw new Error('EXECUTED_EVENT_MISMATCH');
  }
  // Executed.amountIn is the requested input. At the V3 price limit, the callback may pay less.
  const payments = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', strict: true,
    logs: receipt.logs.filter(log => same(log.address, tokenIn)) })
    .filter(({ args }) => same(args.from, executor) && same(args.to, pool));
  const paid = payments[0]?.args.value;
  if (payments.length !== 1 || paid === undefined || paid <= 0n || paid > request.amountInRaw) {
    throw new Error('EXECUTOR_PAYMENT_MISMATCH');
  }
  return { amountOutRaw: event.amountOut, amountInRaw: paid };
}

export async function createContractExecutor(options: ContractOptions) {
  const { rpcUrl, chainId, confirmMainnet = false, executorAddress, ownerAddress, now = Date.now,
    deployment = marketDeployment, receiptTimeoutMs = 60_000 } = options;
  const maxNotionalUsdtRaw = parseNotionalCap(options.maxNotionalUsdt);
  if (!Number.isInteger(receiptTimeoutMs) || receiptTimeoutMs < 1 || receiptTimeoutMs > 60_000) {
    throw new Error('Receipt timeout must be between 1 and 60000 ms');
  }
  const transport = options.transport ?? http(rpcUrl, { retryCount: 0, timeout: 10_000, fetchOptions: { redirect: 'error' } });
  let account: PrivateKeyAccount;
  let preflight: Awaited<ReturnType<typeof readPreflight>>;
  try {
    preflight = await readPreflight({ rpcUrl, executorAddress, transport: options.transport, deployment });
    account = (options.privateKeySource ?? createOperatorAccount)();
    (options.onPreflight ?? console.log)(formatPreflight(preflight, account.address));
    assertLivePreflight(preflight, { chainId, operatorAddress: account.address, confirmMainnet, ownerAddress });
  } catch (error) {
    throw new Error(redactError(error));
  }
  const client = createPublicClient({ transport, cacheTime: 0, pollingInterval: 1000, rpcSchema: liveRpcSchema });
  let usedNotionalRaw = 0n;
  let nextNonce = preflight.latestNonce;
  let busy = false;
  let failures = 0;
  let blocked = false;

  async function trade(request: ExecutionRequest): Promise<ExecutionResult> {
    const { side, asset, amountInRaw, minAmountOutRaw, expectedOutRaw, reasonHash, quote } = request;
    if (!(side === 'sell' || side === 'buy') || !Object.hasOwn(deployment.pools, asset)
      || amountInRaw <= 0n || minAmountOutRaw <= 0n || expectedOutRaw < minAmountOutRaw
      || amountInRaw !== quote.amountInRaw || expectedOutRaw !== quote.amountOutRaw
      || !request.orderId || !/^0x[\da-fA-F]{64}$/.test(reasonHash)) {
      return failure('INVALID_EXECUTION_REQUEST', { skipped: true });
    }
    const processRemaining = maxNotionalUsdtRaw - usedNotionalRaw;
    const remaining = request.remainingNotionalUsdtRaw !== undefined && request.remainingNotionalUsdtRaw < processRemaining
      ? request.remainingNotionalUsdtRaw : processRemaining;
    const sell = side === 'sell';
    if ((sell ? expectedOutRaw : amountInRaw) > remaining) {
      return failure('PROCESS_NOTIONAL_LIMIT', { skipped: true });
    }
    const pool = getAddress(deployment.pools[asset].address);
    const tokenIn = getAddress(sell ? deployment.pools[asset].asset : deployment.usdt);
    if (await client.getChainId() !== chainId) {
      blocked = true;
      return failure('RPC_CHAIN_CHANGED', { blocked: true });
    }
    const balance = await client.readContract({ address: tokenIn, abi: erc20Abi,
      functionName: 'balanceOf', args: [executorAddress], blockTag: 'latest' });
    if (balance < amountInRaw) return failure('INSUFFICIENT_CONTRACT_BALANCE', { skipped: true });

    const [nonce, latestNonce] = await Promise.all((['pending', 'latest'] as const).map(blockTag =>
      client.getTransactionCount({ address: account.address, blockTag })));
    if (nonce !== latestNonce || nonce !== nextNonce) {
      blocked = true;
      return failure('OPERATOR_NONCE_MISMATCH', { blocked: true });
    }
    const orderHash = keccak256(stringToHex(request.orderId));
    const call = { address: executorAddress, account: account.address, abi: agentExecutorAbi,
      functionName: 'execute', args: [pool, sell, amountInRaw, minAmountOutRaw,
        BigInt(Math.floor(now() / 1000)) + 120n, orderHash, reasonHash as Hex] } as const;
    const simulated = await client.simulateContract({ ...call, blockTag: 'latest' }).catch((error: unknown) => {
      const reason = errorReason(error);
      if (GUARD_REVERTS.has(reason)) return reason;
      throw error;
    });
    if (typeof simulated === 'string') return failure(simulated, { skipped: true });
    if (simulated.result < minAmountOutRaw) return failure('SIMULATED_OUTPUT_BELOW_MINIMUM', { skipped: true });
    // A sell commits asset input and has no on-chain maximum USDT output.
    // Authorize against the higher of the order quote and the latest simulation.
    const authorizedNotional = sell ? (simulated.result > expectedOutRaw ? simulated.result : expectedOutRaw) : amountInRaw;
    if (authorizedNotional > remaining) return failure('PROCESS_NOTIONAL_LIMIT', { skipped: true });

    const [estimate, gasPrice, gasBalance] = await Promise.all([
      client.estimateContractGas({ ...call, blockTag: 'latest' }),
      client.getGasPrice(), client.getBalance({ address: account.address, blockTag: 'latest' }),
    ]);
    if (estimate <= 0n || estimate > 600_000n) return failure('GAS_ESTIMATE_OUT_OF_RANGE', { skipped: true });
    const buffered = (estimate * 13n + 9n) / 10n;
    const gas = buffered > 600_000n ? 600_000n : buffered;
    if (gasBalance < gas * gasPrice || gasBalance < parseEther(String(DECISION_DEFAULTS.minOperatorGasHsk))) {
      return failure('INSUFFICIENT_OPERATOR_GAS', { skipped: true });
    }
    function decisionExpired() {
      return request.referenceValidUntilMs !== undefined && now() > request.referenceValidUntilMs;
    }
    if (request.signal?.aborted || decisionExpired()) return failure('DECISION_NO_LONGER_CURRENT', { skipped: true });
    if (preflight.evidence === 'anvil fork') {
      const metadata = await client.request({ method: 'anvil_metadata' });
      if (metadata.instanceId?.toLowerCase() !== preflight.forkIdentity) {
        blocked = true;
        return failure('ANVIL_INSTANCE_CHANGED', { blocked: true });
      }
    }
    const serializedTransaction = await account.signTransaction({ type: 'legacy', chainId, to: executorAddress,
      nonce, gas, gasPrice, value: 0n, data: encodeFunctionData(call) });
    const txHash = keccak256(serializedTransaction);
    try {
      await request.beforeBroadcast?.({ txHash, nonce });
    } catch (error) {
      // A journal failure makes continuing unsafe even though this signed transaction was never submitted.
      blocked = true;
      return failure(errorReason(error), { blocked: true, skipped: true });
    }

    if (request.signal?.aborted || decisionExpired()) return failure('DECISION_NO_LONGER_CURRENT', { skipped: true });
    // The node might accept a broadcast even if its HTTP response is lost. Never resend in that case.
    let receipt: TransactionReceipt;
    try {
      const reported = await client.sendRawTransaction({ serializedTransaction });
      if (reported.toLowerCase() !== txHash) throw new Error('BROADCAST_HASH_MISMATCH');
      receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: receiptTimeoutMs,
        checkReplacement: false, retryCount: 0 });
      if (receipt.transactionHash.toLowerCase() !== txHash
        || receipt.to?.toLowerCase() !== executorAddress.toLowerCase()
        || receipt.from.toLowerCase() !== account.address.toLowerCase()) throw new Error('RECEIPT_MISMATCH');
      if (typeof receipt.blockNumber !== 'bigint' || typeof receipt.gasUsed !== 'bigint'
        || typeof receipt.effectiveGasPrice !== 'bigint') throw new Error('RECEIPT_COST_OR_BLOCK_MISSING');
    } catch (error) {
      blocked = true;
      return failure(errorReason(error), { txHash, blocked: true, uncertain: true });
    }
    nextNonce = nonce + 1;
    const fields = { txHash, block: numberToHex(receipt.blockNumber), gasUsed: String(receipt.gasUsed),
      feeWei: String(receipt.gasUsed * receipt.effectiveGasPrice) };
    if (receipt.status === 'reverted') return failure('TRANSACTION_REVERTED', fields);
    try {
      if (receipt.status !== 'success') throw new Error('UNKNOWN_RECEIPT_STATUS');
      const amounts = receiptAmounts(receipt, request, executorAddress, pool, tokenIn, orderHash);
      const chargedNotional = sell && amounts.amountOutRaw > authorizedNotional ? amounts.amountOutRaw : authorizedNotional;
      usedNotionalRaw += chargedNotional;
      return { ok: true, simulated: false, ...amounts, ...fields, chargedNotionalUsdtRaw: String(chargedNotional) };
    } catch (error) {
      blocked = true;
      return failure(errorReason(error), { ...fields, blocked: true, uncertain: true });
    }
  }

  const executor: Executor = {
    kind: 'contract',
    async execute(request) {
      if (blocked) return failure('LIVE_EXECUTOR_BLOCKED', { skipped: true, blocked: true, evidence: preflight.evidence });
      if (busy) return failure('TRANSACTION_IN_FLIGHT', { skipped: true, evidence: preflight.evidence });
      busy = true;
      try {
        const result = await trade(request).catch(error => failure(errorReason(error)));
        if (result.ok) failures = 0;
        else if (!result.skipped && ++failures >= 3) blocked = true;
        return { ...result, ...(blocked ? { blocked: true } : {}), evidence: preflight.evidence };
      } finally {
        busy = false;
      }
    },
  };
  return { ...executor, preflight, evidence: preflight.evidence, maxNotionalUsdtRaw };
}
