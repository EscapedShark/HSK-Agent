import {
  createPublicClient, erc20Abi, formatEther, formatUnits, getAddress, http, isAddress,
  isAddressEqual, parseAbi, parseEther, rpcSchema, zeroAddress,
} from 'viem';
import type { Address, Transport } from 'viem';
import { ASSETS, POOLS, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import { DECISION_DEFAULTS } from '../orders/config.ts';
import { agentExecutorAbi } from './agentExecutorAbi.ts';
import { marketDeployment } from './deployment.ts';
import type { MarketDeployment } from './deployment.ts';
import { redactError } from './security.ts';

const poolIdentityAbi = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
]);

export const liveRpcSchema = rpcSchema<[{
  Method: 'anvil_metadata';
  Parameters?: undefined;
  ReturnType: { instanceId?: string; forkedNetwork?: { chainId: number | string; forkBlockHash: string } | null };
}]>();

function rpcHost(rpcUrl: string) {
  try {
    const url = new URL(rpcUrl);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.hostname.toLowerCase();
  } catch { /* Invalid URLs can contain credentials. */ }
  throw new Error('An HTTP(S) RPC URL is required');
}

export function expectedChainId(rpcUrl: string, configuredChainId?: number) {
  const host = rpcHost(rpcUrl);
  const canonical = host === 'testnet.hsk.xyz' ? 133 : host === 'mainnet.hsk.xyz' ? 177 : undefined;
  if (configuredChainId !== undefined && canonical !== undefined && canonical !== configuredChainId) {
    throw new Error(`HSK_CHAIN_ID ${configuredChainId} does not match the configured HSK RPC host (chain ${canonical})`);
  }
  return configuredChainId ?? canonical ?? 177;
}

type PreflightOptions = {
  rpcUrl: string;
  executorAddress: string;
  deployment?: MarketDeployment;
  transport?: Transport;
};

/** Read all contract state at one head. No signer, wallet client, or writes. */
export async function readPreflight(options: PreflightOptions) {
  try {
    return await inspect(options);
  } catch (error) {
    throw new Error(redactError(error));
  }
}

async function inspect({ rpcUrl, executorAddress, deployment = marketDeployment, transport }: PreflightOptions) {
  if (!isAddress(executorAddress) || isAddressEqual(executorAddress, zeroAddress)) {
    throw new Error('A valid nonzero EXECUTOR_ADDRESS or --executor address is required');
  }
  const host = rpcHost(rpcUrl);
  const client = createPublicClient({
    transport: transport ?? http(rpcUrl, { batch: { batchSize: 40 }, retryCount: 0, fetchOptions: { redirect: 'error' } }),
    cacheTime: 0, rpcSchema: liveRpcSchema,
  });
  const address = getAddress(executorAddress);
  const chainId = await client.getChainId();
  if (chainId !== 133 && chainId !== 177) throw new Error(`Unsupported chain ID ${chainId}; expected HSK 133 or 177`);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(host);
  const anvil = chainId === 177 && local && /^anvil\b/i.test(await client.request({ method: 'web3_clientVersion' }));
  let forkIdentity: string | undefined;
  if (anvil) {
    const { instanceId, forkedNetwork } = await client.request({ method: 'anvil_metadata' });
    if (!forkedNetwork || Number(forkedNetwork.chainId) !== 177 || !/^0x[0-9a-f]{64}$/i.test(forkedNetwork.forkBlockHash)) {
      throw new Error('Local Anvil must be forked from HSK chain 177');
    }
    if (typeof instanceId === 'string' && /^(?:0x)?[0-9a-f]{64}$/i.test(instanceId)) {
      forkIdentity = instanceId.toLowerCase();
    }
  }
  const evidence = anvil ? 'anvil fork' as const : chainId === 177 ? 'mainnet live' as const : 'testnet' as const;
  const blockNumber = await client.getBlockNumber();
  const code = await client.getCode({ address, blockNumber });
  if (!code || code === '0x') throw new Error(`No executor code at ${address} on chain ${chainId}`);
  const contract = { address, abi: agentExecutorAbi, blockNumber } as const;
  const [owner, operator, paused, usdt, usage, maxSwaps, maxNotionalUsdt] = await Promise.all([
    client.readContract({ ...contract, functionName: 'owner' }),
    client.readContract({ ...contract, functionName: 'operator' }),
    client.readContract({ ...contract, functionName: 'paused' }),
    client.readContract({ ...contract, functionName: 'usdt' }),
    client.readContract({ ...contract, functionName: 'dailyUsage' }),
    client.readContract({ ...contract, functionName: 'maxSwapsPerDay' }),
    client.readContract({ ...contract, functionName: 'maxNotionalUsdtPerDay' }),
  ]);
  const daily = { day: usage[0], swaps: usage[1], notionalUsdt: usage[2], maxSwaps, maxNotionalUsdt };
  async function readPool(symbol: Asset) {
    const pool = deployment.pools[symbol].address;
    const [enabled, asset, assetDecimals, assetIsToken0, maxAssetIn, maxUsdtIn, oracle,
      maxOracleAge, maxOracleDevBps, twapWindow, maxTwapDevTicks] = await client.readContract({
      ...contract, functionName: 'pools', args: [pool],
    });
    // DeployTestnet starts with no enabled pools. The inspection command must still work.
    const identity = { address: pool, abi: poolIdentityAbi, blockNumber } as const;
    const [token0, token1, fee] = enabled && await hasCode(pool) ? await Promise.all([
      client.readContract({ ...identity, functionName: 'token0' }),
      client.readContract({ ...identity, functionName: 'token1' }),
      client.readContract({ ...identity, functionName: 'fee' }),
    ]) : [null, null, null];
    return { address: pool, enabled, asset, assetDecimals, assetIsToken0, token0, token1, fee, maxAssetIn, maxUsdtIn,
      oracle, maxOracleAge, maxOracleDevBps, twapWindow, maxTwapDevTicks };
  }
  const entries = await Promise.all(ASSETS.map(async symbol => [symbol, await readPool(symbol)] as const));
  const pools = Object.fromEntries(entries) as Record<Asset, Awaited<ReturnType<typeof readPool>>>;
  async function hasCode(token: Address) {
    if (token === zeroAddress) return false;
    const bytecode = await client.getCode({ address: token, blockNumber });
    return !!bytecode && bytecode !== '0x';
  }
  async function balance(token: Address): Promise<bigint | null> {
    if (!await hasCode(token)) return null;
    return client.readContract({ abi: erc20Abi, address: token, functionName: 'balanceOf', args: [address], blockNumber });
  }
  const [usdtBalance, tokenBalances, operatorBalance, latestNonce, pendingNonce, quoterHasCode] = await Promise.all([
    balance(usdt),
    Promise.all(entries.map(async ([symbol, pool]) => [symbol, await balance(pool.asset)] as const)),
    client.getBalance({ address: operator, blockNumber }),
    client.getTransactionCount({ address: operator, blockTag: 'latest' }),
    client.getTransactionCount({ address: operator, blockTag: 'pending' }),
    hasCode(deployment.quoter),
  ]);
  const balances = Object.fromEntries([['USDT', usdtBalance], ...tokenBalances]) as Record<Asset | 'USDT', bigint | null>;
  const usdtDecimals = usdtBalance === null ? null : await client.readContract({
    abi: erc20Abi, address: usdt, functionName: 'decimals', blockNumber,
  });
  return { evidence, chainId, forkIdentity, blockNumber, executorAddress: address, owner, operator, operatorBalance,
    latestNonce, pendingNonce, paused, usdt, usdtDecimals, daily, pools, balances, deployment,
    quoterAddress: deployment.quoter, quoterHasCode };
}

export type PreflightSnapshot = Awaited<ReturnType<typeof readPreflight>>;

export function assertLivePreflight(snapshot: PreflightSnapshot, options: {
  chainId: number;
  operatorAddress: Address;
  ownerAddress?: string;
  confirmMainnet: boolean;
}) {
  const { chainId, owner, operator, paused, daily, pools } = snapshot;
  if (chainId !== options.chainId) throw new Error(`Wrong chain ID: expected ${options.chainId}, connected to ${chainId}`);
  if (chainId === 177 && !options.confirmMainnet) throw new Error('Chain 177 live mode requires --confirm-mainnet (including Anvil forks)');
  if (snapshot.evidence === 'anvil fork' && !snapshot.forkIdentity) {
    throw new Error('Local Anvil did not report a valid instanceId for live state isolation');
  }
  if (owner === zeroAddress || operator === zeroAddress || isAddressEqual(owner, operator)) throw new Error('Invalid owner/operator roles');
  if (options.ownerAddress && (!isAddress(options.ownerAddress) || !isAddressEqual(owner, options.ownerAddress))) {
    throw new Error('OWNER_ADDRESS does not match the contract owner');
  }
  if (!isAddressEqual(operator, options.operatorAddress)) throw new Error('Signer does not match the contract operator');
  if (paused) throw new Error('Executor is paused');
  if (snapshot.latestNonce !== snapshot.pendingNonce) throw new Error('Operator has a pending transaction; reconcile it before startup');
  if (snapshot.operatorBalance < parseEther(String(DECISION_DEFAULTS.minOperatorGasHsk))) {
    throw new Error(`Operator needs at least ${DECISION_DEFAULTS.minOperatorGasHsk} HSK for gas`);
  }
  if (daily.swaps >= daily.maxSwaps || daily.notionalUsdt >= daily.maxNotionalUsdt) throw new Error('Executor daily limits are exhausted');
  validateMarketIdentity(snapshot);
  for (const symbol of ASSETS) {
    if (!pools[symbol].enabled) throw new Error(`${symbol} pool is disabled in the executor allowlist`);
  }
}

/** Recheck the active venues when the owner changes pool policy while the runner is open. */
export function validateMarketIdentity(snapshot: PreflightSnapshot) {
  const { pools, balances, deployment } = snapshot;
  if (!snapshot.quoterHasCode) throw new Error('No code at configured quoter address');
  if (!isAddressEqual(snapshot.usdt, deployment.usdt) || snapshot.usdtDecimals !== USDT.decimals || balances.USDT === null) {
    throw new Error('Executor USDT address, token code or decimals do not match market configuration');
  }
  for (const symbol of ASSETS) {
    const pool = pools[symbol];
    if (!pool.enabled) continue;
    if (!pool.assetIsToken0 || !isAddressEqual(pool.asset, deployment.pools[symbol].asset)
      || pool.assetDecimals !== POOLS[symbol].token0.decimals || balances[symbol] === null) {
      throw new Error(`${symbol} pool allowlist, token ordering, token code or decimals do not match market configuration`);
    }
    if (!pool.token0 || !pool.token1 || !isAddressEqual(pool.token0, pool.asset)
      || !isAddressEqual(pool.token1, snapshot.usdt) || pool.fee !== POOLS[symbol].fee) {
      throw new Error(`${symbol} on-chain pool tokens or fee do not match market configuration`);
    }
  }
}

export function formatPreflight(snapshot: PreflightSnapshot, signerAddress?: Address): string {
  const { deployment: _expected, ...state } = snapshot;
  return JSON.stringify({ ...state, signerAddress, operatorHsk: formatEther(state.operatorBalance),
    executorTokenBalances: Object.fromEntries(Object.entries(state.balances).map(([symbol, raw]) =>
      [symbol, raw === null ? null : formatUnits(raw, symbol === 'USDT' ? state.usdtDecimals! : state.pools[symbol as Asset].assetDecimals)])),
  }, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2);
}
