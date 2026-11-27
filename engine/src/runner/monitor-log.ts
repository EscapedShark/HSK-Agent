import { appendFile, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { formatJsonl } from '../monitor.ts';
import type { MonitorRecord } from '../monitor.ts';

export async function appendMonitorTick(dir: string, records: readonly MonitorRecord[]) {
  const first = records[0];
  if (!first) return;
  const day = new Date(first.timestamp).toISOString().slice(0, 10);
  const file = join(dir, `${day}.jsonl`);
  await mkdir(dir, { recursive: true });
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && !info.isFile()) throw new Error(`Expected a regular log file at ${file}`);
  await appendFile(file, formatJsonl(records), 'utf8');
}
