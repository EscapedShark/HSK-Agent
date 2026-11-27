import { ASSETS } from '../config.ts';
import type { Asset } from '../config.ts';
import type { Radar, RadarScan, RankedPool, RoundTrip, VenueId } from '../radar/index.ts';
import { RequestError } from './request.ts';
import { autoGapOverview, recentReference } from './runner.ts';
import type { RunnerApi } from './runner.ts';

const INTERVAL_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

/** Construction and reads never start network work. The runner starts the clock after its first market tick. */
export function createRadarController(scanner: Radar, now = Date.now) {
  let scan: RadarScan | null = null;
  let inFlight: Promise<void> | null = null;
  let lastError: string | null = null;
  let nextScanMs: number | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const abort = new AbortController();

  function refresh() {
    if (abort.signal.aborted) return Promise.resolve();
    inFlight ??= Promise.resolve().then(() => scanner.scan(abort.signal))
      .then(result => { scan = result; lastError = null; })
      .catch((error: unknown) => { lastError = error instanceof Error ? error.message : String(error); })
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  function scheduledScan() {
    nextScanMs = now() + INTERVAL_MS;
    void refresh();
  }
  return {
    read: () => ({ scan, status: { running: inFlight !== null, lastError, nextScanMs } }),
    refresh,
    start() {
      if (timer || abort.signal.aborted) return;
      timer = setInterval(scheduledScan, INTERVAL_MS);
      timer.unref();
      scheduledScan();
    },
    stop() {
      clearInterval(timer);
      nextScanMs = null;
      abort.abort();
      return inFlight;
    },
  };
}
export type RadarController = ReturnType<typeof createRadarController>;

type Opportunity =
  | { kind: 'main_pool'; label: 'executable'; asset: Asset; side: 'buy' | 'sell'; netEdgeBps: number;
    sizeUsdt: number; autoGap: { enabled: boolean; entryBlockedBy: string | null; exitRule: string | null; exitMet: boolean | null } }
  | { kind: 'cross_dex'; label: 'watch-only'; asset: 'WHSK'; buyVenue: VenueId; sellVenue: VenueId;
    sizeUsdt: number; netUsdt: number; netEdgeBps: number; exact: boolean; executableReason: string }
  | { kind: 'new_pool'; label: 'watch'; poolLabel: string; address: string; depthUsd: number | null; netEdgeBps: null };

export function radarOverview(runner: RunnerApi, radar: RadarController, nowMs: number) {
  const { scan, status } = radar.read();
  const opportunities: Opportunity[] = [];
  const market = runner.getMarket();
  const overview = autoGapOverview(runner, nowMs);
  for (const asset of ASSETS) {
    if (recentReference(market, asset, nowMs) === null) continue;
    const { config, status: { quoteSizeUsdt, entry, exit } } = overview[asset];
    const quote = market[asset]?.quotes.find(item => item?.sizeUsdt === quoteSizeUsdt);
    if (!quote) continue;
    const autoGap = { enabled: config.enabled, entryBlockedBy: entry.blockedBy, exitRule: exit?.rule ?? null, exitMet: exit?.met ?? null };
    for (const side of ['buy', 'sell'] as const) {
      const netEdgeBps = side === 'buy' ? quote.buyEdgeBps : quote.sellEdgeBps;
      if (netEdgeBps !== null && Number.isFinite(netEdgeBps)) {
        opportunities.push({ kind: 'main_pool', label: 'executable', asset, side, netEdgeBps, sizeUsdt: quote.sizeUsdt, autoGap });
      }
    }
  }
  const cross = scan?.crossDex;
  if (cross?.best) {
    const { buyVenue, sellVenue, sizeUsdt, netUsdt, netBps, exact } = cross.best;
    opportunities.push({ kind: 'cross_dex', label: 'watch-only', asset: 'WHSK', buyVenue, sellVenue,
      sizeUsdt, netUsdt, netEdgeBps: netBps, exact, executableReason: cross.executableReason });
  }
  opportunities.sort((a, b) => (b.netEdgeBps ?? -Infinity) - (a.netEdgeBps ?? -Infinity));
  // New pools have no observed edge. Keep their scan order (most recently created first) after priced opportunities.
  for (const pool of scan?.newPools ?? []) {
    opportunities.push({ kind: 'new_pool', label: 'watch', poolLabel: pool.label, address: pool.address, depthUsd: pool.depthUsd, netEdgeBps: null });
  }
  return { scan, status, opportunities };
}
export type RadarOverview = ReturnType<typeof radarOverview>;

function compactRoute({ buyVenue, sellVenue, netUsdt, netBps, exact }: RoundTrip) {
  return { buyVenue, sellVenue, netUsdt, netBps, exact };
}
function modelPoolLabel({ token0, token1, fee }: RankedPool) {
  const tokenLabel = (token: RankedPool['token0']) => {
    const symbol = token.symbol?.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 16) || 'unknown';
    // Addresses have been validated by the directory, including when loading its cache.
    return `${symbol}(${token.address})`;
  };
  return `${tokenLabel(token0)}/${tokenLabel(token1)} ${fee / 10_000}%`;
}

function compactPool(pool: RankedPool) {
  return { label: modelPoolLabel(pool), address: pool.address, createdAtMs: pool.createdAtMs, depthUsd: pool.depthUsd };
}

export function compactRadarSummary({ scan, status, opportunities }: RadarOverview) {
  const cross = scan?.crossDex;
  const errors = [...(scan?.errors ?? [])];
  if (status.lastError) errors.push({ source: 'radar', message: status.lastError });
  const ranked = opportunities.slice(0, 10).map(item => {
    if (item.kind !== 'new_pool') return item;
    const pool = scan?.newPools.find(candidate => candidate.address === item.address);
    return { ...item, poolLabel: pool ? modelPoolLabel(pool) : item.address };
  });
  return {
    updatedAtMs: scan?.updatedAtMs ?? null,
    opportunities: ranked,
    crossDex: cross ? { sizes: cross.sizes.map(({ sizeUsdt, best }) => ({ sizeUsdt, best: best && compactRoute(best) })),
      anyProfitable: cross.anyProfitable, executableByNunchi: cross.executableByNunchi, executableReason: cross.executableReason } : null,
    newPoolCount: scan?.newPools.length ?? 0,
    newPools: (scan?.newPools ?? []).slice(0, 5).map(compactPool),
    errorCount: errors.length,
    errors: errors.slice(0, 8).map(({ source }) => ({ source, code: 'source_error' })),
  };
}

export function radarReviewSummary(overview: RadarOverview, nowMs: number) {
  const { scan } = overview;
  const compact = compactRadarSummary(overview);
  const newPools = (scan?.newPools ?? []).filter(pool =>
    pool.createdAtMs !== null && pool.createdAtMs >= nowMs - DAY_MS && pool.createdAtMs <= nowMs);
  const cross = scan?.crossDex;
  return {
    updatedAtMs: compact.updatedAtMs, opportunities: compact.opportunities.slice(0, 5),
    newPoolCount24h: newPools.length, newPools24h: newPools.slice(0, 5).map(compactPool),
    bestCrossDex: cross?.best ? { sizeUsdt: cross.best.sizeUsdt, ...compactRoute(cross.best), executableByNunchi: false } : null,
    anyProfitable: cross?.anyProfitable ?? null, errorCount: compact.errorCount, errors: compact.errors,
  };
}

export function createRadarRoutes(runner: RunnerApi | undefined, radar: RadarController | undefined, now: () => number) {
  return (path: string) => {
    if (path !== '/api/radar' && path !== '/api/radar/scan') return undefined;
    const method = path === '/api/radar' ? 'GET' : 'POST';
    return { method, run: async () => {
      if (!runner || !radar) throw new RequestError(503, 'opportunity radar is not running');
      if (method === 'POST') await radar.refresh();
      return radarOverview(runner, radar, now());
    } };
  };
}
