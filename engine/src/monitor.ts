import { promises as fs } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import {
  ASSET_ORACLE,
  ASSETS,
  DEFAULT_LOG_DIR,
  ENGINE_DIR,
  EXCHANGE_SOURCES,
  MONITOR_CONFIG,
  POOLS,
  REFERENCE_CONFIG,
} from './config.ts';
import type { Asset, Exchange, OracleFeed, QuoteCurrency } from './config.ts';
import { oracleAgeSeconds, readOracles } from './chain/oracles.ts';
import type { OracleReading, OracleSample } from './chain/oracles.ts';
import { readPools } from './chain/pools.ts';
import type { PoolReading, Quote } from './chain/pools.ts';
import { RpcClient } from './chain/rpc.ts';
import { createFeedClient } from './feeds/index.ts';
import type { FeedSample } from './feeds/index.ts';
import { computeReference } from './reference.ts';

export type QuoteRecord = {
  amountInRaw: string;
  amountOutRaw: string;
  sqrtPriceX96After: string;
  initializedTicksCrossed: string;
  gasEstimate: string;
  effectivePrice: number | null;
};

export type OracleRecord = {
  feed: OracleFeed;
  block: string;
  priceUsd: number;
  answerRaw: string;
  decimals: string;
  updatedAt: string;
  ageSeconds: string;
};

export type SourceRecord = {
  source: Exchange;
  symbol: string;
  quote: QuoteCurrency;
  bid: number | null;
  ask: number | null;
  mid: number | null;
  fetchedAtMs: number | null;
  status: FeedSample['status'];
  error: string | null;
};

export type MonitorRecord = {
  timestamp: string;
  intervalMs: number;
  asset: Asset;
  block: string | null;
  pool: string;
  sqrtPriceX96: string | null;
  poolTick: string | null;
  liquidity: string | null;
  poolMid: number | null;
  refMid: number | null;
  disagreementBps: number | null;
  gapBps: number | null;
  quotes: {
    sizeUsdt: number;
    buy: QuoteRecord | null;
    sell: QuoteRecord | null;
    buyEdgeBps: number | null;
    sellEdgeBps: number | null;
  }[];
  oracle: OracleRecord | null;
  usdtOracle: OracleRecord | null;
  oracleDeviationBps: number | null;
  sources: SourceRecord[];
  flags: {
    noReference: boolean;
    unreliableReference: boolean;
    rpcError: boolean;
    sourceErrors: { source: Exchange; symbol: string; status: 'error' | 'backoff'; error: string }[];
  };
  rpcErrors: string[];
};

type MonitorOptions = {
  rpc?: RpcClient;
  feeds?: Pick<ReturnType<typeof createFeedClient>, 'poll'>;
  now?: () => number;
  intervalMs?: number;
  oracleIntervalMs?: number;
  orderSizesUsdt?: readonly number[];
  reference?: Partial<typeof REFERENCE_CONFIG>;
};

export function relativeBps(numerator: number | null, denominator: number | null): number | null {
  if (numerator === null || denominator === null || numerator <= 0 || denominator <= 0) {
    return null;
  }
  const bps = (numerator / denominator - 1) * 10_000;
  return Number.isFinite(bps) ? bps : null;
}

function quoteRecord(quote: Quote | null): QuoteRecord | null {
  if (!quote) return null;
  return {
    amountInRaw: quote.amountInRaw.toString(),
    amountOutRaw: quote.amountOutRaw.toString(),
    sqrtPriceX96After: quote.sqrtPriceX96After.toString(),
    initializedTicksCrossed: quote.initializedTicksCrossed.toString(),
    gasEstimate: quote.gasEstimate.toString(),
    effectivePrice: quote.effectivePrice,
  };
}

function oracleRecord(feed: OracleFeed, sample: OracleSample | undefined, nowSeconds: bigint): OracleRecord | null {
  if (!sample) return null;
  return {
    feed,
    block: sample.block,
    priceUsd: sample.answer,
    answerRaw: sample.answerRaw.toString(),
    decimals: sample.decimals.toString(),
    updatedAt: sample.updatedAt.toString(),
    ageSeconds: oracleAgeSeconds(sample.updatedAt, nowSeconds).toString(),
  };
}

function sourceRecord({ config, ticker, status, error }: FeedSample): SourceRecord {
  return {
    source: config.source,
    symbol: config.symbol,
    quote: config.quote,
    bid: ticker?.bid ?? null,
    ask: ticker?.ask ?? null,
    mid: ticker?.mid ?? null,
    fetchedAtMs: ticker?.fetchedAtMs ?? null,
    status,
    error,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createMonitor(options: MonitorOptions = {}) {
  const {
    rpc = new RpcClient(),
    now = Date.now,
    intervalMs = MONITOR_CONFIG.intervalMs,
    oracleIntervalMs = MONITOR_CONFIG.oracleIntervalMs,
    orderSizesUsdt = MONITOR_CONFIG.orderSizesUsdt,
    reference,
  } = options;
  const feeds = options.feeds ?? createFeedClient({ now });
  const oracleCache = new Map<OracleFeed, OracleSample>();
  let lastOracleAttemptMs = -Infinity;

  async function collectChain(startedAtMs: number, signal?: AbortSignal) {
    let block: Awaited<ReturnType<RpcClient['getBlockNumber']>>;
    try {
      block = await rpc.getBlockNumber(signal);
    } catch (error) {
      return {
        block: null,
        pools: [] as PoolReading[],
        errors: [`eth_blockNumber: ${errorMessage(error)}`],
        oracleErrors: new Map<OracleFeed, string>(),
      };
    }

    let oraclePoll: Promise<Record<OracleFeed, OracleReading>> | undefined;
    if (startedAtMs - lastOracleAttemptMs >= oracleIntervalMs) {
      lastOracleAttemptMs = startedAtMs;
      oraclePoll = readOracles(rpc, block, BigInt(Math.floor(startedAtMs / 1000)), signal);
    }

    const [poolResult, oracleResult] = await Promise.allSettled([
      readPools(rpc, block, orderSizesUsdt, signal),
      oraclePoll,
    ] as const);
    const errors: string[] = [];
    const oracleErrors = new Map<OracleFeed, string>();
    const pools = poolResult.status === 'fulfilled' ? poolResult.value : [];
    if (poolResult.status === 'rejected') errors.push(`Pool reads: ${errorMessage(poolResult.reason)}`);
    if (oracleResult.status === 'rejected') {
      errors.push(`APRO reads: ${errorMessage(oracleResult.reason)}`);
    } else if (oracleResult.value) {
      for (const [feed, reading] of Object.entries(oracleResult.value) as [OracleFeed, OracleReading][]) {
        if (reading.sample) oracleCache.set(feed, reading.sample);
        if (reading.error) oracleErrors.set(feed, reading.error);
      }
    }
    return { block, pools, errors, oracleErrors };
  }

  async function collect(signal?: AbortSignal): Promise<MonitorRecord[]> {
    const [chain, samples] = await Promise.all([
      collectChain(now(), signal),
      feeds.poll(signal).catch(error => EXCHANGE_SOURCES.map((config): FeedSample => ({
        config, ticker: null, status: 'error', error: errorMessage(error),
      }))),
    ]);
    const nowMs = now();
    const nowSeconds = BigInt(Math.floor(nowMs / 1000));
    const timestamp = new Date(nowMs).toISOString();
    const usdtOracle = oracleRecord('USDT/USD', oracleCache.get('USDT/USD'), nowSeconds);

    return ASSETS.map(asset => {
      const pool = chain.pools.find(reading => reading.asset === asset);
      const poolMid = pool?.poolMid ?? null;
      const assetSamples = samples.filter(sample => sample.config.asset === asset);
      const sources = assetSamples.map(sourceRecord);
      const tickers = assetSamples.flatMap(sample => sample.ticker ? [sample.ticker] : []);
      const { mid: refMid, disagreementBps, unreliable } = computeReference(tickers, nowMs, reference);
      const feed = ASSET_ORACLE[asset];
      const oracle = oracleRecord(feed, oracleCache.get(feed), nowSeconds);
      const oracleMidUsdt = oracle && oracle.priceUsd > 0 && usdtOracle && usdtOracle.priceUsd > 0
        ? oracle.priceUsd / usdtOracle.priceUsd
        : null;
      const rpcErrors = [...chain.errors, ...(pool?.errors ?? [])];
      for (const relevantFeed of [feed, 'USDT/USD'] as const) {
        const error = chain.oracleErrors.get(relevantFeed);
        if (error) rpcErrors.push(`${relevantFeed}: ${error}`);
      }

      return {
        timestamp,
        intervalMs,
        asset,
        block: chain.block,
        pool: POOLS[asset].address,
        sqrtPriceX96: pool?.sqrtPriceX96?.toString() ?? null,
        poolTick: pool?.tick?.toString() ?? null,
        liquidity: pool?.liquidity?.toString() ?? null,
        poolMid,
        refMid,
        disagreementBps,
        gapBps: relativeBps(poolMid, refMid),
        quotes: orderSizesUsdt.map(sizeUsdt => {
          const reading = pool?.quotes.find(quote => quote.sizeUsdt === sizeUsdt);
          const buy = quoteRecord(reading?.buy ?? null);
          const sell = quoteRecord(reading?.sell ?? null);
          return {
            sizeUsdt,
            buy,
            sell,
            buyEdgeBps: relativeBps(refMid, buy?.effectivePrice ?? null),
            sellEdgeBps: relativeBps(sell?.effectivePrice ?? null, refMid),
          };
        }),
        oracle,
        usdtOracle,
        oracleDeviationBps: relativeBps(oracleMidUsdt, refMid),
        sources,
        flags: {
          noReference: refMid === null,
          unreliableReference: unreliable,
          rpcError: rpcErrors.length > 0,
          sourceErrors: sources.flatMap(({ source, symbol, status, error }) =>
            status !== 'ok' ? [{ source, symbol, status, error: error ?? status }] : []),
        },
        rpcErrors,
      };
    });
  }

  return { collect };
}

export function formatJsonl(records: readonly MonitorRecord[]): string {
  return records.map(record => JSON.stringify(record) + '\n').join('');
}

function isWithin(parent: string, path: string): boolean {
  const subpath = relative(parent, path);
  return !isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith('..' + sep);
}

function assertLogPath(engineDir: string, path: string): void {
  if (!isWithin(engineDir, path) || isWithin(join(engineDir, 'test', 'fixtures'), path)) {
    throw new Error('Log output must be inside engine/ and outside test/fixtures/.');
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function prepareLogDirectory(dir: string): Promise<string> {
  const requested = resolve(dir);
  assertLogPath(ENGINE_DIR, requested);
  const engineDir = await fs.realpath(ENGINE_DIR);
  let ancestor = requested;
  for (;;) {
    try {
      assertLogPath(engineDir, await fs.realpath(ancestor));
      break;
    } catch (error) {
      if (!isMissing(error) || ancestor === dirname(ancestor)) throw error;
      ancestor = dirname(ancestor);
    }
  }
  await fs.mkdir(requested, { recursive: true });
  return fs.realpath(requested);
}

async function appendTick(dir: string, records: readonly MonitorRecord[]): Promise<void> {
  const path = join(dir, records[0].timestamp.slice(0, 10) + '.jsonl');
  const info = await fs.lstat(path).catch(error => {
    if (!isMissing(error)) throw error;
  });
  if (info && !info.isFile()) throw new Error(`Expected a regular log file at ${path}`);
  await fs.appendFile(path, formatJsonl(records), 'utf8');
}

function formatStatus(records: readonly MonitorRecord[]): string {
  const updates = records.map(({ asset, poolMid, refMid, gapBps, flags }) => [
    asset,
    `pool=${poolMid?.toPrecision(7) ?? '-'}`,
    `ref=${refMid?.toPrecision(7) ?? '-'}${flags.unreliableReference ? '?' : ''}`,
    `gap=${gapBps?.toFixed(1) ?? '-'}bps`,
    flags.rpcError ? 'rpcError' : '',
    flags.sourceErrors.length ? `sourceErrors=${flags.sourceErrors.length}` : '',
  ].filter(Boolean).join(' '));
  return `[${records[0].timestamp}] ${updates.join(' | ')}`;
}

export function parseMonitorArgs(args: readonly string[]) {
  let intervalMs = MONITOR_CONFIG.intervalMs;
  let dir = DEFAULT_LOG_DIR;
  let once = false;
  for (let i = 0; i < args.length; i += 1) {
    switch (args[i]) {
      case '--once':
        once = true;
        break;
      case '--interval': {
        const value = args[++i] ?? '';
        intervalMs = Math.round(Number(value) * 1000);
        if (!/^\d+(?:\.\d{1,3})?$/.test(value) || intervalMs <= 0 || intervalMs > 2_147_483_647) {
          throw new Error('--interval requires positive seconds with millisecond precision.');
        }
        break;
      }
      case '--out': {
        const value = args[++i];
        if (!value || value.startsWith('--')) throw new Error('--out requires a directory.');
        dir = resolve(value);
        break;
      }
      default:
        throw new Error(`Unknown argument: ${args[i]}`);
    }
  }
  return { once, intervalMs, dir };
}

function waitForTick(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal.aborted) return Promise.resolve();
  return new Promise(resolveWait => {
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });

    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolveWait();
    }
  });
}

async function main() {
  const { once, intervalMs, dir } = parseMonitorArgs(process.argv.slice(2));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  try {
    const logDir = await prepareLogDirectory(dir);
    const monitor = createMonitor({ intervalMs });
    while (!controller.signal.aborted) {
      const nextTickMs = Date.now() + intervalMs;
      const records = await monitor.collect(controller.signal);
      if (controller.signal.aborted) break;
      await appendTick(logDir, records);
      console.log(once ? JSON.stringify(records, null, 2) : formatStatus(records));
      if (once) break;
      await waitForTick(nextTickMs - Date.now(), controller.signal);
    }
  } finally {
    process.off('SIGINT', stop);
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}
