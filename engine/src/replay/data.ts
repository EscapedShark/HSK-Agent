import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { poolMidPrice } from "../chain/pools.ts";
import type { BlockTag } from "../chain/rpc.ts";
import { ASSETS, ENGINE_DIR, POOLS } from "../config.ts";
import type { Asset } from "../config.ts";
import { REPLAY_DEFAULTS } from "../orders/config.ts";
import type { Snapshot } from "../orders/types.ts";

export const DEFAULT_DATA_DIR = join(ENGINE_DIR, "..", "research", "data");

const EXCHANGE_FILES: Record<Asset, string> = {
  WHSK: "HSK_gate.csv",
  WETH: "ETH_binance.csv",
  WBTC: "BTC_binance.csv",
};
export interface HistoricalSample extends Snapshot {
  block: BlockTag;
  poolMid: number;
  sqrtPriceX96: bigint;
}

function csvRows(content: string) {
  return content.split(/\r?\n/).flatMap((line, index) =>
    line.trim() ? [{ cells: line.trim().split(","), lineNumber: index + 1 }] : []);
}

function readPrices(content: string, file: string): Map<number, number> {
  return new Map(csvRows(content).map(({ cells: [open, close], lineNumber }) => {
    const timestamp = Number(open);
    const price = Number(close);
    if (!/^\d+$/.test(open) || !Number.isSafeInteger(timestamp) || !(price > 0 && Number.isFinite(price))) {
      throw new Error(`Invalid exchange row in ${file}:${lineNumber}`);
    }
    return [timestamp, price];
  }));
}

function referenceAt(prices: ReadonlyMap<number, number>, timestampSeconds: number): number | null {
  const { exchangeBarSeconds, maxReferenceLookbackSeconds } = REPLAY_DEFAULTS;
  const barOpen = Math.floor((timestampSeconds - exchangeBarSeconds) / exchangeBarSeconds) * exchangeBarSeconds;
  for (let offset = 0; offset <= maxReferenceLookbackSeconds; offset += exchangeBarSeconds) {
    const price = prices.get(barOpen - offset);
    if (price !== undefined) return price;
  }
  return null;
}

export async function loadResearchSamples(
  dataDir = DEFAULT_DATA_DIR,
  assets: readonly Asset[] = ASSETS,
): Promise<Record<Asset, HistoricalSample[]>> {
  const onchainPath = join(dataDir, "basis_onchain_10min.csv");
  const [onchain, exchange] = await Promise.all([
    readFile(onchainPath, "utf8"),
    Promise.all(assets.map(async (asset) => {
      const file = join(dataDir, "cex", EXCHANGE_FILES[asset]);
      return [asset, readPrices(await readFile(file, "utf8"), file)] as const;
    })),
  ]);

  const [header, ...rows] = csvRows(onchain);
  if (header?.cells.join(",") !== "block,ts,sq_whsk,sq_weth,sq_wbtc") {
    throw new Error(`Unexpected on-chain CSV header in ${onchainPath}`);
  }
  const ordered = rows.map(({ cells, lineNumber }) => {
    const [block, seconds, ...prices] = cells;
    const timestampMs = Number(seconds) * 1000;
    if (!/^\d+$/.test(block) || !/^\d+$/.test(seconds) || !Number.isSafeInteger(timestampMs) ||
        prices.length !== ASSETS.length || prices.some((price) => !/^\d+$/.test(price) || BigInt(price) <= 0n)) {
      throw new Error(`Invalid on-chain row in ${onchainPath}:${lineNumber}`);
    }
    return { block: `0x${BigInt(block).toString(16)}` as const, timestampMs, prices };
  }).sort((a, b) => a.timestampMs - b.timestampMs);

  const result: Record<Asset, HistoricalSample[]> = { WHSK: [], WETH: [], WBTC: [] };
  for (const [asset, prices] of exchange) {
    const priceIndex = ASSETS.indexOf(asset);
    let prevPoolMid: number | null = null;
    result[asset] = ordered.map(({ block, timestampMs, prices: squareRoots }) => {
      const sqrtPriceX96 = BigInt(squareRoots[priceIndex]);
      const poolMid = poolMidPrice(sqrtPriceX96, POOLS[asset].token0.decimals);
      const refMid = referenceAt(prices, timestampMs / 1000);
      const sample: HistoricalSample = {
        asset, timestampMs, block, sqrtPriceX96, poolMid, refMid, referenceReliable: refMid !== null, prevPoolMid,
      };
      prevPoolMid = poolMid;
      return sample;
    });
  }
  return result;
}
