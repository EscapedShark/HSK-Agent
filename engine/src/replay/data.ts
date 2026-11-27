import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { poolMidPrice } from "../chain/pools.ts";
import type { BlockTag } from "../chain/rpc.ts";
import { ASSETS, ENGINE_DIR, POOLS } from "../config.ts";
import type { Asset } from "../config.ts";
import { REPLAY_DEFAULTS } from "../orders/config.ts";
import type { Snapshot } from "../orders/types.ts";
export { usableSegments } from "./segments.ts";

export const DEFAULT_DATA_DIR = join(ENGINE_DIR, "..", "research", "data");

export function researchDataDir(explicit?: string): string {
  return resolve(explicit ?? (process.env.NUNCHI_DATA_DIR || DEFAULT_DATA_DIR));
}

const EXCHANGE_FILES: Record<Asset, string> = {
  WHSK: "HSK_gate.csv",
  WETH: "ETH_binance.csv",
  WBTC: "BTC_binance.csv",
};

export type WhskReference = "gate" | "mexc";

export function parseWhskReference(value: string | undefined): WhskReference {
  if (value === "gate" || value === "mexc") return value;
  throw new Error("--whsk-reference requires gate or mexc");
}

export interface HistoricalSample extends Snapshot {
  block: BlockTag;
  poolMid: number;
  sqrtPriceX96: bigint;
  liquidity?: bigint;
}

type BarInterval = "5m" | "1h";
interface BarRange { from: number; to: number; interval: BarInterval }
type ExchangePrices = Record<BarInterval, Map<number, number>>;
interface ExchangeManifest {
  files?: Record<string, BarRange[]>;
  references?: Partial<Record<Asset, string>>;
}

function csvRows(content: string) {
  return content.split(/\r?\n/).flatMap((line, index) =>
    line.trim() ? [{ cells: line.trim().split(","), lineNumber: index + 1 }] : []);
}

async function optionalText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readManifest(dataDir: string): Promise<ExchangeManifest | undefined> {
  const content = await optionalText(join(dataDir, "cex", "intervals.json"));
  return content === undefined ? undefined : JSON.parse(content);
}

function referenceFiles(manifest?: ExchangeManifest, whskReference?: WhskReference): Record<Asset, string> {
  const files = { ...EXCHANGE_FILES, ...manifest?.references };
  if (whskReference) files.WHSK = `HSK_${whskReference}.csv`;
  for (const asset of ASSETS) {
    if (typeof files[asset] !== "string" || !/^[^/\\:]+\.csv$/i.test(files[asset])) {
      throw new Error(`Invalid reference filename for ${asset}`);
    }
  }
  return files;
}

export async function researchReferences(dataDir: string, whskReference?: WhskReference) {
  return referenceFiles(await readManifest(dataDir), whskReference);
}

function readPrices(content: string, file: string, ranges?: BarRange[]): ExchangePrices {
  const prices: ExchangePrices = { "5m": new Map(), "1h": new Map() };
  if (ranges !== undefined && (!Array.isArray(ranges) || ranges.some((range, index) =>
    !range || !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) ||
    range.to <= range.from || (index > 0 && range.from < ranges[index - 1].to) ||
    (range.interval !== "5m" && range.interval !== "1h")))) {
    throw new Error(`Invalid exchange interval ranges for ${file}`);
  }

  let rangeIndex = 0;
  const rows = csvRows(content);
  if (rows[0]?.cells.join(",") === "openTimeSeconds,close") rows.shift();
  // Segment ranges and backfilled exchange files are both chronological.
  for (const { cells, lineNumber } of rows) {
    const [open, close] = cells;
    const timestamp = Number(open);
    const price = Number(close);
    if (cells.length !== 2 || !/^\d+$/.test(open) || !Number.isSafeInteger(timestamp) ||
        !(price > 0 && Number.isFinite(price))) {
      throw new Error(`Invalid exchange row in ${file}:${lineNumber}`);
    }
    let interval: BarInterval = "5m";
    if (ranges) {
      while (rangeIndex < ranges.length && timestamp >= ranges[rangeIndex].to) rangeIndex++;
      const range = ranges[rangeIndex];
      if (!range || timestamp < range.from) throw new Error(`No bar interval for ${file}:${lineNumber}`);
      interval = range.interval;
    }
    prices[interval].set(timestamp, price);
  }
  return prices;
}

function referenceAt(prices: ExchangePrices, timestamp: number): number | null {
  const { exchangeBarSeconds, maxReferenceLookbackSeconds } = REPLAY_DEFAULTS;
  const fiveMinuteClose = Math.floor(timestamp / exchangeBarSeconds) * exchangeBarSeconds;
  const hourlyClose = Math.floor(timestamp / 3600) * 3600;
  const hourPrice = prices["1h"].get(hourlyClose - 3600);
  for (let age = 0; age <= maxReferenceLookbackSeconds; age += exchangeBarSeconds) {
    const close = fiveMinuteClose - age;
    if (hourPrice !== undefined && hourlyClose > close) return hourPrice;
    const price = prices["5m"].get(close - exchangeBarSeconds);
    if (price !== undefined) return price;
  }
  return hourPrice ?? null;
}

export async function loadResearchDataset(
  dataDir = researchDataDir(),
  assets: readonly Asset[] = ASSETS,
  whskReference?: WhskReference,
) {
  let onchainPath = join(dataDir, "onchain_10min.csv");
  let onchain = await optionalText(onchainPath);
  if (onchain === undefined) {
    onchainPath = join(dataDir, "basis_onchain_10min.csv");
    onchain = await readFile(onchainPath, "utf8");
  }
  const [header, ...rows] = csvRows(onchain);
  const baseHeader = ["block", "ts", ...ASSETS.map(asset => `sq_${asset.toLowerCase()}`)];
  const extended = header?.cells.join(",") === [...baseHeader, ...ASSETS.map(asset => `l_${asset.toLowerCase()}`)].join(",");
  if (!extended && header?.cells.join(",") !== baseHeader.join(",")) {
    throw new Error(`Unexpected on-chain CSV header in ${onchainPath}`);
  }

  const intervalsPath = join(dataDir, "cex", "intervals.json");
  const manifest = await readManifest(dataDir);
  const references = referenceFiles(manifest, whskReference);
  const exchange = await Promise.all(assets.map(async (asset) => {
    const name = references[asset];
    const file = join(dataDir, "cex", name);
    const ranges = manifest?.files?.[name];
    // A Gate row on the hour could be a 5m or 1h bar. Never guess its close time.
    if ((manifest?.files !== undefined || (extended && name === "HSK_gate.csv")) && !Array.isArray(ranges)) {
      throw new Error(`Missing bar intervals for ${name} in ${intervalsPath}`);
    }
    return [asset, readPrices(await readFile(file, "utf8"), file, ranges)] as const;
  }));

  const ordered = rows.map(({ cells, lineNumber }) => {
    const [block, seconds] = cells;
    const timestampMs = Number(seconds) * 1000;
    const invalid = () => new Error(`Invalid on-chain row in ${onchainPath}:${lineNumber}`);
    if (!/^\d+$/.test(block) || !/^\d+$/.test(seconds) || !Number.isSafeInteger(timestampMs) ||
        cells.length !== header.cells.length) throw invalid();
    const pools = ASSETS.map((_, index) => {
      const sqrt = cells[2 + index];
      const active = cells[2 + ASSETS.length + index];
      if (extended && sqrt === "" && active === "") return null;
      if (!/^\d+$/.test(sqrt) || (extended && !/^\d+$/.test(active))) throw invalid();
      const sqrtPriceX96 = BigInt(sqrt);
      if (!extended && sqrtPriceX96 === 0n) throw invalid();
      if (sqrtPriceX96 === 0n) return null; // Deployed V3 pool awaiting initialization.
      return extended ? { sqrtPriceX96, liquidity: BigInt(active) } : { sqrtPriceX96 };
    });
    return { block: `0x${BigInt(block).toString(16)}` as const, timestampMs, pools };
  }).sort((a, b) => a.timestampMs - b.timestampMs);

  const result: Record<Asset, HistoricalSample[]> = { WHSK: [], WETH: [], WBTC: [] };
  for (const [asset, prices] of exchange) {
    const index = ASSETS.indexOf(asset);
    let prevPoolMid: number | null = null;
    for (const { block, timestampMs, pools } of ordered) {
      const pool = pools[index];
      if (!pool) continue;
      const poolMid = poolMidPrice(pool.sqrtPriceX96, POOLS[asset].token0.decimals);
      const refMid = referenceAt(prices, timestampMs / 1000);
      result[asset].push({
        asset, timestampMs, block, ...pool, poolMid, refMid, referenceReliable: refMid !== null, prevPoolMid,
      });
      prevPoolMid = poolMid;
    }
  }
  return { samples: result, references };
}

export async function loadResearchSamples(
  dataDir = researchDataDir(),
  assets: readonly Asset[] = ASSETS,
  whskReference?: WhskReference,
): Promise<Record<Asset, HistoricalSample[]>> {
  return (await loadResearchDataset(dataDir, assets, whskReference)).samples;
}
