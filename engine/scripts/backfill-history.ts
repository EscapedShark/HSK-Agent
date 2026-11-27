import { createHash } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as waitForRpc } from "node:timers/promises";
import { parseArgs } from "node:util";
import { toFunctionSelector } from "viem";
import type { Asset } from "../src/config.ts";

export type JsonRequest = (url: string, init?: RequestInit) => Promise<unknown>;
type RpcCall = { method: "eth_getBlockByNumber" | "eth_call" | "eth_getCode"; params: unknown[] };
type RpcReply = { id: number; result?: unknown; error?: { message?: string } };
// BACKFILL_RPC_URL points the backfill at another archive endpoint (for example https://hashkey.drpc.org),
// so a long run does not eat the rate limit the live engine needs on the official RPC.
const ARCHIVE_URL = process.env.BACKFILL_RPC_URL?.trim() || "https://mainnet.hsk.xyz";
// Keyless third-party endpoints allow smaller batches (thirdweb: 25), so this can be lowered per run.
const BATCH_LIMIT = Math.min(40, Math.max(1, Number(process.env.BACKFILL_BATCH_LIMIT) || 40));

/** Batch archive reads independently of the live engine's RPC client. */
export class ArchiveRpc {
  private requestJson: JsonRequest;

  constructor(requestJson: JsonRequest) {
    this.requestJson = requestJson;
  }

  async batch(calls: RpcCall[]): Promise<unknown[]> {
    const results: unknown[] = [];
    for (let start = 0; start < calls.length; start += BATCH_LIMIT) {
      const batch = calls.slice(start, start + BATCH_LIMIT);
      const body = JSON.stringify(batch.map((call, id) => ({ jsonrpc: "2.0", id, ...call })));
      for (let attempt = 0; ; attempt++) {
        // HTTP failures and rate limits are handled by the shared per-host transport.
        const reply = await this.requestJson(ARCHIVE_URL, {
          method: "POST", headers: { "Content-Type": "application/json" }, body,
        });
        try {
          if (!Array.isArray(reply)) throw new Error("archive RPC rejected the batch: " + JSON.stringify(reply).slice(0, 200));
          const indexed = new Map(reply.map((item: RpcReply) => [item.id, item]));
          const chunk = batch.map((call, id) => {
            const item = indexed.get(id);
            if (item?.error || item?.result == null) {
              throw new Error(call.method + " " + JSON.stringify(call.params) + ": " + (item?.error?.message || "missing result"));
            }
            return item.result;
          });
          if (reply.length !== batch.length) throw new Error("archive RPC returned the wrong batch size");
          results.push(...chunk);
          break;
        } catch (error) {
          if (attempt >= 3) throw error;
          await waitForRpc(500 * 2 ** attempt);
        }
      }
    }
    return results;
  }
}

export type ArchiveBlock = { number: number; ts: number };
const hexBlock = (height: number) => "0x" + height.toString(16);

async function blockHeaders(rpc: ArchiveRpc, heights: (number | "latest")[]): Promise<ArchiveBlock[]> {
  const replies = await rpc.batch(heights.map(height => ({
    method: "eth_getBlockByNumber", params: [height === "latest" ? height : hexBlock(height), false],
  })));
  return replies.map((reply, i) => {
    const header = reply as { number: string; timestamp: string };
    const number = Number(header.number);
    const ts = Number(header.timestamp);
    if (!/^0x[0-9a-f]+$/i.test(header.number) || !/^0x[0-9a-f]+$/i.test(header.timestamp)
      || !Number.isSafeInteger(number) || !Number.isSafeInteger(ts)
      || (heights[i] !== "latest" && number !== heights[i])) {
      throw new Error("Invalid archive header for block " + heights[i]);
    }
    return { number, ts };
  });
}

export async function archiveHead(rpc: ArchiveRpc): Promise<ArchiveBlock> {
  return (await blockHeaders(rpc, ["latest"]))[0];
}

export class BlockTimeGrid {
  private rpc: ArchiveRpc;
  private anchors: ArchiveBlock[];

  private constructor(rpc: ArchiveRpc, anchors: ArchiveBlock[]) {
    this.rpc = rpc;
    this.anchors = anchors;
  }

  static async create(rpc: ArchiveRpc, firstTarget: number, lastTarget: number, spacing = 21_600) {
    const [genesis, head] = await blockHeaders(rpc, [0, "latest"]);
    if (lastTarget > head.ts) {
      throw new Error("Last target " + lastTarget + " is ahead of archive head " + head.ts + "; retry after it is mined");
    }
    if (firstTarget < genesis.ts || firstTarget > lastTarget) {
      throw new Error("Sampling range is outside archive coverage at " + new Date(head.ts * 1000).toISOString());
    }
    if (!Number.isSafeInteger(spacing) || spacing < 1) throw new Error("Grid spacing must be positive");
    const lastIndex = Math.ceil(head.number / spacing);
    const anchors = new Map<number, ArchiveBlock>([[0, genesis], [head.number, head]]);
    const read = async (heights: number[]) => {
      const missing = [...new Set(heights)].filter(height => !anchors.has(height));
      for (const block of await blockHeaders(rpc, missing)) anchors.set(block.number, block);
    };

    // Binary-search grid indices first, so a short extension only downloads nearby anchors.
    const bounds = [firstTarget, lastTarget].map(target => ({ target, low: 0, high: lastIndex }));
    while (bounds.some(bound => bound.high - bound.low > 1)) {
      const active = bounds.filter(bound => bound.high - bound.low > 1);
      const mids = active.map(b => Math.floor((b.low + b.high) / 2));
      await read(mids.map(mid => mid * spacing));
      active.forEach((bound, i) => {
        if (anchors.get(mids[i] * spacing)!.ts <= bound.target) bound.low = mids[i];
        else bound.high = mids[i];
      });
    }
    const heights = [];
    for (let i = bounds[0].low; i <= bounds[1].high; i++) heights.push(Math.min(head.number, i * spacing));
    await read(heights);
    return new BlockTimeGrid(rpc, heights.map(height => anchors.get(height)!));
  }

  async resolveAvailable(targets: number[]): Promise<(ArchiveBlock | null)[]> {
    const states = targets.map(target => {
      let left = 0;
      let right = this.anchors.length - 1;
      while (right - left > 1) {
        const mid = Math.floor((left + right) / 2);
        if (this.anchors[mid].ts <= target) left = mid;
        else right = mid;
      }
      const low = this.anchors[left];
      const high = this.anchors[right];
      if (target < low.ts || target > high.ts) throw new Error("Target outside block time grid: " + target);
      const blocksPerSecond = (high.number - low.number) / (high.ts - low.ts || 1);
      // Start at the interpolated block. When it misses, bracket locally before bisecting.
      const guess = Math.floor(low.number + (target - low.ts) * blocksPerSecond);
      const done = high.ts <= target ? high : low.ts === target ? low : undefined;
      return { target, low, high, guess, done, blocksPerSecond, direction: 0, step: 0, bisect: false };
    });
    const cached = new Map<number, ArchiveBlock>();
    for (;;) {
      const active = states.filter(s => !s.done && s.high.number - s.low.number > 1);
      if (!active.length) break;
      for (const s of active) s.guess = Math.max(s.low.number + 1, Math.min(s.high.number - 1, s.guess));
      const probes = active.flatMap(s => !s.direction && s.guess + 1 < s.high.number
        ? [s.guess, s.guess + 1] : [s.guess]);
      const heights = [...new Set(probes)].filter(height => !cached.has(height));
      for (const header of await blockHeaders(this.rpc, heights)) cached.set(header.number, header);
      for (const s of active) {
        let block = cached.get(s.guess)!;
        const next = cached.get(block.number + 1);
        if (next && next.ts <= s.target) block = next;
        else if (next && block.ts <= s.target) {
          s.done = block;
          continue;
        }
        if (block.ts === s.target) {
          s.done = block;
          continue;
        }
        const direction = block.ts < s.target ? 1 : -1;
        if (direction === 1) s.low = block;
        else s.high = block;
        if (s.direction && direction !== s.direction) s.bisect = true;
        s.direction = direction;
        if (s.bisect) {
          s.guess = Math.floor((s.low.number + s.high.number) / 2);
        } else {
          s.step = Math.max(1, s.step * 2, Math.round(Math.abs(s.target - block.ts) * s.blocksPerSecond));
          s.guess = block.number + direction * s.step;
        }
      }
    }
    return states.map(s => {
      const block = s.done ?? s.low;
      return s.target - block.ts <= 30 ? block : null;
    });
  }

  async resolve(targets: number[]): Promise<ArchiveBlock[]> {
    return (await this.resolveAvailable(targets)).map((block, i) => {
      if (!block) throw new Error("No block within 30s before target " + targets[i]);
      return block;
    });
  }
}

const mainPools = [
  { address: "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC", creation: 17_714_162 },
  { address: "0xb92b79ed6b370D5cFee2E14B1D0983C258304C16", creation: 21_198_259 },
  { address: "0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A", creation: 21_201_184 },
];
const smallAddresses = [
  "0xc070B6a1386b0f13Caf24168539C2566Bda11E47",
  "0x340bDfC78724B3C4E28385462D9A36d469ad047B",
  "0xF8365695ccC4FCa53241d7d42BbDc3b2e7d43AE4",
];
const slot0Selector = toFunctionSelector("slot0()");
const liquiditySelector = toFunctionSelector("liquidity()");
const smallSelectors = ["getPMMStateForCall()", "getReserves()", "getReserves()"].map(sig => toFunctionSelector(sig));

export async function readPoolRows(rpc: ArchiveRpc, blocks: ArchiveBlock[], only: { onchain: boolean; small: boolean }) {
  const onchain = only.onchain ? blocks.map(b => [String(b.number), String(b.ts), "", "", "", "", "", ""]) : [];
  const small = only.small ? blocks.map(b => [String(b.number), "", "", "", "", "", "", "", "", ""]) : [];
  type Destination = { row: string[]; column: number; word: number };
  type Probe = { address: string; block: string; data: string; allowAbsent: boolean; fields: Destination[] };
  const probes: Probe[] = [];
  blocks.forEach((block, index) => {
    const tag = hexBlock(block.number);
    for (const [i, pool] of mainPools.entries()) {
      if (block.number < pool.creation || (!only.onchain && !(only.small && i === 0))) continue;
      for (const [j, data] of [slot0Selector, liquiditySelector].entries()) {
        const fields: Destination[] = [];
        if (only.onchain) fields.push({ row: onchain[index], column: 2 + i + 3 * j, word: 0 });
        if (only.small && i === 0) fields.push({ row: small[index], column: 1 + j, word: 0 });
        probes.push({ address: pool.address, block: tag, data, allowAbsent: false, fields });
      }
    }
    if (!only.small) return;
    smallAddresses.forEach((address, i) => {
      // stage3.py retained DODO's B,Q,B0 (words 2–4) and V2 reserve0,reserve1.
      const words = i === 0 ? [2, 3, 4] : [0, 1];
      const column = [3, 6, 8][i];
      const fields = words.map((word, j) => ({ row: small[index], column: column + j, word }));
      probes.push({ address, block: tag, data: smallSelectors[i], allowAbsent: true, fields });
    });
  });

  const replies = await rpc.batch(probes.map(p => ({
    method: "eth_call", params: [{ to: p.address, data: p.data }, p.block],
  })));
  const absent: Probe[] = [];
  replies.forEach((raw, i) => {
    const probe = probes[i];
    if (probe.allowAbsent && raw === "0x") {
      absent.push(probe);
      return;
    }
    const lastWord = Math.max(...probe.fields.map(field => field.word));
    if (typeof raw !== "string" || !/^0x(?:[0-9a-f]{64})+$/i.test(raw) || raw.length < 2 + 64 * (lastWord + 1)) {
      throw new Error("Invalid archive call result for " + probe.address + " at " + probe.block);
    }
    for (const { row, column, word } of probe.fields) {
      row[column] = BigInt("0x" + raw.slice(2 + word * 64, 2 + (word + 1) * 64)).toString();
    }
  });
  // An empty return only means pre-deployment if the contract itself had no code.
  const codes = await rpc.batch(absent.map(p => ({ method: "eth_getCode", params: [p.address, p.block] })));
  codes.forEach((code, i) => {
    if (code !== "0x") throw new Error("Empty call result from deployed " + absent[i].address + " at " + absent[i].block);
  });
  return { onchain, small };
}

const ONCHAIN = "onchain_10min.csv";
const SMALL = "small_pools_10min.csv";
const ONCHAIN_HEADER = "block,ts,sq_whsk,sq_weth,sq_wbtc,l_whsk,l_weth,l_wbtc";
const SMALL_HEADER = "block,sqrtP,L,dodoB,dodoQ,dodoB0,woofB,woofQ,hypB,hypQ";
const CREATION_TIME = Date.parse("2026-01-30T12:17:39Z") / 1000;
const TARGETS_PER_BATCH = 200;

const HELP = `Usage: node scripts/backfill-history.ts [options]
  --out DIR                Output directory (default ../research/data/extended, relative to engine).
  --from ISO               First target, inclusive (default WHSK creation, 2026-01-30T12:17:39Z).
  --to ISO                 Last target, inclusive (default now). Date-only values mean UTC midnight.
  --interval-seconds N     Spacing of on-chain targets in seconds (default 600).
  --only onchain|small|cex Collect one group (default all). Each group resumes independently.
  --requests-per-second N  Maximum HTTP request starts per second per host (default 5).
  --help                   Show this help.

Rerun the same command after interruption. A later --to extends the files.
The first run fixes the sampling origin and spacing for this directory.
Omit --from and --interval-seconds on resume to reuse them.`;

function isoSeconds(value: string, flag: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  const ms = Date.parse(value);
  if (!match || !Number.isFinite(ms) || ms < 0 ||
      new Date(Date.parse(match[1])).toISOString().slice(0, 10) !== match[1]) {
    throw new Error(flag + " requires an ISO date or a timestamp with a timezone");
  }
  return Math.floor(ms / 1000);
}

export function parseBackfillArgs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    out: { type: "string" }, from: { type: "string" }, to: { type: "string" },
    "interval-seconds": { type: "string" }, only: { type: "string" },
    "requests-per-second": { type: "string" }, help: { type: "boolean" },
  } });
  const only = values.only;
  if (only !== undefined && only !== "onchain" && only !== "small" && only !== "cex") {
    throw new Error("--only must be onchain, small or cex");
  }
  const interval = values["interval-seconds"] === undefined ? undefined : Number(values["interval-seconds"]);
  if (interval !== undefined && (!Number.isSafeInteger(interval) || interval < 1)) {
    throw new Error("--interval-seconds requires a positive integer");
  }
  const rps = Number(values["requests-per-second"] ?? 5);
  if (!Number.isFinite(rps) || rps <= 0) throw new Error("--requests-per-second must be positive");
  const now = Math.floor(Date.now() / 1000);
  const to = values.to === undefined ? now : isoSeconds(values.to, "--to");
  if (to > now) throw new Error("--to is in the future");
  return {
    out: resolve(values.out ?? join(import.meta.dirname, "../../research/data/extended")),
    from: values.from === undefined ? undefined : isoSeconds(values.from, "--from"),
    to, interval, only, rps, help: values.help ?? false,
  };
}

/** Rate-limit HTTP starts (including retries); each JSON-RPC batch is one HTTP request. */
export function createJsonRequest(rps: number): JsonRequest {
  const nextStart = new Map<string, number>();
  return async (url, init) => {
    const host = new URL(url).host;
    for (let attempt = 0; ; attempt++) {
      // Recheck after waking: event-loop stalls must not bunch delayed requests together.
      let delay: number;
      while ((delay = (nextStart.get(host) ?? 0) - performance.now()) > 0) {
        await waitForRpc(Math.ceil(delay));
      }
      nextStart.set(host, performance.now() + 1000 / rps);
      let backoff = 500 * 2 ** attempt;
      try {
        const response = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
        if (response.ok) return await response.json();
        const retry = response.headers.get("retry-after");
        if (retry !== null) {
          const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
          if (Number.isFinite(ms)) backoff = Math.max(backoff, ms);
        }
        const detail = (await response.text()).slice(0, 500);
        throw Object.assign(new Error(host + " HTTP " + response.status + " " + detail), { status: response.status });
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (attempt >= 4 || (status && status < 500 && status !== 408 && status !== 429)) throw error;
        await waitForRpc(backoff);
      }
    }
  };
}

type Gap = { first: number; last: number };
interface FileProgress {
  next: number; // Next target (chain) or unexamined bar open (CEX), unix seconds.
  bytes: number;
  rows: number;
  firstOpen?: number;
  lastOpen?: number;
  gaps?: Gap[];
  segments?: CexSegment[];
}
interface Progress {
  version: 1;
  from: number;
  intervalSeconds: number;
  references?: Partial<Record<Asset, string>>;
  files: Record<string, FileProgress>;
}
interface Append {
  file: string;
  offset: number;
  text: string;
}
interface Pending {
  writes: Append[];
  progress: Progress;
}

const cexPath = (file: CexFile) => "cex/" + file;
function managedFiles() {
  return [ONCHAIN, SMALL, ...CEX_FILES.map(cexPath)];
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function atomicJson(path: string, value: unknown) {
  await writeFile(path + ".tmp", JSON.stringify(value, null, 2) + "\n", { flush: true });
  await rename(path + ".tmp", path);
}

// A named pipe is released by the OS even on process death. This also serializes
// separate --only invocations that share one checkpoint and exchange manifest.
async function lockOutput(out: string) {
  const canonical = await realpath(out);
  const key = createHash("sha256").update(process.platform === "win32" ? canonical.toLowerCase() : canonical)
    .digest("hex").slice(0, 32);
  const name = "hsk-history-" + key;
  const address = process.platform === "win32" ? "\\\\.\\pipe\\" + name :
    process.platform === "linux" ? "\0" + name : join(tmpdir(), name + ".sock");
  const server = createServer(socket => socket.destroy());
  await new Promise<void>((ok, fail) => {
    server.once("error", (error: NodeJS.ErrnoException) => fail(error.code === "EADDRINUSE"
      ? new Error("Another backfill holds the output directory: " + out) : error));
    server.listen(address, ok);
  });
  return () => new Promise<void>((ok, fail) => server.close(error => error ? fail(error) : ok()));
}

function exchangeManifest(progress: Progress) {
  const collected = CEX_FILES.filter(f => progress.files[cexPath(f)]);
  const files = Object.fromEntries(collected.map(f => [f, progress.files[cexPath(f)].segments ?? []]));
  const coverage = Object.fromEntries(collected.map(f => {
    const { rows, firstOpen, lastOpen } = progress.files[cexPath(f)];
    return [f, { rows, firstOpen: firstOpen ?? null, lastOpen: lastOpen ?? null }];
  }));
  return { files, coverage, references: progress.references };
}

/** Finish precisely the missing suffix, even if the previous process died mid-row. */
async function applyPending(out: string, pending: Pending) {
  const allowed = managedFiles();
  for (const { file, offset, text } of pending.writes) {
    if (!allowed.includes(file)) throw new Error("Invalid pending output " + file);
    const data = Buffer.from(text, "utf8");
    const handle = await open(join(out, file), "a+");
    try {
      const { size } = await handle.stat();
      if (size < offset || size > offset + data.length || offset + data.length !== pending.progress.files[file].bytes) {
        throw new Error("Unexpected CSV length while recovering " + file);
      }
      const prefix = Buffer.alloc(size - offset);
      if (prefix.length) {
        const { bytesRead } = await handle.read(prefix, 0, prefix.length, offset);
        if (bytesRead !== prefix.length || !prefix.equals(data.subarray(0, prefix.length))) {
          throw new Error("CSV differs from the pending append in " + file);
        }
      }
      if (prefix.length < data.length) await handle.writeFile(data.subarray(prefix.length));
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  if (pending.writes.some(w => w.file.startsWith("cex/"))) {
    const path = join(out, "cex/intervals.json");
    const existing = await readJson<Pick<Progress, "references">>(path);
    if (existing) pending.progress.references = existing.references;
    await atomicJson(path, exchangeManifest(pending.progress));
  }
  await atomicJson(join(out, "progress.json"), pending.progress);
  await unlink(join(out, "pending.json"));
}

async function recover(out: string) {
  const pending = await readJson<Pending>(join(out, "pending.json"));
  if (pending) await applyPending(out, pending);
  const checkpoint = await readJson<Progress>(join(out, "progress.json"));
  if (checkpoint && checkpoint.version !== 1) throw new Error("Unexpected progress.json version");
  for (const file of managedFiles()) {
    const size = (await stat(join(out, file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    }))?.size;
    if (size !== checkpoint?.files[file]?.bytes) {
      throw new Error("Existing " + file + " does not match progress.json in " + out);
    }
  }
  const path = join(out, "cex/intervals.json");
  const manifest = await readJson<Pick<Progress, "references">>(path);
  if (checkpoint && CEX_FILES.some(f => checkpoint.files[cexPath(f)])) {
    if (manifest === undefined) await atomicJson(path, exchangeManifest(checkpoint));
    else if (JSON.stringify(manifest.references) !== JSON.stringify(checkpoint.references)) {
      // The manifest owns the user's selection. Migrate existing checkpoints on resume.
      checkpoint.references = manifest.references;
      await atomicJson(join(out, "progress.json"), checkpoint);
    }
  } else if (manifest !== undefined) {
    throw new Error("Existing exchange interval manifest does not match progress.json in " + out);
  }
  return checkpoint;
}

type Update = { file: string; next: number; lines: string[]; gaps?: number[]; segments?: CexSegment[] };
async function commitBatch(out: string, current: Progress, updates: Update[]): Promise<Progress> {
  const progress = structuredClone(current);
  const writes: Append[] = [];
  for (const { file, next, lines, gaps, segments } of updates) {
    const previous = progress.files[file];
    const header = file === ONCHAIN ? ONCHAIN_HEADER : file === SMALL ? SMALL_HEADER : undefined;
    const all = !previous && header ? [header, ...lines] : lines;
    const text = all.length ? all.join("\n") + "\n" : "";
    const offset = previous?.bytes ?? 0;
    const entry = progress.files[file] = { ...previous, next, bytes: offset + Buffer.byteLength(text),
      rows: (previous?.rows ?? 0) + lines.length };
    if (segments && lines.length) {
      const firstOpen = Number(lines[0].split(",", 1)[0]);
      if (previous?.lastOpen !== undefined && firstOpen <= previous.lastOpen) throw new Error("Overlapping candles in " + file);
      entry.firstOpen ??= firstOpen;
      entry.lastOpen = Number(lines.at(-1)!.split(",", 1)[0]);
    }
    for (const ts of gaps ?? []) {
      const ranges = entry.gaps ??= [];
      const last = ranges.at(-1);
      if (last && last.last + progress.intervalSeconds === ts) last.last = ts;
      else ranges.push({ first: ts, last: ts });
    }
    for (const segment of segments ?? []) {
      const ranges = entry.segments ??= [];
      const last = ranges.at(-1);
      if (last && last.interval === segment.interval && last.to === segment.from) last.to = segment.to;
      else ranges.push(segment);
    }
    writes.push({ file, offset, text });
  }
  const pending = { writes, progress };
  await atomicJson(join(out, "pending.json"), pending);
  await applyPending(out, pending);
  return progress;
}

export const CEX_FILES = ["ETH_binance.csv", "BTC_binance.csv", "HSK_gate.csv", "HSK_mexc.csv"] as const;
export type CexFile = typeof CEX_FILES[number];

export interface CexSegment {
  from: number;
  to: number;
  interval: "5m" | "1h";
}

type CexGetJson = (url: string) => Promise<unknown>;

function gateRetentionError(error: unknown): boolean {
  if (!(error instanceof Error) || !("status" in error) || error.status !== 400) return false;
  // Gate rejects older windows even with a valid, bounded from/to query.
  return /too (?:long ago|old|far (?:back|in the past))|(?:points|candlesticks?) (?:are )?allowed (?:backwards?|in the past)|older than/i.test(error.message);
}

async function exchangeBars(
  file: CexFile, from: number, end: number, interval: CexSegment["interval"], getJson: CexGetJson,
): Promise<Map<number, string>> {
  const gate = file === "HSK_gate.csv";
  const mexc = file === "HSK_mexc.csv";
  let url: URL;
  if (gate) {
    url = new URL("https://api.gateio.ws/api/v4/spot/candlesticks");
    url.search = new URLSearchParams({
      currency_pair: "HSK_USDT", interval, from: String(from), to: String(end - 1),
    }).toString();
  } else {
    url = new URL(mexc ? "https://api.mexc.com/api/v3/klines" : "https://data-api.binance.vision/api/v3/klines");
    url.search = new URLSearchParams({
      symbol: file.startsWith("ETH") ? "ETHUSDT" : mexc ? "HSKUSDT" : "BTCUSDT",
      interval, startTime: String(from * 1000), endTime: String(end * 1000 - 1), limit: mexc ? "500" : "1000",
    }).toString();
  }

  let payload: unknown;
  try {
    payload = await getJson(url.href);
  } catch (error) {
    if (gate && gateRetentionError(error)) return new Map();
    throw error;
  }
  if (!Array.isArray(payload)) throw new Error(`Expected candlesticks from ${file} for ${from}..${end}`);
  const bars = new Map<number, string>();
  const step = interval === "5m" ? 300 : 3600;
  for (const row of payload) {
    if (!Array.isArray(row)) throw new Error(`Invalid candlestick in ${file}`);
    const rawOpen = String(row[0]);
    const open = Number(rawOpen) / (gate ? 1 : 1000);
    const close = String(row[gate ? 2 : 4]);
    if (!/^\d+$/.test(rawOpen) || !Number.isSafeInteger(open) || open % step !== 0 ||
        !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(close) || !(Number(close) > 0 && Number.isFinite(Number(close)))) {
      throw new Error(`Invalid ${interval} candlestick in ${file} at ${rawOpen}`);
    }
    if (open < from || open >= end) continue;
    if (bars.has(open) && bars.get(open) !== close) throw new Error(`Conflicting closes in ${file} at ${open}`);
    bars.set(open, close);
  }
  if (payload.length && !bars.size) throw new Error(`${file} returned only candles outside ${from}..${end}`);
  return bars;
}

function cexLines(bars: Map<number, string>): string[] {
  return Array.from(bars).sort(([left], [right]) => left - right).map(([open, close]) => `${open},${close}`);
}

/** UTC seconds. end is the exclusive limit on bar opens, rounded down to a completed 5m close. */
export async function fetchCexPage(file: CexFile, from: number, end: number, getJson: CexGetJson) {
  if (![from, end].every(t => Number.isSafeInteger(t) && t >= 0 && t % 300 === 0) || end <= from) {
    throw new Error("Expected a nonempty 5-minute-aligned exchange window");
  }
  if (file !== "HSK_gate.csv") {
    const limit = file === "HSK_mexc.csv" ? 500 : 1000;
    const pageEnd = Math.min(end, from + limit * 300);
    const bars = await exchangeBars(file, from, pageEnd, "5m", getJson);
    // A provider may truncate a page. Query the remainder before committing its range.
    const next = bars.size ? Math.max(...bars.keys()) + 300 : pageEnd;
    return { next, rows: cexLines(bars), segments: [{ from, to: next, interval: "5m" } as CexSegment], deferred: false };
  }

  // Keep requests below Gate's 1,000-candle ceiling and cut pages on hourly boundaries.
  const pageEnd = Math.min(end, Math.floor(from / 3600) * 3600 + 72 * 3600);
  const bars = await exchangeBars(file, from, pageEnd, "5m", getJson);
  const partialHour = Math.floor(pageEnd / 3600) * 3600;
  // An hourly close could occupy the missing :00 open once the hour finishes.
  // Hold its later fine bars too, so extending --to matches a single uninterrupted run.
  const deferred = partialHour < pageEnd && partialHour >= from && !bars.has(partialHour);
  const next = deferred ? partialHour : pageEnd;
  if (deferred) {
    for (const open of bars.keys()) if (open >= next) bars.delete(open);
  }

  const missingOpens: number[] = [];
  for (let hour = Math.ceil(from / 3600) * 3600; hour + 3600 <= next; hour += 3600) {
    if (!bars.has(hour)) missingOpens.push(hour);
  }
  const segments: CexSegment[] = [];
  function segment(start: number, stop: number, interval: CexSegment["interval"]) {
    if (start === stop) return;
    const previous = segments.at(-1);
    if (previous && previous.to === start && previous.interval === interval) previous.to = stop;
    else segments.push({ from: start, to: stop, interval });
  }
  let cursor = from;
  if (missingOpens.length) {
    const hourly = await exchangeBars(file, missingOpens[0], missingOpens[missingOpens.length - 1] + 3600, "1h", getJson);
    for (const hour of missingOpens) {
      segment(cursor, hour, "5m");
      // The two-column CSV has one row per open. Keep every 5m row, including :00
      // when it exists. A supplemental hourly close at a missing :00 may coexist
      // with later 5m rows in the same hour.
      const close = hourly.get(hour);
      if (close !== undefined) bars.set(hour, close);
      let firstFine = hour + 300;
      while (firstFine < hour + 3600 && !bars.has(firstFine)) firstFine += 300;
      segment(hour, firstFine, "1h");
      cursor = firstFine;
    }
  }
  segment(cursor, next, "5m");
  return { next, rows: cexLines(bars), segments, deferred };
}

export async function backfillHistory(options: ReturnType<typeof parseBackfillArgs>, request = createJsonRequest(options.rps)) {
  await mkdir(options.out, { recursive: true });
  const unlock = await lockOutput(options.out);
  try {
    await mkdir(join(options.out, "cex"), { recursive: true });
    const saved = await recover(options.out);
    const from = options.from ?? saved?.from ?? CREATION_TIME;
    const step = options.interval ?? saved?.intervalSeconds ?? 600;
    if (from > options.to) throw new Error("--from must be at or before --to");
    if (saved && (saved.from !== from || saved.intervalSeconds !== step)) {
      throw new Error("This directory uses a different --from or --interval-seconds. Omit them to resume, or select a new --out.");
    }
    let progress: Progress = saved ?? { version: 1, from, intervalSeconds: step, files: {} };
    if (!saved) await atomicJson(join(options.out, "progress.json"), progress);
    const chainFiles = [ONCHAIN, SMALL].filter(file =>
      !options.only || options.only === (file === ONCHAIN ? "onchain" : "small"));
    const exchanges = !options.only || options.only === "cex" ? CEX_FILES : [];
    const cexStart = Math.max(0, (Math.floor(from / 3600) - 1) * 3600);
    const cexEnd = Math.floor(options.to / 300) * 300; // exclude the still-open 5-minute candle
    const nextTarget = (file: string) => progress.files[file]?.next ?? from;
    const nextOpen = (file: CexFile) => progress.files[cexPath(file)]?.next ?? cexStart;
    // Weight remaining work by approximate HTTP batch counts. A page of 1000
    // exchange bars is much cheaper than 1000 archive observations.
    const remaining = () =>
      chainFiles.reduce((sum, file) => {
        const targets = Math.max(0, Math.floor((options.to - nextTarget(file)) / step) + 1);
        return sum + targets * (file === ONCHAIN ? 7 : 5) / BATCH_LIMIT;
      }, 0) + exchanges.reduce((sum, file) => {
        const bars = Math.max(0, (cexEnd - nextOpen(file)) / 300);
        return sum + bars / (file === "HSK_mexc.csv" || file === "HSK_gate.csv" ? 500 : 1000);
      }, 0);
    const rows = () => Object.values(progress.files).reduce((sum, stream) => sum + stream.rows, 0);
    const started = Date.now();
    const initialRemaining = remaining();
    const initialRows = rows();
    let lastReport = 0;
    const report = (finished = false) => {
      const now = Date.now();
      if (now - lastReport < 60_000) return;
      lastReport = now;
      const elapsed = Math.max(0.001, (now - started) / 1000);
      const left = remaining();
      const advanced = initialRemaining - left;
      let eta = "pending";
      if (!left) eta = "0s";
      else if (finished) eta = "pending a later end time or chain head";
      else if (advanced) eta = Math.ceil(left * elapsed / advanced) + "s";
      console.log(rows() + " rows on disk, " + ((rows() - initialRows) / elapsed).toFixed(1) + " rows/s, ETA " + eta);
    };
    const timer = setInterval(report, 60_000);
    try {
      let first = Math.min(...chainFiles.map(nextTarget));
      if (first <= options.to) {
        const rpc = new ArchiveRpc(request);
        const head = await archiveHead(rpc);
        const through = from + Math.floor((Math.min(head.ts, options.to) - from) / step) * step;
        if (through + step <= options.to) {
          console.warn("Targets after the archive head remain pending. Rerun when the chain reaches the requested end.");
        }
        if (first <= through) {
          const grid = await BlockTimeGrid.create(rpc, first, through);
          while (first <= through) {
            // Bring a lagging --only stream up to its sibling before sharing block/pool reads.
            const active = chainFiles.filter(file => nextTarget(file) === first);
            const limit = Math.min(through, ...chainFiles.filter(file => !active.includes(file)).map(file => nextTarget(file) - step));
            const count = Math.min(TARGETS_PER_BATCH, Math.floor((limit - first) / step) + 1);
            const targets = Array.from({ length: count }, (_, i) => first + i * step);
            const blocks = await grid.resolveAvailable(targets);
            const missing = targets.filter((_, i) => blocks[i] === null);
            const poolRows = await readPoolRows(rpc, blocks.filter(b => b !== null), {
              onchain: active.includes(ONCHAIN), small: active.includes(SMALL),
            });
            progress = await commitBatch(options.out, progress, active.map(file => ({
              file, next: first + count * step, gaps: missing,
              lines: (file === ONCHAIN ? poolRows.onchain : poolRows.small).map(row => row.join(",")),
            })));
            first = Math.min(...chainFiles.map(nextTarget));
          }
        }
      }
      for (const file of exchanges) {
        let start = nextOpen(file);
        while (start < cexEnd) {
          const page = await fetchCexPage(file, start, cexEnd, request);
          progress = await commitBatch(options.out, progress, [{
            file: cexPath(file), next: page.next, lines: page.rows, segments: page.segments,
          }]);
          if (page.deferred) break;
          start = page.next;
        }
      }
      report(true);
      return progress;
    } finally {
      clearInterval(timer);
    }
  } finally {
    await unlock();
  }
}

if (import.meta.main) {
  try {
    const options = parseBackfillArgs(process.argv.slice(2));
    if (options.help) console.log(HELP);
    else {
      await backfillHistory(options);
      console.log("Coverage and next cursors: " + join(options.out, "progress.json"));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
