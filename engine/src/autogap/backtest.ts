import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ASSETS } from '../config.ts';
import type { Asset } from '../config.ts';
import { createReplayQuoteProvider } from '../orders/quotes.ts';
import { loadResearchSamples, researchDataDir, researchReferences } from '../replay/data.ts';
import { autoGapWindow, replayAutoGap } from './replay.ts';
import type { AutoGapConfig } from './types.ts';

/**
 * What-if backtests for auto-gap settings use the same decision code on the selected research samples.
 * The chat calls it before proposing a change, the AI review attaches it to each suggestion, and the autopilot
 * refuses a change that the replay shows doing clearly worse.
 */

type Samples = Awaited<ReturnType<typeof loadResearchSamples>>;
const sampleCache = new Map<string, { version: string; samples: Promise<Samples> }>();

async function fileVersion(file: string) {
  try {
    const { mtimeNs, size } = await stat(file, { bigint: true });
    return [file, String(mtimeNs), String(size)];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function loadAutoGapSamples(asset: Asset, dataDir = researchDataDir()) {
  const dir = researchDataDir(dataDir);
  const references = await researchReferences(dir);
  const exchangeFiles = ASSETS.map(a => join(dir, 'cex', references[a]));
  const [exchangeVersions, chainVersions] = await Promise.all([
    Promise.all(exchangeFiles.map(fileVersion)),
    Promise.all(['onchain_10min.csv', 'basis_onchain_10min.csv', 'cex/intervals.json'].map(name => fileVersion(join(dir, name)))),
  ]);
  const available = ASSETS.filter((_, i) => exchangeVersions[i] !== null);
  if (!available.includes(asset)) throw new Error(`Missing replay reference for ${asset}: ${references[asset]}`);
  const version = JSON.stringify([chainVersions, exchangeVersions]);
  let entry = sampleCache.get(dir);
  if (entry?.version !== version) {
    const samples: Promise<Samples> = loadResearchSamples(dir, available).then(loaded => {
      for (const a of available) loaded[a] = autoGapWindow(loaded[a]);
      return loaded;
    }).catch(error => {
      if (sampleCache.get(dir)?.samples === samples) sampleCache.delete(dir);
      throw error;
    });
    entry = { version, samples };
    sampleCache.set(dir, entry);
  }
  return (await entry.samples)[asset];
}

const round = (value: number | null, digits = 2) => value === null ? null : Number(value.toFixed(digits));

async function evaluate(asset: Asset, config: AutoGapConfig, samples: Samples[Asset]) {
  const summary = await replayAutoGap(asset, samples, { ...config, enabled: true },
    sample => createReplayQuoteProvider({ [asset]: sample }));
  return {
    totalPnlUsdt: round(summary.totalPnlUsdt)!, realizedPnlUsdt: round(summary.realizedPnlUsdt)!,
    edgeCaptureUsdt: round(summary.edgeCaptureUsdt)!, inventoryDriftUsdt: round(summary.inventoryDriftUsdt)!,
    buys: summary.buys, sells: summary.sells, maxDrawdownUsdt: round(summary.maxDrawdownUsdt)!,
    stopLossExits: summary.stopLossExits, unwindExits: summary.unwindExits,
    firstSampleTimestampMs: summary.firstSampleTimestampMs, lastSampleTimestampMs: summary.lastSampleTimestampMs,
    sampleCount: summary.sampleCount,
  };
}

export async function backtestAutoGap(asset: Asset, config: AutoGapConfig, dataDir = researchDataDir()) {
  return evaluate(asset, config, await loadAutoGapSamples(asset, dataDir));
}

export type BacktestResult = Awaited<ReturnType<typeof backtestAutoGap>>;

export async function compareAutoGap(asset: Asset, current: AutoGapConfig, proposed: AutoGapConfig, dataDir = researchDataDir()) {
  const samples = await loadAutoGapSamples(asset, dataDir);
  const [before, after] = await Promise.all([evaluate(asset, current, samples), evaluate(asset, proposed, samples)]);
  return {
    asset, current: before, proposed: after,
    deltaTotalUsdt: round(after.totalPnlUsdt - before.totalPnlUsdt)!,
    period: {
      from: before.firstSampleTimestampMs === null ? null : new Date(before.firstSampleTimestampMs).toISOString(),
      to: before.lastSampleTimestampMs === null ? null : new Date(before.lastSampleTimestampMs).toISOString(),
      samples: before.sampleCount,
    },
    note: 'Replay of the selected research samples through the live decision code, before gas. Past gaps do not guarantee future ones.',
  };
}

export type BacktestComparison = Awaited<ReturnType<typeof compareAutoGap>>;
