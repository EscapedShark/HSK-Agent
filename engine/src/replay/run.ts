import { resolve } from "node:path";
import { ASSETS } from "../config.ts";
import type { Asset } from "../config.ts";
import { REPLAY_DEFAULTS, SMART_ORDER_DEFAULTS } from "../orders/config.ts";
import type { OrderSide } from "../orders/types.ts";
import { DEFAULT_DATA_DIR, loadResearchSamples } from "./data.ts";
import { HOUR_MS, replaySmartOrders, replayStopLoss } from "./simulate.ts";
import type { SmartReplaySettings } from "./simulate.ts";

const USAGE = `node src/replay/run.ts [--asset WETH|WBTC|WHSK|all] [--side buy|sell|both]
  [--every-hours 4] [--horizon-hours 24] [--size-usdt 100] [--target-bps 50]
  [--worst-bps -30] [--urgency-start 0.75] [--force-at-deadline] [--json] [--data-dir PATH]`;

const VALUE_OPTIONS = new Set([
  "--asset", "--side", "--every-hours", "--horizon-hours", "--size-usdt",
  "--target-bps", "--worst-bps", "--urgency-start", "--data-dir",
]);
const BOOLEAN_OPTIONS = new Set(["--force-at-deadline", "--json"]);

export interface ReplayOptions extends SmartReplaySettings {
  assets: readonly Asset[];
  sides: readonly OrderSide[];
  dataDir: string;
  json: boolean;
}

export function parseReplayArgs(args: readonly string[]): ReplayOptions {
  const values = new Map<string, string>();
  const enabled = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    const equalsIndex = token.indexOf("=");
    const option = equalsIndex < 0 ? token : token.slice(0, equalsIndex);
    if (BOOLEAN_OPTIONS.has(option) && equalsIndex < 0) {
      enabled.add(option);
      continue;
    }
    if (!VALUE_OPTIONS.has(option)) throw new Error(`Unknown option ${token}`);
    const value = equalsIndex < 0 ? args[++index] : token.slice(equalsIndex + 1);
    if (!value?.trim() || value.startsWith("--")) throw new Error(`Missing value for ${option}`);
    values.set(option, value);
  }

  function numberOption(name: string, fallback: number): number {
    const raw = values.get(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error(`${name} requires a finite number`);
    return value;
  }

  function hoursOption(name: string, fallback: number): number {
    const ms = Math.round(numberOption(name, fallback) * HOUR_MS);
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error(`${name} must be positive and fit in milliseconds`);
    return ms;
  }

  const asset = values.get("--asset") ?? "all";
  const selectedAsset = ASSETS.find((candidate) => candidate === asset);
  if (asset !== "all" && !selectedAsset) throw new Error("--asset must be WETH, WBTC, WHSK or all");
  const side = values.get("--side") ?? "both";
  if (side !== "both" && side !== "buy" && side !== "sell") throw new Error("--side must be buy, sell or both");
  const sizeUsdt = numberOption("--size-usdt", REPLAY_DEFAULTS.sizeUsdt);
  if (sizeUsdt < 0.000001) throw new Error("--size-usdt must be at least one USDT base unit");
  const targetEdgeBps = numberOption("--target-bps", SMART_ORDER_DEFAULTS.targetEdgeBps);
  const worstEdgeBps = numberOption("--worst-bps", SMART_ORDER_DEFAULTS.worstEdgeBps);
  if (worstEdgeBps <= -10_000 || targetEdgeBps < worstEdgeBps) {
    throw new Error("Thresholds must satisfy -10000 < worst <= target");
  }
  const urgencyStartFraction = numberOption("--urgency-start", SMART_ORDER_DEFAULTS.urgencyStartFraction);
  if (urgencyStartFraction < 0 || urgencyStartFraction > 1) throw new Error("--urgency-start must be in [0, 1]");

  return {
    assets: selectedAsset ? [selectedAsset] : ASSETS,
    sides: side === "both" ? ["buy", "sell"] : [side],
    dataDir: resolve(values.get("--data-dir") ?? DEFAULT_DATA_DIR),
    everyMs: hoursOption("--every-hours", REPLAY_DEFAULTS.everyHours),
    horizonMs: hoursOption("--horizon-hours", SMART_ORDER_DEFAULTS.durationMs / HOUR_MS),
    sizeUsdt, targetEdgeBps, worstEdgeBps, urgencyStartFraction,
    forceCompleteAtDeadline: enabled.has("--force-at-deadline"),
    json: enabled.has("--json"),
  };
}

export async function runReplay(options: ReplayOptions) {
  const samples = await loadResearchSamples(options.dataDir, options.assets);
  const smartOrders = await Promise.all(options.assets.flatMap((asset) =>
    options.sides.map((side) => replaySmartOrders(asset, side, samples[asset], options))));
  const stopLoss = options.assets.map((asset) => replayStopLoss(asset, samples[asset]));
  const notes = [
    "Replay fills do not move the historical pool. Quotes use constant active liquidity and include the 0.3% swap fee. Results are before gas costs.",
    "The replay uses the latest available closed exchange bar within its lookback and assumes healthy external risk, gas and pause states.",
    "Start times follow the requested cadence on the historical sample grid. The sell input is fixed at the arrival pool mid. Orders whose deadline falls after the last sample are excluded.",
    "Each order edge averages fills by raw input, then each priced order contributes equally. Savings compare the executed unit price with the arrival full-size quote. Only completed orders contribute completion times.",
    "Hourly clips split the same raw input and use the first observation in each hourly slot starting at arrival. Missing slots leave the hourly benchmark unavailable.",
    "Stop results price the same asset amount at the trigger and at the first later observation inside 30 bps of the exchange, or the first observation at or after six hours. Both use the trigger reference. Events with no observed comparison are excluded.",
    "Research section 3 used a fixed +50 bps hurdle, an approximate trading cost and an unconditional final fill. This replay uses the quote model, clip ladder, pool jump gate and a declining hurdle.",
    options.forceCompleteAtDeadline
      ? "Force-at-deadline makes one attempt on the first sample at or after the deadline, with the worst edge and the usual gates."
      : "The remainder expires at the deadline.",
  ];
  return { settings: options, smartOrders, stopLoss, notes };
}

function formatNumber(value: number | null, scale = 1): string {
  return value === null ? "—" : (value * scale).toFixed(2);
}

export function formatReplayMarkdown(result: Awaited<ReturnType<typeof runReplay>>): string {
  const { settings, smartOrders, stopLoss, notes } = result;
  return [
    "# Historical order replay",
    "",
    `Orders start every ${settings.everyMs / HOUR_MS} h with a ${settings.horizonMs / HOUR_MS} h horizon and ${settings.sizeUsdt} USDT of input. The threshold moves from ${settings.targetEdgeBps} to ${settings.worstEdgeBps} bps after ${settings.urgencyStartFraction * 100}% of the horizon.`,
    "",
    "## Smart orders",
    "",
    "| Asset | Side | Orders | With fills | Complete | Agent mean edge (bps) | Agent median edge (bps) | Immediate mean edge (bps) | Hourly mean edge (bps) | Savings vs immediate (bps) | Median completion (h) |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...smartOrders.map((row) => {
      const completion = row.completionRate === null ? "—" : `${formatNumber(row.completionRate, 100)}%`;
      return `| ${row.asset} | ${row.side} | ${row.orderCount} | ${row.filledOrders} | ${completion} | ${formatNumber(row.meanEdgeBps)} | ${formatNumber(row.medianEdgeBps)} | ${formatNumber(row.immediateMeanEdgeBps)} | ${formatNumber(row.hourlyMeanEdgeBps)} | ${formatNumber(row.meanSavingsVsImmediateBps)} | ${formatNumber(row.medianTimeToCompleteMs, 1 / HOUR_MS)} |`;
    }),
    "",
    "## Stop-loss events",
    "",
    "| Asset | Events | Lag-aware mean (bps) | Pool-triggered mean (bps) | Exchange (bps) |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...stopLoss.map((row) =>
      `| ${row.asset} | ${row.eventCount} | ${formatNumber(row.lagAwareMeanBps)} | ${formatNumber(row.poolTriggeredMeanBps)} | ${formatNumber(row.exchangeMeanBps)} |`),
    "",
    ...notes.map((note) => `- ${note}`),
  ].join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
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
