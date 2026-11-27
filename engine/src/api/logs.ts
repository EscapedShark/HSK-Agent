import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ASSETS, SUMMARY_CONFIG } from '../config.ts';
import type { Asset } from '../config.ts';
import type { MonitorRecord } from '../monitor.ts';

const DAY_MS = 86_400_000;
const TAIL_BLOCK_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 1024 * 1024;
const HISTORY_TTL_MS = 10_000;
const MAX_CACHED_QUERIES = 32;
// The monitor writes these fields first. Other valid property orders fall back to JSON parsing.
const MONITOR_HEADER = /^\{"timestamp":"([^"]+)","intervalMs":[\d.]+,"asset":"([^"]+)"/;

type MarketRecord = MonitorRecord & { ageSeconds: number; stale: boolean };
type HistoryPoint = {
  t: string;
  poolMid: number | null;
  refMid: number | null;
  gapBps: number | null;
  buyEdgeBps: number | null;
  sellEdgeBps: number | null;
};

async function datedLogs(logDir: string): Promise<string[]> {
  const entries = await readdir(logDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries.filter(entry => entry.isFile() && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.name))
    .map(entry => entry.name)
    .sort();
}

function openLog(path: string) {
  return open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

function parseRecord(line: string): { record: MonitorRecord; timestampMs: number } | null {
  let record: MonitorRecord;
  try {
    record = JSON.parse(line) as MonitorRecord;
  } catch {
    return null;
  }
  const timestampMs = typeof record?.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  if (!Number.isFinite(timestampMs) || !ASSETS.includes(record.asset)
    || !Number.isFinite(record.intervalMs) || record.intervalMs <= 0
    || !Array.isArray(record.quotes) || !Array.isArray(record.sources)
    || typeof record.flags?.noReference !== 'boolean'
    || typeof record.flags?.unreliableReference !== 'boolean') return null;
  return { record, timestampMs };
}

async function* tailLines(path: string) {
  const file = await openLog(path);
  if (!file) return;
  try {
    const { size } = await file.stat();
    const buffer = Buffer.allocUnsafe(TAIL_BLOCK_BYTES);
    const floor = Math.max(0, size - MAX_TAIL_BYTES);
    let position = size;
    let suffix: Buffer[] = [];
    while (position > floor) {
      const start = Math.max(floor, position - buffer.length);
      const length = position - start;
      const { bytesRead } = await file.read(buffer, 0, length, start);
      if (bytesRead !== length) return;
      position = start;

      const chunk = buffer.subarray(0, bytesRead);
      let end = chunk.length;
      while (end > 0) {
        const newline = chunk.lastIndexOf(0x0a, end - 1);
        const part = chunk.subarray(newline + 1, end);
        if (newline >= 0 || position === 0) {
          const line = suffix.length ? Buffer.concat([part, ...suffix.reverse()]) : part;
          if (line.length) yield line.toString('utf8');
          suffix = [];
        } else if (part.length) {
          // The next read reuses the chunk buffer. The suffix can never exceed the tail budget.
          suffix.push(Buffer.from(part));
        }
        if (newline < 0) break;
        end = newline;
      }
    }
  } finally {
    await file.close();
  }
}

export async function readMarket(logDir: string, nowMs: number) {
  const market: Partial<Record<Asset, MarketRecord>> = {};
  const remaining = new Set<Asset>(ASSETS);
  for (const name of (await datedLogs(logDir)).reverse()) {
    for await (const line of tailLines(join(logDir, name))) {
      const parsed = parseRecord(line);
      if (!parsed || !remaining.delete(parsed.record.asset)) continue;
      market[parsed.record.asset] = marketRecord(parsed.record, nowMs);
      if (remaining.size === 0) return market;
    }
  }
  return market;
}

export function marketRecord(record: MonitorRecord, nowMs: number): MarketRecord {
  const ageSeconds = Math.max(0, (nowMs - Date.parse(record.timestamp)) / 1000);
  return { ...record, ageSeconds, stale: ageSeconds > 30 };
}

function numberOrNull(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export async function* streamMarketRecords(logDir: string, asset: Asset, cutoff: number, nowMs: number) {
  const firstDay = Math.floor(cutoff / DAY_MS);
  const lastDay = Math.floor(nowMs / DAY_MS);
  for (const name of await datedLogs(logDir)) {
    const day = Date.parse(name.slice(0, 10)) / DAY_MS;
    if (!(day >= firstDay && day <= lastDay)) continue;
    const file = await openLog(join(logDir, name));
    if (!file) continue;
    try {
      for await (const line of file.readLines()) {
        const header = MONITOR_HEADER.exec(line);
        if (header) {
          const timestampMs = Date.parse(header[1]);
          if (header[2] !== asset || !(timestampMs >= cutoff && timestampMs <= nowMs)) continue;
        }
        const parsed = parseRecord(line);
        if (!parsed || parsed.record.asset !== asset || parsed.timestampMs < cutoff || parsed.timestampMs > nowMs) {
          continue;
        }
        yield parsed;
      }
    } finally {
      await file.close();
    }
  }
}

async function* historyPoints(logDir: string, asset: Asset, cutoff: number, nowMs: number) {
  for await (const { record, timestampMs } of streamMarketRecords(logDir, asset, cutoff, nowMs)) {
    const quote = record.quotes.find(entry => entry?.sizeUsdt === SUMMARY_CONFIG.edgeSizeUsdt);
    yield {
      t: new Date(timestampMs).toISOString(),
      poolMid: numberOrNull(record.poolMid),
      refMid: numberOrNull(record.refMid),
      gapBps: numberOrNull(record.gapBps),
      buyEdgeBps: numberOrNull(quote?.buyEdgeBps),
      sellEdgeBps: numberOrNull(quote?.sellEdgeBps),
    };
  }
}

async function readHistory(logDir: string, asset: Asset, hours: number, maxPoints: number, nowMs: number) {
  const retained: HistoryPoint[] = [];
  let last: HistoryPoint | undefined;
  let stride = 1;
  let index = 0;
  for await (const point of historyPoints(logDir, asset, nowMs - hours * 3_600_000, nowMs)) {
    last = point;
    if (maxPoints > 1 && index % stride === 0) {
      // Double the stride when the buffer fills, preserving evenly spaced log indices.
      if (retained.length === maxPoints * 2) {
        for (let i = 0; i < maxPoints; i++) retained[i] = retained[i * 2];
        retained.length = maxPoints;
        stride *= 2;
      }
      if (index % stride === 0) retained.push(point);
    }
    index++;
  }
  if (!last) return [];
  if (maxPoints === 1) return [last];
  if (retained.at(-1) !== last) retained.push(last);
  retained.sort((a, b) => a.t < b.t ? -1 : Number(a.t > b.t));
  if (retained.length <= maxPoints) return retained;
  return Array.from({ length: maxPoints }, (_, i) => retained[Math.round(i * (retained.length - 1) / (maxPoints - 1))]);
}

export function createHistoryReader(logDir: string) {
  const cache = new Map<string, { createdAt: number; result: Promise<HistoryPoint[]> }>();
  return function (asset: Asset, hours: number, maxPoints: number, nowMs: number) {
    const key = `${asset}:${hours}:${maxPoints}`;
    for (const [cachedKey, entry] of cache) {
      if (nowMs < entry.createdAt || nowMs - entry.createdAt >= HISTORY_TTL_MS) cache.delete(cachedKey);
    }
    const cached = cache.get(key);
    if (cached) return cached.result;
    if (cache.size >= MAX_CACHED_QUERIES) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    const result = readHistory(logDir, asset, hours, maxPoints, nowMs).catch(error => {
      if (cache.get(key)?.result === result) cache.delete(key);
      throw error;
    });
    cache.set(key, { createdAt: nowMs, result });
    return result;
  };
}
