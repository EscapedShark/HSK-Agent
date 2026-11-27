// Opportunity radar: cross-venue WHSK/USDT round trips plus a directory of every HSKSwap V3 pool.
// scan() never throws for a failing venue, RPC, price source, Blockscout or cache; each failure becomes
// an entry in `errors` and the rest of the scan still runs. The result is plain JSON (no bigint).
import { ASSETS } from "../config.ts";
import type { Asset } from "../config.ts";
import type { RpcClient } from "../chain/rpc.ts";
import { DEFAULT_GAS_PRICE_GWEI, DEFAULT_GAS_UNITS_PER_SWAP, evaluateCrossDex, gasCost, legRequests } from "./crossdex.ts";
import type { CrossDexReport } from "./crossdex.ts";
import { NEW_POOL_WINDOW_MS, createPoolDirectory, rankPools } from "./pools.ts";
import type { BlockscoutOptions, DirectoryState, RankedPool, SourceError } from "./pools.ts";
import { DEFAULT_SIZES_USDT, normalizeSizes, readSellLegs, readVenueQuotes, toBlockTag } from "./venues.ts";
import type { SellLegQuote, VenueSnapshot } from "./venues.ts";

export {
  DEFAULT_GAS_PRICE_GWEI, DEFAULT_GAS_UNITS_PER_SWAP, NOT_EXECUTABLE_REASON, ROUND_TRIP_SWAPS,
  deviationBps, evaluateCrossDex, gasCost, legRequests, venueDeviations,
} from "./crossdex.ts";
export type {
  CrossDexOptions, CrossDexReport, CrossDexVenue, GasCost, GasCostParams, RoundTrip, SizeRoutes,
} from "./crossdex.ts";
export {
  BLOCKSCOUT_BASE_URL, BlockscoutError, HSKSWAP_V3_FACTORY, KNOWN_TOKENS, NEW_POOL_WINDOW_MS, POOL_CREATED_TOPIC0,
  createBlockscoutClient, createPoolDirectory, decodePoolCreated, rankPools,
} from "./pools.ts";
export type {
  BlockscoutClient, BlockscoutOptions, DirectoryRefresh, DirectoryState, EtherscanLog, KnownToken, PoolBalance,
  PoolDirectory, PoolDirectoryOptions, PoolPrices, PoolRecord, PoolTokenView, RankedPool, SourceError, TokenInfo,
} from "./pools.ts";
export {
  DEFAULT_SIZES_USDT, MAIN_VENUE_ID, VENUES, WHSK, readSellLegs, readVenueQuotes, v2AmountOut,
} from "./venues.ts";
export type {
  ReadVenueOptions, SellLegQuote, SellLegRequest, SizingSource, SwapQuote, VenueConfig, VenueId, VenueKind,
  VenueReading, VenueReserves, VenueSizeQuote, VenueSnapshot,
} from "./venues.ts";

/** Exchange reference prices in USDT, keyed by engine asset (WHSK = HSK). Missing or invalid values are allowed. */
export type RadarPrices = Partial<Record<Asset, number | null>>;
export type RadarError = SourceError;
export type RadarRpc = Pick<RpcClient, "batch" | "call" | "getBlockNumber">;

export interface RadarOptions {
  /** Read-only client; the radar uses eth_blockNumber and eth_call only. */
  rpc: RadarRpc;
  /** Used for Blockscout. */
  fetch: typeof fetch;
  now: () => number;
  getPrices: () => RadarPrices | Promise<RadarPrices>;
  /** Optional JSON cache for the pool directory (pools, token metadata, balances, block cursor). */
  cachePath?: string;
  /** Default [20, 50, 100]. */
  sizesUsdt?: readonly number[];
  /** Default 500 gwei. */
  gasPriceGwei?: number;
  /** Default 150,000 per swap; a round trip is two swaps. */
  gasUnitsPerSwap?: number;
  /** Default 20. */
  topPools?: number;
  /** Default 24 h. */
  newPoolWindowMs?: number;
  /** Pacing, retries and base URL for Blockscout (fetch comes from `fetch`). */
  blockscout?: Omit<BlockscoutOptions, "fetch">;
  /** Blocks re-read below the log cursor each scan; default 900 (about 30 min). */
  overlapBlocks?: number;
  /** Reuse pool balances younger than this; default 5 min. */
  balancesMaxAgeMs?: number;
}

export interface RadarScan {
  updatedAtMs: number;
  /** Block every venue quote was read at; also the upper bound of the pool log scan. */
  block: number | null;
  /** Prices from getPrices after validation. */
  prices: Record<Asset, number | null>;
  /** Venues, best route per size and net profit; null when the venue read failed. */
  crossDex: CrossDexReport | null;
  /** Top pools by USD depth. */
  pools: RankedPool[];
  /** Pools created inside the new-pool window, newest first. */
  newPools: RankedPool[];
  poolCount: number;
  errors: RadarError[];
}

export interface Radar {
  /** Concurrent calls share the scan in flight. */
  scan(signal?: AbortSignal): Promise<RadarScan>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function createRadar(options: RadarOptions): Radar {
  const { rpc, now, getPrices } = options;
  const sizesUsdt = normalizeSizes(options.sizesUsdt ?? DEFAULT_SIZES_USDT);
  const gasPriceGwei = options.gasPriceGwei ?? DEFAULT_GAS_PRICE_GWEI;
  const gasUnitsPerSwap = options.gasUnitsPerSwap ?? DEFAULT_GAS_UNITS_PER_SWAP;
  gasCost({ hskPriceUsdt: 1, gasPriceGwei, gasUnitsPerSwap }); // Fail fast on invalid gas settings.
  const topPools = options.topPools ?? 20;
  if (!Number.isSafeInteger(topPools) || topPools < 0) throw new RangeError("topPools must be a non-negative integer");
  const newPoolWindowMs = options.newPoolWindowMs ?? NEW_POOL_WINDOW_MS;
  const directory = createPoolDirectory({
    fetch: options.fetch,
    now,
    cachePath: options.cachePath,
    blockscout: { ...options.blockscout, fetch: options.fetch },
    overlapBlocks: options.overlapBlocks,
    balancesMaxAgeMs: options.balancesMaxAgeMs,
  });

  async function readPrices(errors: RadarError[]): Promise<Record<Asset, number | null>> {
    const prices: Record<Asset, number | null> = { WHSK: null, WETH: null, WBTC: null };
    try {
      const given = await getPrices();
      for (const asset of ASSETS) {
        const value = given?.[asset];
        if (isPositive(value)) prices[asset] = value;
      }
    } catch (error) {
      errors.push({ source: "prices", message: errorMessage(error) });
      return prices;
    }
    const missing = ASSETS.filter((asset) => prices[asset] === null);
    if (missing.length > 0) {
      const effects: string[] = [];
      if (prices.WHSK === null) {
        effects.push("WHSK sells are sized at the HSKSwap mid, which also values WHSK in pools, and the exchange deviation is omitted");
      }
      const others = missing.filter((asset) => asset !== "WHSK");
      if (others.length > 0) effects.push(`${others.join(" and ")} in pools count as 0`);
      errors.push({ source: "prices", message: `no valid price for ${missing.join(", ")}; ${effects.join("; ")}` });
    }
    return prices;
  }

  async function scanCrossDex(
    block: number,
    prices: Record<Asset, number | null>,
    errors: RadarError[],
    signal?: AbortSignal,
  ): Promise<CrossDexReport | null> {
    let snapshot: VenueSnapshot;
    try {
      snapshot = await readVenueQuotes(rpc, { sizesUsdt, referencePrice: prices.WHSK, block: toBlockTag(block), signal });
    } catch (error) {
      errors.push({ source: "venues", message: errorMessage(error) });
      return null;
    }
    for (const venue of snapshot.venues) {
      for (const message of venue.errors) errors.push({ source: `venue:${venue.id}`, message });
    }
    let legs: SellLegQuote[] = [];
    try {
      legs = await readSellLegs(rpc, snapshot, legRequests(snapshot), { signal });
    } catch (error) {
      errors.push({ source: "crossdex", message: `exact sell legs failed, routes are scaled estimates: ${errorMessage(error)}` });
    }
    try {
      const report = evaluateCrossDex(snapshot, { legs, gasPriceGwei, gasUnitsPerSwap, hskPriceUsdt: prices.WHSK });
      for (const message of report.errors) errors.push({ source: "crossdex", message });
      return report;
    } catch (error) {
      errors.push({ source: "crossdex", message: errorMessage(error) });
      return null;
    }
  }

  async function scanPools(block: number | null, errors: RadarError[], signal?: AbortSignal): Promise<DirectoryState | null> {
    try {
      const refreshed = await directory.refresh({ toBlock: block, signal });
      errors.push(...refreshed.errors);
      return refreshed.state;
    } catch (error) {
      errors.push({ source: "pools", message: errorMessage(error) });
      return null;
    }
  }

  async function runScan(signal?: AbortSignal): Promise<RadarScan> {
    const priceErrors: RadarError[] = [];
    const rpcErrors: RadarError[] = [];
    const crossErrors: RadarError[] = [];
    const poolErrors: RadarError[] = [];
    const prices = await readPrices(priceErrors);
    let block: number | null = null;
    try {
      block = Number(BigInt(await rpc.getBlockNumber(signal)));
    } catch (error) {
      rpcErrors.push({ source: "rpc", message: `eth_blockNumber: ${errorMessage(error)}; cross-venue quotes skipped` });
    }
    const [crossDex, directoryState] = await Promise.all([
      block === null ? Promise.resolve(null) : scanCrossDex(block, prices, crossErrors, signal),
      scanPools(block, poolErrors, signal),
    ]);
    let ranked: RankedPool[] = [];
    if (directoryState) {
      try {
        // Without an exchange WHSK price, value WHSK at the HSKSwap mid read in the same scan.
        const depthPrices = { ...prices, WHSK: prices.WHSK ?? crossDex?.mainPoolMid ?? null };
        ranked = rankPools(directoryState, depthPrices, { nowMs: now(), newWindowMs: newPoolWindowMs });
      } catch (error) {
        poolErrors.push({ source: "pools", message: errorMessage(error) });
      }
    }
    return {
      updatedAtMs: now(),
      block,
      prices,
      crossDex,
      pools: ranked.slice(0, topPools),
      newPools: ranked.filter(({ isNew }) => isNew).sort((a, b) => b.createdBlock - a.createdBlock),
      poolCount: directoryState?.pools.length ?? 0,
      errors: [...priceErrors, ...rpcErrors, ...crossErrors, ...poolErrors],
    };
  }

  let inFlight: Promise<RadarScan> | null = null;
  return {
    scan(signal?: AbortSignal): Promise<RadarScan> {
      inFlight ??= runScan(signal).finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}
