import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { ASSETS, DEFAULT_LOG_DIR, SUMMARY_CONFIG } from "./config.ts";
import type { Asset } from "./config.ts";
import type { MonitorRecord } from "./monitor.ts";

const DAY_MS = 86_400_000;
const {
  edgeSizeUsdt,
  gapThresholdsBps,
  episodeThresholdsBps,
  edgeThresholdsBps,
  maxEpisodeCadenceRatio,
} = SUMMARY_CONFIG;

export type SummarySample = {
  asset: Asset;
  timestampMs: number;
  intervalMs: number;
  gapBps: number | null;
  buyEdgeBps: number | null;
  sellEdgeBps: number | null;
  oracleAgeSeconds: bigint | null;
  noReference: boolean;
  unreliableReference: boolean;
  sources: Pick<MonitorRecord["sources"][number], "source" | "status">[];
};

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function numberOrNull(value: unknown): number | null {
  return finite(value) ? value : null;
}

export function parseMonitorLine(line: string): SummarySample {
  const record = JSON.parse(line) as MonitorRecord;
  const timestampMs = typeof record?.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
  if (
    !finite(timestampMs) || !ASSETS.includes(record.asset)
    || !finite(record.intervalMs) || record.intervalMs <= 0
    || !Array.isArray(record.quotes) || !Array.isArray(record.sources)
    || typeof record.flags?.noReference !== "boolean"
    || typeof record.flags?.unreliableReference !== "boolean"
  ) {
    throw new Error("Invalid monitor record");
  }
  const quote = record.quotes.find((entry) => entry.sizeUsdt === edgeSizeUsdt);
  const age = record.oracle?.ageSeconds;
  const sources = record.sources.map(({ source, status }) => {
    if (typeof source !== "string" || !["ok", "error", "backoff"].includes(status)) {
      throw new Error("Invalid monitor source status");
    }
    return { source, status };
  });
  return {
    asset: record.asset,
    timestampMs,
    intervalMs: record.intervalMs,
    gapBps: numberOrNull(record.gapBps),
    buyEdgeBps: numberOrNull(quote?.buyEdgeBps),
    sellEdgeBps: numberOrNull(quote?.sellEdgeBps),
    oracleAgeSeconds: typeof age === "string" && /^\d+$/.test(age) ? BigInt(age) : null,
    noReference: record.flags.noReference,
    unreliableReference: record.flags.unreliableReference,
    sources,
  };
}

function ascending(values: number[]): number[] {
  return values.sort((left, right) => left - right);
}

export function percentile(sortedValues: readonly number[], fraction: number): number | null {
  if (sortedValues.length === 0) return null;
  const index = (sortedValues.length - 1) * fraction;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  return sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * (index - lower);
}

function share(count: number, total: number): number | null {
  return total > 0 ? count / total : null;
}

type GapObservation = { absGapBps: number | null; durationMs: number; continuesToNext: boolean };

function gapObservations(samples: readonly SummarySample[]): GapObservation[] {
  return samples.map((sample, index) => {
    const next = samples[index + 1];
    const elapsedMs = next ? next.timestampMs - sample.timestampMs : Infinity;
    const continuesToNext = elapsedMs <= sample.intervalMs * maxEpisodeCadenceRatio;
    return {
      absGapBps: sample.gapBps === null ? null : Math.abs(sample.gapBps),
      durationMs: continuesToNext ? elapsedMs : sample.intervalMs,
      continuesToNext,
    };
  });
}

function episodeStats(observations: readonly GapObservation[], thresholdBps: number) {
  const durationsSeconds: number[] = [];
  let durationMs: number | null = null;
  for (const observation of observations) {
    if (observation.absGapBps !== null && observation.absGapBps > thresholdBps) {
      durationMs = (durationMs ?? 0) + observation.durationMs;
      if (observation.continuesToNext) continue;
    }
    if (durationMs !== null) durationsSeconds.push(durationMs / 1000);
    durationMs = null;
  }
  return {
    count: durationsSeconds.length,
    medianDurationSeconds: percentile(ascending(durationsSeconds), 0.5),
  };
}

function summarizeEdges(values: number[]) {
  const sorted = ascending(values);
  return {
    samples: sorted.length,
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    shareAboveBps: Object.fromEntries(edgeThresholdsBps.map((threshold) => [
      threshold, share(sorted.filter((value) => value > threshold).length, sorted.length),
    ])),
  };
}

function summarizeAges(samples: readonly SummarySample[]) {
  const ages = samples.map((sample) => sample.oracleAgeSeconds)
    .filter((age): age is bigint => age !== null)
    .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  if (ages.length === 0) return { samples: 0, p50Seconds: null, maxSeconds: null };
  const middle = (ages.length - 1) / 2;
  const doubledMedian = ages[Math.floor(middle)] + ages[Math.ceil(middle)];
  return {
    samples: ages.length,
    p50Seconds: `${doubledMedian / 2n}${doubledMedian % 2n === 0n ? "" : ".5"}`,
    maxSeconds: ages[ages.length - 1].toString(),
  };
}

function summarizeAsset(samples: SummarySample[]) {
  samples.sort((left, right) => left.timestampMs - right.timestampMs);
  const first = samples[0];
  const last = samples.at(-1);
  const observations = gapObservations(samples);
  const timedGaps = observations.filter((point): point is GapObservation & { absGapBps: number } => (
    point.absGapBps !== null
  ));
  const gaps = ascending(observations.map((point) => point.absGapBps).filter(finite));
  const observedMs = timedGaps.reduce((total, point) => total + point.durationMs, 0);
  const sourceSuccesses = new Map<string, number>();
  for (const sample of samples) {
    for (const { source, status } of sample.sources) {
      sourceSuccesses.set(source, (sourceSuccesses.get(source) ?? 0) + (status === "ok" ? 1 : 0));
    }
  }
  return {
    samples: samples.length,
    startUtc: first ? new Date(first.timestampMs).toISOString() : null,
    endUtc: last ? new Date(last.timestampMs).toISOString() : null,
    spanSeconds: first && last ? (last.timestampMs - first.timestampMs) / 1000 : null,
    gap: {
      samples: gaps.length,
      p50: percentile(gaps, 0.5),
      p75: percentile(gaps, 0.75),
      p90: percentile(gaps, 0.9),
      p99: percentile(gaps, 0.99),
      max: gaps.at(-1) ?? null,
      observedSeconds: observedMs / 1000,
      shareAboveBps: Object.fromEntries(gapThresholdsBps.map((threshold) => [
        threshold,
        share(timedGaps.reduce((total, point) => (
          point.absGapBps > threshold ? total + point.durationMs : total
        ), 0), observedMs),
      ])),
    },
    buyEdge: summarizeEdges(samples.map((sample) => sample.buyEdgeBps).filter(finite)),
    sellEdge: summarizeEdges(samples.map((sample) => sample.sellEdgeBps).filter(finite)),
    episodes: Object.fromEntries(episodeThresholdsBps.map((threshold) => [
      threshold, episodeStats(observations, threshold),
    ])),
    sourceUptime: Object.fromEntries([...sourceSuccesses].sort(([left], [right]) => (
      left.localeCompare(right)
    )).map(([source, successTicks]) => [
      source, { successTicks, share: share(successTicks, samples.length) },
    ])),
    reference: {
      missingShare: share(samples.filter((sample) => sample.noReference).length, samples.length),
      unreliableShare: share(samples.filter((sample) => sample.unreliableReference).length, samples.length),
      missingOrUnreliableShare: share(samples.filter((sample) => (
        sample.noReference || sample.unreliableReference
      )).length, samples.length),
    },
    oracleAge: summarizeAges(samples),
  };
}

export function summarize(samples: readonly SummarySample[]) {
  return Object.fromEntries(ASSETS.map((asset) => [
    asset, summarizeAsset(samples.filter((sample) => sample.asset === asset)),
  ])) as Record<Asset, ReturnType<typeof summarizeAsset>>;
}

function filesInWindow(names: string[], days: number | null, nowMs: number): string[] {
  const today = Math.floor(nowMs / DAY_MS);
  return names.filter((name) => {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) return false;
    const day = Date.parse(name.slice(0, 10)) / DAY_MS;
    return Number.isFinite(day) && (days === null || (day <= today && day > today - days));
  }).sort();
}

export async function readSummarySamples(dir: string, days: number | null, nowMs = Date.now()) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = filesInWindow(entries.filter((entry) => entry.isFile()).map((entry) => entry.name), days, nowMs);
  const samples: SummarySample[] = [];
  let skippedLines = 0;
  for (const file of files) {
    const handle = await fs.open(join(dir, file), "r");
    try {
      for await (const line of handle.readLines()) {
        if (line.trim() === "") continue;
        try {
          samples.push(parseMonitorLine(line));
        } catch {
          skippedLines++;
        }
      }
    } finally {
      await handle.close();
    }
  }
  return { files, samples, skippedLines };
}

type CliOptions = { dir: string; days: number | null; json: boolean };

function parseArgs(args: readonly string[]): CliOptions {
  const options: CliOptions = { dir: DEFAULT_LOG_DIR, days: null, json: false };
  for (let index = 0; index < args.length; index++) {
    const option = args[index];
    if (option === "--json") {
      options.json = true;
    } else if (option === "--dir") {
      const dir = args[++index];
      if (!dir || dir.startsWith("--")) throw new Error("--dir requires a path");
      options.dir = resolve(dir);
    } else if (option === "--days") {
      const value = args[++index];
      const days = Number(value);
      if (!/^\d+$/.test(value ?? "") || !Number.isSafeInteger(days) || days < 1) {
        throw new Error("--days requires a positive integer");
      }
      options.days = days;
    } else {
      throw new Error(`Unknown argument ${option}`);
    }
  }
  return options;
}

function printTable(assets: ReturnType<typeof summarize>) {
  const rows: Record<string, string | number>[] = [];
  const display = (value: number | null | undefined) => value == null ? "—" : value.toFixed(2);
  const percent = (value: number | null | undefined) => value == null ? "—" : `${(100 * value).toFixed(2)}%`;
  const row = (metric: string, value: (asset: ReturnType<typeof summarizeAsset>) => string | number) => {
    const entries = ASSETS.map((asset) => [asset, value(assets[asset])]);
    rows.push({ Metric: metric, ...Object.fromEntries(entries) });
  };

  row("Samples", (stats) => stats.samples);
  row("First sample UTC", (stats) => stats.startUtc ?? "—");
  row("Last sample UTC", (stats) => stats.endUtc ?? "—");
  row("Sample span (s)", (stats) => display(stats.spanSeconds));
  row("|Gap| samples", (stats) => stats.gap.samples);
  row("|Gap| observed (s)", (stats) => display(stats.gap.observedSeconds));
  for (const metric of ["p50", "p75", "p90", "p99", "max"] as const) {
    row(`|Gap| ${metric} (bps)`, (stats) => display(stats.gap[metric]));
  }
  for (const threshold of gapThresholdsBps) {
    row(`Time |gap| > ${threshold} bps`, (stats) => percent(stats.gap.shareAboveBps[threshold]));
  }
  for (const [label, key] of [["Buy", "buyEdge"], ["Sell", "sellEdge"]] as const) {
    row(`${label} ${edgeSizeUsdt} USDT samples`, (stats) => stats[key].samples);
    for (const metric of ["p50", "p90"] as const) {
      row(`${label} ${edgeSizeUsdt} USDT ${metric} (bps)`, (stats) => display(stats[key][metric]));
    }
    for (const threshold of edgeThresholdsBps) {
      row(`${label} ${edgeSizeUsdt} USDT > ${threshold} bps`, (stats) => percent(stats[key].shareAboveBps[threshold]));
    }
  }
  for (const threshold of episodeThresholdsBps) {
    row(`Episodes |gap| > ${threshold} bps`, (stats) => stats.episodes[threshold].count);
    row(`Median episode > ${threshold} bps (s)`, (stats) => display(stats.episodes[threshold].medianDurationSeconds));
  }
  const sources = [...new Set(ASSETS.flatMap((asset) => Object.keys(assets[asset].sourceUptime)))].sort();
  for (const source of sources) {
    row(`${source} uptime`, (stats) => percent(stats.sourceUptime[source]?.share));
  }
  row("Missing reference", (stats) => percent(stats.reference.missingShare));
  row("Unreliable reference", (stats) => percent(stats.reference.unreliableShare));
  row("Missing or unreliable reference", (stats) => percent(stats.reference.missingOrUnreliableShare));
  row("Oracle age samples", (stats) => stats.oracleAge.samples);
  row("Oracle age p50 (s)", (stats) => stats.oracleAge.p50Seconds ?? "—");
  row("Oracle age max (s)", (stats) => stats.oracleAge.maxSeconds ?? "—");
  console.table(rows);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { files, samples, skippedLines } = await readSummarySamples(options.dir, options.days);
  const assets = summarize(samples);
  if (options.json) {
    console.log(JSON.stringify({ files, skippedLines, edgeSizeUsdt, assets }, null, 2));
    return;
  }
  if (samples.length === 0) console.log(`No monitor samples found in ${options.dir}`);
  if (skippedLines > 0) console.log(`Skipped ${skippedLines} invalid JSONL line(s)`);
  printTable(assets);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
