import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { AUTO_GAP_DEFAULTS } from '../autogap/config.ts';
import { createAutoGapState } from '../autogap/decide.ts';
import type { AutoGapConfig, AutoGapDecision, AutoGapState } from '../autogap/types.ts';
import { ASSETS, ENGINE_DIR } from '../config.ts';
import type { Asset } from '../config.ts';
import type { ExecutionRequest, ExecutionResult } from '../exec/types.ts';
import type { MonitorRecord } from '../monitor.ts';
import type { ExecutionAmounts } from '../orders/report.ts';
import type { DcaPlan, Decision, Fill, Order, Side } from '../orders/types.ts';
import { createRiskState } from '../risk/index.ts';
import type { RiskState } from '../risk/index.ts';
import { parseStateJson, stringifyJson } from './json.ts';

export { stringifyJson } from './json.ts';
export { buildScoreboard } from './scoreboard.ts';

export const DEFAULT_STATE_DIR = join(ENGINE_DIR, 'data', 'state');
export const SHADOW_EVIDENCE = 'mainnet live, read-only';
export const CONTRACT_EVIDENCE = 'mainnet live, executed';

export interface RecordedFill extends Fill {
  readonly asset: Asset;
  readonly side: Side;
  readonly strategy: 'user' | 'autogap';
  readonly reasonHash: string;
  readonly simulated: boolean;
  readonly quote: ExecutionRequest['quote'];
  readonly oracle: MonitorRecord['oracle'];
  readonly usdtOracle: MonitorRecord['usdtOracle'];
  readonly sources: MonitorRecord['sources'];
  readonly evidence: typeof SHADOW_EVIDENCE | typeof CONTRACT_EVIDENCE;
}

export interface RecordedDecision {
  readonly orderId: string;
  readonly asset: Asset;
  readonly timestampMs: number;
  readonly block: string | null;
  readonly strategy: 'user' | 'autogap';
  readonly decision: Decision | AutoGapDecision;
  readonly reasonHash: string;
  readonly phase?: 'reserved';
  readonly execution?: ExecutionResult;
}

export interface ReportMetadata {
  readonly arrivalReference: number | null;
  readonly immediateQuote: ExecutionAmounts | null;
  readonly endedAtMs?: number;
}

export interface EngineState {
  readonly orders: Readonly<Record<string, Order>>;
  readonly plans: Readonly<Record<string, DcaPlan>>;
  readonly autoGap: Readonly<Record<Asset, { readonly config: AutoGapConfig; readonly state: AutoGapState }>>;
  readonly risk: RiskState;
  readonly lastDecisions: Readonly<Record<string, RecordedDecision>>;
  readonly reports: Readonly<Record<string, ReportMetadata>>;
}

type Evidence = { fill?: RecordedFill; decisions?: readonly RecordedDecision[] };

export interface StateStore {
  readonly state: EngineState;
  readonly fills: readonly RecordedFill[];
  // Callers serialize state transitions and derive `nextState` from the current state.
  commit(nextState: EngineState, evidence?: Evidence): Promise<void>;
}

type OrderState = Omit<EngineState, 'autoGap'>;
type Append = { offset: number; data: string };
type PendingCommit = { orders?: string; autoGap?: string; fills?: Append; decisions?: Append };

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function writeAtomic(path: string, data: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, data, { encoding: 'utf8', flag: 'wx', flush: true });
    await fs.rename(temporary, path);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function prepareAppend(path: string, data: string): Promise<Append> {
  try {
    return { offset: (await fs.stat(path)).size, data };
  } catch (error) {
    if (missing(error)) return { offset: 0, data };
    throw error;
  }
}

async function applyAppend(path: string, { offset, data }: Append): Promise<void> {
  const file = await fs.open(path, 'a+');
  try {
    const expected = Buffer.from(data);
    const { size } = await file.stat();
    const end = offset + expected.length;
    if (size < offset || size > end) throw new Error(`State journal changed during commit: ${path}`);
    if (size > offset) {
      // A crash can leave a partial append, including inside a multibyte character.
      const existing = Buffer.alloc(size - offset);
      const { bytesRead } = await file.read(existing, 0, existing.length, offset);
      if (bytesRead !== existing.length || !existing.equals(expected.subarray(0, existing.length))) {
        throw new Error(`State journal changed during commit: ${path}`);
      }
    }
    if (size < end) await file.appendFile(expected.subarray(size - offset));
    await file.sync();
  } finally {
    await file.close();
  }
}

async function readJsonLines<T>(path: string, accept: (value: T) => void): Promise<void> {
  const file = await fs.open(path, 'r').catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!file) return;
  try {
    for await (const line of file.readLines()) {
      if (line.trim()) accept(parseStateJson<T>(line));
    }
  } finally {
    await file.close();
  }
}

const waitMinute = (timestampMs: number) => Math.floor(timestampMs / 60_000);
const jsonLine = (value: unknown) => `${stringifyJson(value)}\n`;

export async function openStateStore({ dir = DEFAULT_STATE_DIR, nowMs = Date.now() }: {
  dir?: string;
  nowMs?: number;
} = {}): Promise<StateStore> {
  dir = resolve(dir);
  await fs.mkdir(dir, { recursive: true });
  const paths = {
    orders: join(dir, 'orders.json'), autoGap: join(dir, 'autogap.json'),
    fills: join(dir, 'fills.jsonl'), decisions: join(dir, 'decisions.jsonl'),
    pending: join(dir, 'pending.json'),
  };

  // The pending file is a commit record for the two snapshots and append-only
  // journals. Replay it before serving state, including when some writes finished.
  async function publish(pending: PendingCommit): Promise<void> {
    if (pending.orders !== undefined) await writeAtomic(paths.orders, pending.orders);
    if (pending.autoGap !== undefined) await writeAtomic(paths.autoGap, pending.autoGap);
    if (pending.fills) await applyAppend(paths.fills, pending.fills);
    if (pending.decisions) await applyAppend(paths.decisions, pending.decisions);
    await fs.unlink(paths.pending);
  }

  const pending = await readOptional(paths.pending);
  if (pending !== null) await publish(JSON.parse(pending) as PendingCommit);
  const [ordersJson, autoGapJson] = await Promise.all([readOptional(paths.orders), readOptional(paths.autoGap)]);
  let ordersPresent = ordersJson !== null;
  let autoGapPresent = autoGapJson !== null;
  let orderState: OrderState = {
    orders: {}, plans: {}, risk: createRiskState(nowMs), lastDecisions: {}, reports: {},
    ...(ordersJson === null ? {} : parseStateJson<Partial<OrderState>>(ordersJson)),
  };
  const autoGap = {} as Record<Asset, EngineState['autoGap'][Asset]>;
  const savedAutoGap = autoGapJson === null ? {} : parseStateJson<Partial<EngineState['autoGap']>>(autoGapJson);
  for (const asset of ASSETS) {
    const saved = savedAutoGap[asset];
    autoGap[asset] = { config: { ...AUTO_GAP_DEFAULTS, ...saved?.config }, state: saved?.state ?? createAutoGapState() };
  }
  let state: EngineState = { ...orderState, autoGap };
  const fills: RecordedFill[] = [];
  const lastWaitMinutes = new Map<string, number>();
  await Promise.all([
    readJsonLines<RecordedFill>(paths.fills, (fill) => fills.push(fill)),
    readJsonLines<RecordedDecision>(paths.decisions, ({ orderId, timestampMs, decision }) => {
      if (decision.action === 'wait') {
        lastWaitMinutes.set(orderId, Math.max(lastWaitMinutes.get(orderId) ?? -Infinity, waitMinute(timestampMs)));
      }
    }),
  ]);

  let writing = false;
  let needsRecovery = false;
  return {
    get state() { return state; },
    get fills() { return fills; },
    async commit(nextState, { fill, decisions = [] } = {}) {
      if (writing) throw new Error('Concurrent state commit');
      if (needsRecovery) throw new Error('State commit was interrupted. Restart the engine to recover it.');
      writing = true;
      try {
        const { autoGap: nextAutoGap, ...nextOrders } = nextState;
        const latest = Object.fromEntries(decisions.map((record) => [record.orderId, record]));
        const nextOrderState = decisions.length === 0 ? nextOrders : {
          ...nextOrders, lastDecisions: { ...nextOrders.lastDecisions, ...latest },
        };
        const newWaitMinutes = new Map<string, number>();
        const logged = decisions.filter(({ orderId, timestampMs, decision }) => {
          if (decision.action !== 'wait') return true;
          const minute = waitMinute(timestampMs);
          const previous = newWaitMinutes.get(orderId) ?? lastWaitMinutes.get(orderId) ?? -Infinity;
          if (minute <= previous) return false;
          newWaitMinutes.set(orderId, minute);
          return true;
        });
        const transaction: PendingCommit = {};
        if (!ordersPresent || Object.keys(nextOrderState).some((key) => {
          const field = key as keyof OrderState;
          return nextOrderState[field] !== orderState[field];
        })) transaction.orders = jsonLine(nextOrderState);
        if (!autoGapPresent || nextAutoGap !== state.autoGap) transaction.autoGap = jsonLine(nextAutoGap);
        if (fill) transaction.fills = await prepareAppend(paths.fills, jsonLine(fill));
        if (logged.length) transaction.decisions = await prepareAppend(paths.decisions, logged.map(jsonLine).join(''));
        if (Object.keys(transaction).length === 0) return;

        await writeAtomic(paths.pending, jsonLine(transaction));
        needsRecovery = true;
        await publish(transaction);
        needsRecovery = false;
        ordersPresent = true;
        autoGapPresent = true;
        orderState = nextOrderState;
        state = { ...orderState, autoGap: nextAutoGap };
        if (fill) fills.push(fill);
        for (const [id, minute] of newWaitMinutes) lastWaitMinutes.set(id, minute);
      } finally {
        writing = false;
      }
    },
  };
}
