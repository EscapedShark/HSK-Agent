import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { sellAmountAtMid } from "../chain/pools.ts";
import { MONITOR_CONFIG } from "../config.ts";
import type { Asset } from "../config.ts";
import type { MonitorRecord } from "../monitor.ts";
import { edgeBps, effectivePrice, usdtToRaw } from "../orders/amounts.ts";
import { createReplayQuoteProvider } from "../orders/quotes.ts";
import { loadResearchSamples } from "../replay/data.ts";
import type { EdgeSample } from "./estimateWait.ts";

function parseMonitorEdge(line: string, asset: Asset, clipSizeUsdt: number): EdgeSample | null {
  let record: Partial<MonitorRecord> | null;
  try {
    record = JSON.parse(line) as Partial<MonitorRecord> | null;
  } catch {
    return null;
  }
  if (record?.asset !== asset || typeof record.timestamp !== "string") return null;
  const timestampMs = Date.parse(record.timestamp);
  const quote = record.quotes?.[0];
  if (!Number.isFinite(timestampMs) || quote?.sizeUsdt !== clipSizeUsdt) return null;
  const reliable = !record.flags?.noReference && !record.flags?.unreliableReference;
  const { buyEdgeBps, sellEdgeBps } = quote;
  return {
    timestampMs,
    buyEdgeBps: reliable && typeof buyEdgeBps === "number" && Number.isFinite(buyEdgeBps) ? buyEdgeBps : null,
    sellEdgeBps: reliable && typeof sellEdgeBps === "number" && Number.isFinite(sellEdgeBps) ? sellEdgeBps : null,
  };
}

export async function loadMonitorEdges(
  paths: string | readonly string[], asset: Asset, clipSizeUsdt = MONITOR_CONFIG.orderSizesUsdt[0],
): Promise<EdgeSample[]> {
  const samples: EdgeSample[] = [];
  for (const path of typeof paths === "string" ? [paths] : paths) {
    const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of lines) {
      const sample = parseMonitorEdge(line, asset, clipSizeUsdt);
      if (sample !== null) samples.push(sample);
    }
  }
  return samples.sort((a, b) => a.timestampMs - b.timestampMs);
}

export async function loadResearchEdges(asset: Asset, clipSizeUsdt: number, dataDir?: string): Promise<EdgeSample[]> {
  const buyInput = usdtToRaw(clipSizeUsdt);
  if (buyInput <= 0n) throw new RangeError("Clip size must be at least one raw USDT unit");
  const samples = (await loadResearchSamples(dataDir, [asset]))[asset];
  const edges: EdgeSample[] = [];
  for (const { timestampMs, refMid, referenceReliable, sqrtPriceX96, liquidity } of samples) {
    if (liquidity === 0n) continue;
    if (!referenceReliable || refMid === null) {
      edges.push({ timestampMs, buyEdgeBps: null, sellEdgeBps: null });
      continue;
    }
    const quotes = createReplayQuoteProvider({ [asset]: { sqrtPriceX96, liquidity } });
    const sellInput = sellAmountAtMid(buyInput, sqrtPriceX96);
    const buyPrice = effectivePrice(asset, "buy", buyInput, await quotes.quoteBuy(asset, buyInput));
    const sellPrice = sellInput > 0n
      ? effectivePrice(asset, "sell", sellInput, await quotes.quoteSell(asset, sellInput))
      : null;
    edges.push({
      timestampMs,
      buyEdgeBps: edgeBps("buy", buyPrice, refMid),
      sellEdgeBps: edgeBps("sell", sellPrice, refMid),
    });
  }
  return edges;
}
