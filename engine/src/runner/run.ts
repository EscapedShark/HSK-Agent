import { once as eventOnce } from 'node:events';
import process from 'node:process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getAddress, isAddress } from 'viem';
import { createServer } from '../api/server.ts';
import { createRadarController } from '../api/radar.ts';
import { recentReference } from '../api/runner.ts';
import type { RunnerApi } from '../api/runner.ts';
import { RpcClient } from '../chain/rpc.ts';
import { ASSETS, DEFAULT_LOG_DIR } from '../config.ts';
import { loadDeployment } from '../exec/deployment.ts';
import { expectedChainId, readPreflight, validateMarketIdentity } from '../exec/preflight.ts';
import { publicSettings, redactError } from '../exec/security.ts';
import { readDotEnv } from '../agent/env.ts';
import { createReviewer } from '../agent/review.ts';
import { createReviewCompleter } from '../api/review.ts';
import { createRadar } from '../radar/index.ts';
import { DEFAULT_STATE_DIR, openStateStore } from '../store/index.ts';
import { createRunner } from './engine.ts';
import { claimLiveExecution, openLiveState } from './live-state.ts';
import { marketRpc } from './market-rpc.ts';

export function parseArgs(args: readonly string[]) {
  let mode: 'shadow' | 'live' = 'shadow';
  let rpcUrl: string | undefined;
  let executorAddress: string | undefined;
  let maxNotionalUsdt: string | undefined;
  let marketConfig: string | undefined;
  let stateDir: string | undefined;
  let confirmMainnet = false;
  let intervalMs = 10_000;
  let port = 8787;
  let once = false;
  let monitorLogDir: string | undefined = DEFAULT_LOG_DIR;
  const seen = new Set<string>();
  function value(i: number) {
    if (!args[i] || args[i].startsWith('--')) throw new Error(`Missing value for ${args[i - 1]}`);
    return args[i];
  }
  for (let i = 0; i < args.length; i++) {
    if (seen.has(args[i])) throw new Error('Repeated runner option');
    seen.add(args[i]);
    switch (args[i]) {
      case '--mode': {
        const selected = value(++i);
        if (selected !== 'shadow' && selected !== 'live') throw new Error('--mode requires shadow or live');
        mode = selected;
        break;
      }
      case '--rpc': rpcUrl = value(++i); break;
      case '--executor': executorAddress = value(++i); break;
      case '--market-config': marketConfig = value(++i); break;
      case '--max-notional-usdt': maxNotionalUsdt = value(++i); break;
      case '--state-dir': stateDir = value(++i); break;
      case '--confirm-mainnet': confirmMainnet = true; break;
      case '--interval': {
        const seconds = args[++i] ?? '';
        intervalMs = Math.round(Number(seconds) * 1000);
        if (!/^\d+(?:\.\d{1,3})?$/.test(seconds) || intervalMs <= 0 || intervalMs > 2_147_483_647) {
          throw new Error('--interval requires positive seconds with millisecond precision');
        }
        break;
      }
      case '--port': {
        const value = args[++i] ?? '';
        port = Number(value);
        if (!/^\d+$/.test(value) || port > 65535) throw new Error('--port requires an integer from 0 to 65535');
        break;
      }
      case '--no-monitor-log': monitorLogDir = undefined; break;
      case '--once': once = true; break;
      default: throw new Error('Unknown runner option');
    }
  }
  if (mode === 'shadow' && (confirmMainnet || executorAddress || marketConfig || maxNotionalUsdt || stateDir || rpcUrl)) {
    throw new Error('Live trading flags require --mode live');
  }
  return { mode, rpcUrl, executorAddress, confirmMainnet, marketConfig, maxNotionalUsdt, stateDir, intervalMs, port, once, monitorLogDir };
}

async function startRunner(options: ReturnType<typeof parseArgs>) {
  const { mode, intervalMs } = options;
  if (mode === 'shadow') {
    return { runner: createRunner({ store: await openStateStore(), intervalMs, monitorLogDir: options.monitorLogDir }),
      stateDir: DEFAULT_STATE_DIR };
  }
  // A subprocess spawned by the offline suite must never inherit a configured trading venue.
  if (process.env.NODE_TEST_CONTEXT && (!options.rpcUrl || !options.executorAddress
    || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(options.rpcUrl).hostname))) {
    throw new Error('Under node:test, live mode requires an explicit loopback --rpc and --executor; inherited EXECUTOR_ADDRESS is disabled');
  }
  const settings = publicSettings();
  const rpcUrl = options.rpcUrl ?? settings.rpcUrl;
  const chainId = expectedChainId(rpcUrl, settings.chainId);
  const address = options.executorAddress ?? settings.executorAddress;
  if (!address || !isAddress(address)) throw new Error('Set a valid EXECUTOR_ADDRESS or provide --executor for live mode');
  const executorAddress = getAddress(address);
  const deployment = loadDeployment(chainId, options.marketConfig);
  const venue = { rpcUrl, executorAddress, deployment };
  const { createContractExecutor } = await import('../exec/contract.ts');
  const executor = await createContractExecutor({ ...venue, chainId, confirmMainnet: options.confirmMainnet,
    ownerAddress: settings.ownerAddress, maxNotionalUsdt: options.maxNotionalUsdt });
  const release = await claimLiveExecution(executor.preflight);
  try {
    const { store, dir } = await openLiveState(executor.preflight, options.stateDir);
    const logDir = join(dir, 'monitor');
    const runner = createRunner({ store, intervalMs, executor, rpc: marketRpc(rpcUrl, deployment),
      monitorLogDir: options.monitorLogDir && logDir,
      live: { evidence: executor.evidence, maxNotionalUsdtRaw: executor.maxNotionalUsdtRaw, readState: async () => {
        const state = await readPreflight(venue);
        if (state.evidence !== executor.evidence || state.forkIdentity !== executor.preflight.forkIdentity
          || state.chainId !== chainId || state.operator !== executor.preflight.operator
          || state.owner !== executor.preflight.owner) throw new Error('Live chain identity, owner or operator changed');
        validateMarketIdentity(state);
        return state;
      } },
    });
    console.log(JSON.stringify({ mode, evidence: executor.evidence, stateDir: dir, maxNotionalUsdtRaw: String(executor.maxNotionalUsdtRaw),
      activeOrders: Object.values(store.state.orders).filter(order => order.status === 'active').length,
      enabledAutoGap: Object.entries(store.state.autoGap).filter(([, entry]) => entry.config.enabled).map(([asset]) => asset) }));
    return { runner, logDir, release, stateDir: dir, contract: { env: {
      HSK_CHAIN_ID: String(chainId), HSK_RPC_URL: rpcUrl, HSK_TESTNET_RPC_URL: rpcUrl, EXECUTOR_ADDRESS: executorAddress,
    } } };
  } catch (error) {
    await release();
    throw error;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { intervalMs, port, once } = options;
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const { runner, logDir, release, contract, stateDir } = await startRunner(options);
  // AI review: hourly and after market events. AI_REVIEW=off disables it; AI_REVIEW_MINUTES sets the interval.
  // Like the OpenAI settings, a non-empty value in the project's .env wins over the process environment.
  let fileEnv: Record<string, string> = {};
  try { fileEnv = readDotEnv(); } catch { /* the review falls back to the process environment */ }
  const envSetting = (name: string) => fileEnv[name]?.trim() || process.env[name]?.trim() || undefined;
  const reviewSetting = envSetting('AI_REVIEW')?.toLowerCase();
  const reviewMinutes = Number(envSetting('AI_REVIEW_MINUTES') ?? 60);
  const reviewer = once ? undefined : createReviewer({
    dir: stateDir, createCompleter: createReviewCompleter,
    enabled: !['off', '0', 'false', 'no'].includes(reviewSetting ?? ''),
    intervalMs: Math.max(10, Number.isFinite(reviewMinutes) ? reviewMinutes : 60) * 60_000,
  });
  // The directory and venue addresses are mainnet-specific, including the Blockscout balance reads.
  const radar = !once && (runner.mode === 'shadow' || runner.evidence === 'mainnet live')
    ? createRadarController(createRadar({
      rpc: new RpcClient(contract ? { url: contract.env.HSK_RPC_URL } : {}), fetch, now: Date.now,
      cachePath: join(stateDir, 'radar-pools.json'), sizesUsdt: [1, 5, 20],
      getPrices: () => {
        const market = runner.getMarket();
        const nowMs = Date.now();
        return Object.fromEntries(ASSETS.map(asset => [asset, recentReference(market, asset, nowMs)]));
      },
    })) : undefined;
  // The API consumes this field as a display string; its existing declaration only names shadow.
  const server = createServer({ runner: runner as RunnerApi, logDir, contract, reviewer, radar });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const listening = eventOnce(server, 'listening');
    server.listen({ host: '127.0.0.1', port });
    await listening;
    const address = server.address();
    if (!once && address && typeof address !== 'string') {
      console.log(`HSK ${runner.mode} dashboard: http://127.0.0.1:${address.port}/`);
    }
    while (!signal.aborted) {
      const start = performance.now();
      const summary = await runner.tick(signal);
      console.log(JSON.stringify(summary));
      if (once) break;
      radar?.start();
      reviewer?.afterTick();
      await delay(Math.max(0, intervalMs - (performance.now() - start)), undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted || !(error instanceof Error && error.name === 'AbortError')) throw error;
  } finally {
    await radar?.stop();
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    } finally { await release?.(); }
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(redactError(error));
    process.exitCode = 1;
  });
}
