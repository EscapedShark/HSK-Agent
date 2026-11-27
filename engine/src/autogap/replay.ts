import { ASSETS, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import { BPS_SCALE, clipNotionalUsdt, effectivePrice, positivePrice } from '../orders/amounts.ts';
import { REPLAY_DEFAULTS, REPLAY_SWAP_FEE_BPS } from '../orders/config.ts';
import { createReplayQuoteProvider } from '../orders/quotes.ts';
import type { QuoteProvider } from '../orders/quotes.ts';
import type { Snapshot } from '../orders/types.ts';
import { loadResearchDataset, parseWhskReference, researchDataDir } from '../replay/data.ts';
import type { HistoricalSample, WhskReference } from '../replay/data.ts';
import { isUsableSample } from '../replay/segments.ts';
import { markToReferenceUsdt } from '../risk/index.ts';
import { AUTO_GAP_DEFAULTS } from './config.ts';
import { applyAutoGapFill, createAutoGapState, decideAutoGap } from './decide.ts';
import type { AutoGapConfig, AutoGapContext, AutoGapFill } from './types.ts';

const USDT_SCALE = 10 ** USDT.decimals;
const BPS = Number(BPS_SCALE);
const HISTORICAL_CONTEXT: AutoGapContext = {
  enginePaused: false, contractPaused: false, risk: { allowed: true, reasons: [] },
  operatorGasOk: true, userOrderActive: {},
};

export interface AutoGapReplaySummary {
  asset: Asset;
  sampleCount: number;
  reliableReferenceCount: number;
  firstSampleTimestampMs: number | null;
  lastSampleTimestampMs: number | null;
  firstReference: number | null;
  lowestReference: number | null;
  finalReference: number | null;
  finalReferenceTimestampMs: number | null;
  buys: number;
  sells: number;
  realizedPnlUsdt: number;
  unrealizedPnlUsdt: number;
  totalPnlUsdt: number;
  pnlBps: number | null;
  edgeCaptureUsdt: number;
  inventoryDriftUsdt: number;
  finalInventoryUsdt: number;
  maxInventoryUsdt: number;
  maxDrawdownUsdt: number;
  stopLossExits: number;
  softUnwindExits: number;
  hardUnwindExits: number;
  unwindExits: number;
  averageEntryEdgeBps: number | null;
  averageExitEdgeBps: number | null;
}

function averageEdge(fills: readonly AutoGapFill[]): number | null {
  return fills.length ? fills.reduce((sum, fill) => sum + fill.edgeBps, 0) / fills.length : null;
}

/** Start flat at the first affordable $100 sample, then carry inventory through every later sample. */
export function autoGapWindow(samples: HistoricalSample[]): HistoricalSample[] {
  if (samples.every(sample => sample.liquidity === undefined)) return samples;
  const start = samples.findIndex(sample => isUsableSample(sample));
  return start < 0 ? [] : samples.slice(start);
}

/** Evaluate each chronological sample once with its own quotes and mark any open inventory to reference. */
export async function replayAutoGap<Sample extends Snapshot>(
  asset: Asset, samples: readonly Sample[], config: AutoGapConfig, quotesFor: (sample: Sample) => QuoteProvider,
): Promise<AutoGapReplaySummary> {
  let state = createAutoGapState();
  let reliableReferenceCount = 0;
  let firstReference: number | null = null;
  let lowestReference: number | null = null;
  let finalReference: number | null = null;
  let finalReferenceTimestampMs: number | null = null;
  let finalInventoryUsdt = 0;
  let maxInventoryUsdt = 0;
  let maxDrawdownUsdt = 0;
  let peakPnlUsdt = 0;
  let previousTimestampMs = -Infinity;

  function observe(reference: number): void {
    const inventoryUsdt = markToReferenceUsdt({ usdtRaw: 0n, assetRaw: { [asset]: state.inventoryRaw } },
      { [asset]: reference });
    if (inventoryUsdt === null) throw new RangeError('Replay inventory mark exceeds the numeric range.');
    finalInventoryUsdt = inventoryUsdt;
    maxInventoryUsdt = Math.max(maxInventoryUsdt, inventoryUsdt);
    const equityPnlUsdt = state.realizedPnlUsdt + inventoryUsdt - Number(state.costBasisUsdtRaw) / USDT_SCALE;
    peakPnlUsdt = Math.max(peakPnlUsdt, equityPnlUsdt);
    maxDrawdownUsdt = Math.max(maxDrawdownUsdt, peakPnlUsdt - equityPnlUsdt);
  }

  for (const sample of samples) {
    const { block, refMid, referenceReliable, timestampMs } = sample;
    if (sample.asset !== asset) throw new RangeError(`Expected a ${asset} replay sample, got ${sample.asset}.`);
    if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || timestampMs < previousTimestampMs) {
      throw new RangeError('Replay samples need valid timestamps in chronological order.');
    }
    previousTimestampMs = timestampMs;
    const reference = referenceReliable && positivePrice(refMid) ? refMid : null;
    if (reference !== null) {
      reliableReferenceCount++;
      firstReference ??= reference;
      lowestReference = Math.min(lowestReference ?? reference, reference);
      finalReference = reference;
      finalReferenceTimestampMs = timestampMs;
      observe(reference);
    }

    const decision = await decideAutoGap(asset, state, config, sample, quotesFor(sample), HISTORICAL_CONTEXT, timestampMs);
    if (decision.action === 'wait') continue;
    const { action: side, amountInRaw, expectedOutRaw: amountOutRaw, edgeBps, reasonCode } = decision;
    const price = effectivePrice(asset, side, amountInRaw, amountOutRaw);
    if (reference === null || price === null) throw new Error('Replay decision returned an unpriceable fill.');
    state = applyAutoGapFill(state, {
      side, reasonCode, orderId: `autogap:${asset}`, timestampMs, block: block ?? undefined,
      amountInRaw, amountOutRaw, effectivePrice: price, refPriceAtDecision: reference, edgeBps,
    });
    observe(reference);
  }

  const buys = state.fills.filter(({ side }) => side === 'buy');
  const sells = state.fills.filter(({ side }) => side === 'sell');
  const stopLossExits = sells.filter(({ reasonCode }) => reasonCode === 'STOP_EDGE_ACCEPTED').length;
  const softUnwindExits = sells.filter(({ reasonCode }) => reasonCode === 'SOFT_UNWIND_EDGE_ACCEPTED').length;
  const hardUnwindExits = sells.filter(({ reasonCode }) => reasonCode === 'HARD_UNWIND_EDGE_ACCEPTED').length;
  const realizedPnlUsdt = state.realizedPnlUsdt;
  const unrealizedPnlUsdt = finalInventoryUsdt - Number(state.costBasisUsdtRaw) / USDT_SCALE;
  const totalPnlUsdt = realizedPnlUsdt + unrealizedPnlUsdt;
  const edgeCaptureUsdt = state.fills.reduce((sum, fill) =>
    sum + fill.edgeBps / BPS * clipNotionalUsdt(asset, fill.side, fill.amountInRaw, fill.refPriceAtDecision), 0);

  return {
    asset, sampleCount: samples.length, reliableReferenceCount,
    firstSampleTimestampMs: samples[0]?.timestampMs ?? null, lastSampleTimestampMs: samples.at(-1)?.timestampMs ?? null,
    firstReference, lowestReference, finalReference, finalReferenceTimestampMs,
    buys: buys.length, sells: sells.length,
    realizedPnlUsdt, unrealizedPnlUsdt, totalPnlUsdt,
    pnlBps: config.budgetUsdt > 0 ? totalPnlUsdt / config.budgetUsdt * BPS : null,
    edgeCaptureUsdt, inventoryDriftUsdt: totalPnlUsdt - edgeCaptureUsdt,
    finalInventoryUsdt, maxInventoryUsdt, maxDrawdownUsdt,
    stopLossExits, softUnwindExits, hardUnwindExits, unwindExits: softUnwindExits + hardUnwindExits,
    averageEntryEdgeBps: averageEdge(buys), averageExitEdgeBps: averageEdge(sells),
  };
}

const USAGE = `node src/autogap/replay.ts [--asset all|WETH|WBTC|WHSK] [--entry-bps 80] [--take-profit-bps 80]
  [--clip-usdt 50] [--max-inventory-usdt 100] [--data-dir PATH] [--usable-only] [--whsk-reference gate|mexc] [--sweep] [--json]`;

const VALUE_OPTIONS = new Set(['--asset', '--entry-bps', '--take-profit-bps', '--clip-usdt', '--max-inventory-usdt', '--data-dir', '--whsk-reference']);
const FLAG_OPTIONS = new Set(['--usable-only', '--sweep', '--json']);

interface ReplayOptions {
  assets: readonly Asset[];
  dataDir: string;
  config: AutoGapConfig;
  usableOnly: boolean;
  whskReference?: WhskReference;
  sweep: boolean;
  json: boolean;
}

function parseReplayArgs(args: readonly string[]): ReplayOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    const equals = token.indexOf('=');
    const option = equals < 0 ? token : token.slice(0, equals);
    if (FLAG_OPTIONS.has(option) && equals < 0) {
      flags.add(option);
      continue;
    }
    if (!VALUE_OPTIONS.has(option)) throw new Error(`Unknown option ${token}`);
    const value = equals < 0 ? args[++index] : token.slice(equals + 1);
    if (!value?.trim() || value.startsWith('--')) throw new Error(`Missing value for ${option}`);
    values.set(option, value);
  }

  function numberOption(name: string, fallback: number, minimum: number): number {
    const raw = values.get(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < minimum) throw new Error(`${name} requires a finite number of at least ${minimum}.`);
    return value;
  }

  const asset = values.get('--asset') ?? 'all';
  const selected = ASSETS.find((candidate) => candidate === asset);
  if (asset !== 'all' && selected === undefined) throw new Error('--asset must be all, WETH, WBTC, or WHSK.');
  const defaults = AUTO_GAP_DEFAULTS;
  const entryEdgeBps = numberOption('--entry-bps', defaults.entryEdgeBps, -BPS);
  const takeProfitEdgeBps = numberOption('--take-profit-bps', defaults.takeProfitEdgeBps, -BPS);
  if (entryEdgeBps === -BPS || takeProfitEdgeBps === -BPS) throw new Error('Edge thresholds must exceed -10000 bps.');
  const config = {
    ...defaults, enabled: true, entryEdgeBps, takeProfitEdgeBps,
    clipUsdt: numberOption('--clip-usdt', defaults.clipUsdt, defaults.minClipUsdt),
    maxInventoryUsdt: numberOption('--max-inventory-usdt', defaults.maxInventoryUsdt, 0),
  };
  return { assets: selected ? [selected] : ASSETS, config, dataDir: researchDataDir(values.get('--data-dir')),
    usableOnly: flags.has('--usable-only'),
    whskReference: values.has('--whsk-reference') ? parseWhskReference(values.get('--whsk-reference')) : undefined,
    sweep: flags.has('--sweep'), json: flags.has('--json') };
}

const SWEEP_EDGES = [60, 80, 120, 160] as const;
const SWEEP_INVENTORY = [50, 100] as const;
const NOTES = [
  'Each asset starts flat with its own budget. Historical user-order, pause, risk, gas and contract-allowance records are unavailable, so the replay assumes no conflicts and healthy external gates.',
  'Open inventory is marked at the final available reliable reference without a forced sale. Inventory and drawdown are marked around fills and on every sample with a reliable reference.',
  'Average entry and exit edge is per filled clip. Stop-loss and unwind counts are also per clip.',
  'Edge capture measures fill-time execution versus the exchange, the drift-neutral component. Inventory drift is the directional gain or loss while holding. Their sum is total P&L, with displayed values rounded independently.',
] as const;

async function runReplay(options: ReplayOptions) {
  const { samples, references } = await loadResearchDataset(options.dataDir, options.assets, options.whskReference);
  const recorded = options.assets.some(asset => samples[asset].some(s => s.liquidity !== undefined));
  if (options.usableOnly) {
    for (const asset of options.assets) samples[asset] = autoGapWindow(samples[asset]);
  }
  const configs = options.sweep
    ? SWEEP_EDGES.flatMap(entryEdgeBps => SWEEP_EDGES.flatMap(takeProfitEdgeBps => SWEEP_INVENTORY.map(maxInventoryUsdt =>
      ({ ...options.config, entryEdgeBps, takeProfitEdgeBps, maxInventoryUsdt }))))
    : [options.config];
  const results = await Promise.all(configs.map(async config => {
    const assets = await Promise.all(options.assets.map(asset =>
      replayAutoGap(asset, samples[asset], config, sample =>
        createReplayQuoteProvider({ [asset]: sample }))));
    return { config, assets };
  }));
  const notes = [
    recorded ? 'Replay uses actual block timestamps and the latest available closed exchange bar within the research lookback.'
      : `Replay uses ${REPLAY_DEFAULTS.chainSampleIntervalMs / 60_000}-minute pool observations and the latest available closed exchange bar under the existing research loader's lookback.`,
    `Quotes use ${recorded ? 'active liquidity at the sampled block' : 'fixed active liquidity'}, include the ${REPLAY_SWAP_FEE_BPS / 100}% swap fee and model the price impact within each clip. Our fills do not move the historical pool. Results are before gas.`,
    ...NOTES,
  ];
  return { sweep: options.sweep, usableOnly: options.usableOnly, assets: options.assets, dataDir: options.dataDir, references, results, notes };
}

function fmt(value: number | null): string {
  return value === null ? '—' : value.toFixed(2);
}

function utc(timestampMs: number | null): string {
  return timestampMs === null ? 'unavailable' : new Date(timestampMs).toISOString();
}

function formatReplayMarkdown(report: Awaited<ReturnType<typeof runReplay>>): string {
  const { results, notes } = report;
  const { config, assets } = results[0];
  const first = assets[0];
  const samePeriod = assets.every(row => row.sampleCount === first.sampleCount &&
    row.firstSampleTimestampMs === first.firstSampleTimestampMs && row.lastSampleTimestampMs === first.lastSampleTimestampMs);
  const period = samePeriod ? `${first.sampleCount} samples per asset, ${utc(first.firstSampleTimestampMs)} through ${utc(first.lastSampleTimestampMs)}. ` : '';
  const lines = [
    '# Mode B historical replay', '',
    `${period}Budget ${config.budgetUsdt} USDT per asset, clip ${config.clipUsdt} USDT.`, '',
  ];
  if (report.sweep) {
    const columns = ['Entry bps', 'Take profit bps', 'Inventory cap', ...report.assets, 'Combined'];
    lines.push('Each asset and combined cell shows total P&L / edge capture / inventory drift in USDT. The grid sets the thresholds and inventory caps.', '',
      `| ${columns.join(' | ')} |`, `| ${columns.map(() => '---:').join(' | ')} |`);
    const triple = (total: number, edge: number, drift: number) => [total, edge, drift].map(fmt).join(' / ');
    for (const row of results) {
      const { entryEdgeBps, takeProfitEdgeBps, maxInventoryUsdt } = row.config;
      const totals = row.assets.map(asset => triple(asset.totalPnlUsdt, asset.edgeCaptureUsdt, asset.inventoryDriftUsdt));
      const combined = row.assets.reduce((sum, asset) => ({
        total: sum.total + asset.totalPnlUsdt, edge: sum.edge + asset.edgeCaptureUsdt, drift: sum.drift + asset.inventoryDriftUsdt,
      }), { total: 0, edge: 0, drift: 0 });
      lines.push(`| ${[entryEdgeBps, takeProfitEdgeBps, maxInventoryUsdt, ...totals,
        triple(combined.total, combined.edge, combined.drift)].join(' | ')} |`);
    }
  } else {
    lines.push(`Entry ${config.entryEdgeBps} bps, take profit ${config.takeProfitEdgeBps} bps, entry inventory cap ${config.maxInventoryUsdt} USDT. USDT unless otherwise stated.`, '',
      '| Asset | Buys | Sells | Realized | Unrealized | Total | Budget bps | Edge capture | Inventory drift | Peak inventory | Max drawdown | Stop-loss | Unwind (soft/hard) | Entry edge bps | Exit edge bps |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const row of assets) {
      lines.push(`| ${[row.asset, row.buys, row.sells, fmt(row.realizedPnlUsdt), fmt(row.unrealizedPnlUsdt),
        fmt(row.totalPnlUsdt), fmt(row.pnlBps), fmt(row.edgeCaptureUsdt), fmt(row.inventoryDriftUsdt), fmt(row.maxInventoryUsdt),
        fmt(row.maxDrawdownUsdt), row.stopLossExits, `${row.softUnwindExits}/${row.hardUnwindExits}`,
        fmt(row.averageEntryEdgeBps), fmt(row.averageExitEdgeBps)].join(' | ')} |`);
    }
  }
  lines.push('');
  for (const row of assets) {
    const { asset, firstReference, lowestReference, finalReference, finalReferenceTimestampMs } = row;
    const coverage = `- ${asset} uses ${report.references[asset]} from ${utc(row.firstSampleTimestampMs)} through ${utc(row.lastSampleTimestampMs)}, with ${row.reliableReferenceCount} reliable references in ${row.sampleCount} samples.`;
    if (firstReference === null || lowestReference === null || finalReference === null) {
      lines.push(coverage);
      continue;
    }
    const referenceChange = (price: number) => fmt((price / firstReference - 1) * 100);
    lines.push(`${coverage} Reference moved from ${firstReference} to ${finalReference} USDT (${referenceChange(finalReference)}%) at ${utc(finalReferenceTimestampMs)}. The window low was ${referenceChange(lowestReference)}% from the start.`);
  }
  lines.push(...notes.map(note => `- ${note}`));
  return lines.join('\n');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE);
  } else {
    try {
      const options = parseReplayArgs(args);
      const result = await runReplay(options);
      console.log(options.json ? JSON.stringify(result, null, 2) : formatReplayMarkdown(result));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      console.error(USAGE);
      process.exitCode = 1;
    }
  }
}
