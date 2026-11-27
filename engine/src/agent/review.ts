import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AUTO_GAP_DEFAULTS, AUTO_GAP_LIMITS } from '../autogap/config.ts';
import type { BacktestComparison } from '../autogap/backtest.ts';
import type { AutoGapConfig } from '../autogap/types.ts';
import { ASSETS } from '../config.ts';
import type { Asset } from '../config.ts';
import { AUTO_GAP_SETTING_KEYS } from './backend.ts';
import type { AutoGapSettingKey } from './backend.ts';
import { OpenAIError } from './openai.ts';
import type { ChatMessage } from './openai.ts';
import { redactSecrets } from './redact.ts';

/**
 * The AI review: on a schedule and after market events, the model reads one snapshot of the market, the
 * positions and the engine's own decision status, explains it in three languages and may propose auto-gap
 * setting changes. It never trades. Proposals are applied by the user, or by the optional autopilot when every
 * value sits inside AUTOPILOT_BOUNDS and the historical replay gate allows it. Both paths use dashboard validation.
 */

export type ReviewTrigger = 'startup' | 'schedule' | 'manual' | 'price_move' | 'large_gap' | 'new_fill' | 'long_hold';
export type Text3 = { en: string; zh: string; ko: string };
export type ProposalStatus = 'pending' | 'applied' | 'auto_applied' | 'dismissed' | 'superseded' | 'failed';
export type SettingChanges = { [K in AutoGapSettingKey]?: AutoGapConfig[K] };
type ReplayResult = Pick<BacktestComparison, 'deltaTotalUsdt' | 'period'> & {
  current: Pick<BacktestComparison['current'], 'totalPnlUsdt' | 'sells'>;
  proposed: Pick<BacktestComparison['proposed'], 'totalPnlUsdt' | 'sells'>;
};
type ReplaySummary = {
  currentTotalUsdt: number; proposedTotalUsdt: number; deltaTotalUsdt: number;
  currentSells: number; proposedSells: number; days: number;
};
export type ReviewProposal = {
  asset: Asset;
  changes: SettingChanges;
  reason: Text3;
  status: ProposalStatus;
  withinAutopilot: boolean;
  backtest: ReplaySummary | null;
  replayGate: 'passed' | 'failed' | 'unavailable';
  replayBlockedAutopilot?: true;
  combinedReplayDeltaUsdt?: number | null;
  decidedAtMs?: number;
  error?: string;
};
export type RiskLevel = 'normal' | 'watch' | 'act';
export type Review = {
  id: string;
  timestampMs: number;
  trigger: ReviewTrigger;
  triggerDetail: string | null;
  model: string;
  evidence: string;
  inputHash: string;
  riskLevel: RiskLevel;
  headline: Text3;
  observations: Text3[];
  proposals: ReviewProposal[];
};
export type ReviewFailure = { timestampMs: number; trigger: ReviewTrigger; error: string };

export type ProbeAsset = { refMid: number | null; gapBps: number | null; openedAtMs: number | null };
export type Probe = { nowMs: number; assets: Partial<Record<Asset, ProbeAsset>>; fillCount: number };
export type Snapshot = { evidence: string } & Record<string, unknown>;

export interface ReviewDeps {
  /** Cheap state read on every engine tick to detect events. */
  probe(): Probe;
  /** The full, compact input for one review. */
  snapshot(): Promise<Snapshot>;
  /** The engine's current user-adjustable settings for an asset. */
  settings(asset: Asset): Record<AutoGapSettingKey, number | boolean> | null;
  backtest?(asset: Asset, changes: SettingChanges): Promise<ReplayResult>;
  withState<T>(work: () => Promise<T>): Promise<T>;
  /** Applies the changed fields through the engine's validation while the caller holds the state lock. */
  applyLocked(asset: Asset, changes: SettingChanges): Promise<unknown>;
}

export type Completer = {
  model: string;
  redact?: typeof redactSecrets;
  completeJson(messages: readonly ChatMessage[], name: string, schema: Record<string, unknown>): Promise<unknown>;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_KEPT = 200;
const TEXT_LIMIT = 600;
const PRICE_MOVE_BPS = 150;
const LARGE_GAP_BPS = 250;
const LARGE_GAP_RESET_BPS = 200;
const TRIGGER_PRIORITY: ReviewTrigger[] = ['price_move', 'large_gap', 'long_hold', 'new_fill'];

/** The autopilot may apply a proposal only when every value stays inside these ranges. It can switch an
 * asset off (that only reduces risk) but never on. */
export const AUTOPILOT_BOUNDS = {
  entryEdgeBps: [60, 300],
  takeProfitEdgeBps: [0, 200],
  clipUsdt: [AUTO_GAP_DEFAULTS.minClipUsdt, 50],
  maxInventoryUsdt: [AUTO_GAP_DEFAULTS.minClipUsdt, AUTO_GAP_DEFAULTS.budgetUsdt],
  cooldownMs: [MINUTE_MS, 240 * MINUTE_MS],
  stopLossBps: [100, 500],
} as const;

export const REVIEW_PROMPT = `You are the market reviewer inside Nunchi, an AI trading agent on HSK Chain. HSKSwap's main pools often lag the big exchanges for hours. Nunchi's engine trades that lag with fixed, auditable rules: auto-gap buys when the pool is at least entryEdgeBps cheaper than the exchange reference, and sells when it is at least takeProfitEdgeBps richer. After maxHoldHours the sell rule relaxes to unwindEdgeBps, after hardUnwindHours to urgentExitEdgeBps, and a stop-loss sells if the position loses stopLossBps at the exchange price. An on-chain contract enforces hard limits. You do not trade; you review.

You receive one JSON snapshot. Using only numbers that appear in it, return:
1. headline: one sentence on what the engine is doing now and why.
2. observations: up to 4 short, specific points. Good topics: the pool-versus-exchange gap and its direction over the last 24 hours; whether an open position can exit soon (status.exit: required versus current sell edge, hours until the rule relaxes, ifSoldNowUsdt versus the paper P&L marked at the exchange); entries blocked by the inventory cap or the edge; stale or unreliable data; the risk-limit state; what changed since previousReview.
Use radar to mention a notable opportunity or newly created pool when there is one. If priced cross-DEX routes are unprofitable, say so plainly. Cross-DEX routes are watch-only. If quotes are missing, say the route could not be evaluated.
3. proposals: 0 to 3 auto-gap setting changes, only when the data clearly supports them. Prefer no change. Give the reason in one sentence that cites the numbers. Fields you do not change must be null. Do not repeat a proposal from previousReview that the user dismissed unless the data moved a lot. Turning an asset on is the user's decision: you may suggest it, but state the risk.
4. riskLevel: normal (nothing needs attention), watch (keep an eye on something), act (the user should look now, for example unreliable data, a position stuck far from every exit, or a sharp exchange move).

Rules:
- Describe the engine's current action from engineState and status: it buys only when status.entry.blockedBy is null and sells only when status.exit.met is true. Otherwise it is holding or waiting; never say it is buying or selling when it is not.
- Every number you write must come from the snapshot. Round in the text: USDT to 2 decimals, bps to whole numbers, hours to 1 decimal, prices to at most 2 decimals.
- Shadow-mode fills are simulated, and P&L marked to the exchange is not realized; say so when it matters. Never promise profit.
- Each text is at most two short sentences. Prefer the most useful point over a complete list.
Write every text in three languages with the same meaning: en (English), zh (Simplified Chinese), ko (Korean). Use these dashboard terms:
- edge: 边际 / 엣지; gap: 价差 / 괴리; pool: 池子 / 풀; exchange reference: 交易所参考价 / 거래소 기준가
- inventory cap: 持仓上限 / 보유 물량 한도; take-profit: 止盈 / 익절; stop-loss: 止损 / 손절
- soft exit (after maxHoldHours): 放宽平仓 / 완화 청산; forced exit (after hardUnwindHours): 强制平仓 / 강제 청산
- shadow mode: 影子模式 / 섀도 모드; auto-gap: 自动价差 / 자동 갭 모드; bps stays "bps" in every language.`;

const text = { type: 'object', additionalProperties: false, required: ['en', 'zh', 'ko'], properties: {
  en: { type: 'string' }, zh: { type: 'string' }, ko: { type: 'string' },
} };
const nullable = (type: string) => ({ type: [type, 'null'] });

export const REVIEW_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['riskLevel', 'headline', 'observations', 'proposals'],
  properties: {
    riskLevel: { type: 'string', enum: ['normal', 'watch', 'act'] },
    headline: text,
    observations: { type: 'array', items: text },
    proposals: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['asset', 'changes', 'reason'],
      properties: {
        asset: { type: 'string', enum: [...ASSETS] },
        changes: { type: 'object', additionalProperties: false, required: [
          'enabled', 'entryEdgeBps', 'takeProfitEdgeBps', 'clipUsdt', 'maxInventoryUsdt', 'cooldownMinutes', 'stopLossBps',
        ], properties: {
          enabled: nullable('boolean'), entryEdgeBps: nullable('integer'), takeProfitEdgeBps: nullable('integer'),
          clipUsdt: nullable('number'), maxInventoryUsdt: nullable('number'), cooldownMinutes: nullable('number'),
          stopLossBps: nullable('integer'),
        } },
        reason: text,
      },
    } },
  },
} as const;

function cleanText(value: unknown): Text3 | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const pick = (key: string) => typeof record[key] === 'string' ? (record[key] as string).trim().slice(0, TEXT_LIMIT) : '';
  const en = pick('en');
  if (!en) return null;
  return { en, zh: pick('zh') || en, ko: pick('ko') || en };
}

function inRange(value: unknown, [min, max]: readonly [number, number], integer: boolean): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    && (!integer || Number.isInteger(value));
}

/** Converts the model's proposal into engine units and drops it if any value is out of range, if nothing
 * would change, or if the clip would exceed the inventory cap. */
export function validateProposal(raw: unknown, current: Record<AutoGapSettingKey, number | boolean> | null) {
  if (raw === null || typeof raw !== 'object') return null;
  const { asset, changes, reason } = raw as Record<string, unknown>;
  if (!ASSETS.includes(asset as Asset) || changes === null || typeof changes !== 'object') return null;
  const cleanReason = cleanText(reason);
  if (!cleanReason) return null;
  const input = changes as Record<string, unknown>;
  const result: SettingChanges = {};
  if (input.enabled !== null && input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') return null;
    result.enabled = input.enabled;
  }
  const numeric: [Exclude<AutoGapSettingKey, 'enabled'>, unknown, readonly [number, number], boolean][] = [
    ['entryEdgeBps', input.entryEdgeBps, AUTO_GAP_LIMITS.entryEdgeBps, true],
    ['takeProfitEdgeBps', input.takeProfitEdgeBps, AUTO_GAP_LIMITS.takeProfitEdgeBps, true],
    ['clipUsdt', input.clipUsdt, AUTO_GAP_LIMITS.clipUsdt, false],
    ['maxInventoryUsdt', input.maxInventoryUsdt, AUTO_GAP_LIMITS.maxInventoryUsdt, false],
    ['stopLossBps', input.stopLossBps, AUTO_GAP_LIMITS.stopLossBps, true],
  ];
  for (const [key, value, range, integer] of numeric) {
    if (value === null || value === undefined) continue;
    if (!inRange(value, range, integer)) return null;
    result[key] = value;
  }
  if (input.cooldownMinutes !== null && input.cooldownMinutes !== undefined) {
    if (!inRange(input.cooldownMinutes, AUTO_GAP_LIMITS.cooldownMinutes, false)) return null;
    result.cooldownMs = Math.round(input.cooldownMinutes * MINUTE_MS);
  }
  if (current) {
    for (const key of AUTO_GAP_SETTING_KEYS) if (Object.hasOwn(result, key) && result[key] === current[key]) delete result[key];
    const clip = (result.clipUsdt ?? current.clipUsdt) as number;
    const cap = (result.maxInventoryUsdt ?? current.maxInventoryUsdt) as number;
    if (clip > cap) return null;
  }
  if (!Object.keys(result).length) return null;
  return { asset: asset as Asset, changes: result, reason: cleanReason };
}

export function withinAutopilot(changes: SettingChanges) {
  return Object.entries(changes).every(([key, value]) => {
    if (key === 'enabled') return value === false;
    const bounds = AUTOPILOT_BOUNDS[key as keyof typeof AUTOPILOT_BOUNDS];
    return bounds !== undefined && typeof value === 'number' && value >= bounds[0] && value <= bounds[1];
  });
}

async function replayProposal(deps: ReviewDeps, asset: Asset, changes: SettingChanges): Promise<ReplaySummary | null> {
  if (!deps.backtest) return null;
  try {
    const { current, proposed, period, deltaTotalUsdt } = await deps.backtest(asset, changes);
    if (!period.from || !period.to || period.samples <= 0) return null;
    const duration = Date.parse(period.to) - Date.parse(period.from);
    if (!Number.isFinite(duration) || duration < 0 ||
        ![current.totalPnlUsdt, proposed.totalPnlUsdt, deltaTotalUsdt, current.sells, proposed.sells].every(Number.isFinite)) {
      return null;
    }
    return { currentTotalUsdt: current.totalPnlUsdt, proposedTotalUsdt: proposed.totalPnlUsdt, deltaTotalUsdt,
      currentSells: current.sells, proposedSells: proposed.sells, days: Math.round(duration / (24 * HOUR_MS) * 10) / 10 };
  } catch {
    return null;
  }
}

const replayFailed = (replay: ReplaySummary | null) => replay !== null && replay.deltaTotalUsdt < -0.5;
const disableOnly = (changes: SettingChanges) => changes.enabled === false && Object.keys(changes).length === 1;
type Decision = Pick<ReviewProposal, 'status' | 'decidedAtMs' | 'error' | 'replayBlockedAutopilot' | 'combinedReplayDeltaUsdt'>;
type LogLine = { type: 'review'; review: Review }
  | ({ type: 'decision'; id: string; index: number } & Decision);

export class ReviewConflictError extends Error {}

export function createReviewer({
  dir, now = Date.now, intervalMs = HOUR_MS, firstDelayMs = MINUTE_MS, minSpacingMs = 10 * MINUTE_MS,
  createCompleter, enabled = true,
}: {
  dir: string;
  now?: () => number;
  intervalMs?: number;
  firstDelayMs?: number;
  minSpacingMs?: number;
  /** Returns null when no API key is configured; read again for every review so a new key works at once. */
  createCompleter: () => Completer | null;
  enabled?: boolean;
}) {
  const logPath = join(dir, 'reviews.jsonl');
  const autopilotPath = join(dir, 'autopilot.json');
  const startedAtMs = now();
  let deps: ReviewDeps | undefined;
  let reviews: Review[] = [];
  let autopilot = { enabled: false, updatedAtMs: null as number | null };
  let loading: Promise<void> | undefined;
  let loaded = false;
  let running: Promise<Review | null> | null = null;
  let lastAttemptMs: number | null = null;
  let lastFailure: ReviewFailure | null = null;
  const pending = new Map<ReviewTrigger, string | null>();
  const prices: Partial<Record<Asset, { t: number; ref: number }[]>> = {};
  const largeGap: Partial<Record<Asset, boolean>> = {};
  const longHoldSeen: Partial<Record<Asset, number>> = {};
  let fillCount: number | null = null;

  async function append(...lines: LogLine[]) {
    await mkdir(dir, { recursive: true });
    await appendFile(logPath, lines.map(line => `${JSON.stringify(line)}\n`).join(''), 'utf8');
  }

  function ensureLoaded() {
    loading ??= (async () => {
      const source = await readFile(logPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const byId = new Map<string, Review>();
      // Older review logs may contain unredacted provider text. Keep it out of both the API and previousReview.
      const redact = (source && createCompleter()?.redact) || redactSecrets;
      for (const row of source.split('\n')) {
        if (!row.trim()) continue;
        let line: LogLine;
        try {
          line = JSON.parse(row, (key, value) =>
            (key === 'en' || key === 'zh' || key === 'ko') && typeof value === 'string' ? redact(value).text : value) as LogLine;
        } catch { continue; }
        if (line.type === 'review' && line.review?.id) {
          for (const proposal of line.review.proposals) {
            proposal.replayGate ??= 'unavailable';
            proposal.backtest ??= null;
          }
          byId.set(line.review.id, line.review);
        } else if (line.type === 'decision') {
          const { id, index, type, ...decision } = line;
          const proposal = byId.get(id)?.proposals[index];
          if (proposal) Object.assign(proposal, decision);
        }
      }
      reviews = [...byId.values()].sort((a, b) => a.timestampMs - b.timestampMs).slice(-MAX_KEPT);
      const saved = await readFile(autopilotPath, 'utf8').then(JSON.parse).catch(() => null) as { enabled?: unknown } | null;
      if (saved && typeof saved.enabled === 'boolean') autopilot = { enabled: saved.enabled, updatedAtMs: null };
      loaded = true;
    })();
    return loading;
  }

  function latestReviewMs() {
    return Math.max(lastAttemptMs ?? -Infinity, reviews.at(-1)?.timestampMs ?? -Infinity);
  }

  /** Collects events every tick; they wait in `pending` until spacing allows a review. */
  function collect(probe: Probe) {
    const t = probe.nowMs;
    for (const asset of ASSETS) {
      const item = probe.assets[asset];
      if (!item) continue;
      if (item.refMid !== null && Number.isFinite(item.refMid) && item.refMid > 0) {
        const series = prices[asset] ??= [];
        if (!series.length || t - series.at(-1)!.t >= MINUTE_MS) series.push({ t, ref: item.refMid });
        while (series.length && series[0].t < t - 2 * HOUR_MS) series.shift();
        const hourAgo = series.find(sample => sample.t >= t - HOUR_MS);
        if (hourAgo && t - hourAgo.t >= 45 * MINUTE_MS) {
          const moveBps = (item.refMid / hourAgo.ref - 1) * 10_000;
          if (Math.abs(moveBps) >= PRICE_MOVE_BPS && !pending.has('price_move')) {
            pending.set('price_move', `${asset} ${moveBps > 0 ? '+' : ''}${(moveBps / 100).toFixed(2)}% / 1 h`);
            series.splice(0, series.length - 1);
          }
        }
      }
      if (item.gapBps !== null && Number.isFinite(item.gapBps)) {
        if (Math.abs(item.gapBps) >= LARGE_GAP_BPS && !largeGap[asset]) {
          largeGap[asset] = true;
          if (!pending.has('large_gap')) pending.set('large_gap', `${asset} ${Math.round(item.gapBps)} bps`);
        } else if (Math.abs(item.gapBps) < LARGE_GAP_RESET_BPS) largeGap[asset] = false;
      }
      if (item.openedAtMs !== null && t - item.openedAtMs >= 24 * HOUR_MS && longHoldSeen[asset] !== item.openedAtMs) {
        longHoldSeen[asset] = item.openedAtMs;
        if (!pending.has('long_hold')) pending.set('long_hold', asset);
      }
    }
    if (fillCount !== null && probe.fillCount > fillCount && !pending.has('new_fill')) {
      pending.set('new_fill', `${probe.fillCount - fillCount}`);
    }
    fillCount = probe.fillCount;
  }

  function nextTrigger(t: number): [ReviewTrigger, string | null] | null {
    const last = latestReviewMs();
    if (!Number.isFinite(last)) return t - startedAtMs >= firstDelayMs ? ['startup', null] : null;
    if (t - last < minSpacingMs) return null;
    for (const kind of TRIGGER_PRIORITY) if (pending.has(kind)) return [kind, pending.get(kind) ?? null];
    return t - last >= intervalMs ? ['schedule', null] : null;
  }

  function previousSummary() {
    const previous = reviews.at(-1);
    if (!previous) return null;
    return {
      at: new Date(previous.timestampMs).toISOString(), riskLevel: previous.riskLevel, headline: previous.headline.en,
      proposals: previous.proposals.map(({ asset, changes, status }) => ({ asset, changes, status })),
    };
  }

  async function run(trigger: ReviewTrigger, detail: string | null = null): Promise<Review | null> {
    if (running) return running;
    running = (async () => {
      await ensureLoaded();
      const timestampMs = now();
      lastAttemptMs = timestampMs;
      pending.clear();
      const fail = (error: string) => {
        lastFailure = { timestampMs, trigger, error };
        return null;
      };
      if (!deps) return fail('not_attached');
      const completer = createCompleter();
      if (!completer) return fail('no_api_key');
      const snapshot = await deps.snapshot();
      const input = JSON.stringify({ trigger, triggerDetail: detail, ...snapshot, previousReview: previousSummary() });
      let output: unknown;
      try {
        output = await completer.completeJson([
          { role: 'system', content: REVIEW_PROMPT }, { role: 'user', content: input },
        ], 'nunchi_review', REVIEW_SCHEMA as unknown as Record<string, unknown>);
      } catch (error) {
        return fail(error instanceof OpenAIError ? error.code : 'unavailable');
      }
      const data = output as Record<string, unknown> | null;
      const headline = cleanText(data?.headline);
      if (!data || !headline) return fail('invalid_output');
      const riskLevel: RiskLevel = ['normal', 'watch', 'act'].includes(data.riskLevel as string)
        ? data.riskLevel as RiskLevel : 'watch';
      const observations = (Array.isArray(data.observations) ? data.observations : [])
        .map(cleanText).filter((item): item is Text3 => item !== null).slice(0, 4);
      const proposals: ReviewProposal[] = [];
      for (const raw of (Array.isArray(data.proposals) ? data.proposals : []).slice(0, 3)) {
        const asset = (raw as Record<string, unknown> | null)?.asset as Asset;
        const item = validateProposal(raw, ASSETS.includes(asset) ? deps.settings(asset) : null);
        if (!item) continue;
        const backtest = await replayProposal(deps, item.asset, item.changes);
        const replayGate = backtest === null ? 'unavailable' : replayFailed(backtest) ? 'failed' : 'passed';
        proposals.push({ ...item, status: 'pending', withinAutopilot: withinAutopilot(item.changes), backtest, replayGate });
      }
      const review: Review = {
        id: randomUUID(), timestampMs, trigger, triggerDetail: detail, model: completer.model,
        evidence: snapshot.evidence, inputHash: createHash('sha256').update(input).digest('hex'),
        riskLevel, headline, observations, proposals,
      };
      // A newer review replaces older suggestions that are still waiting.
      for (const old of reviews) {
        for (const [index, proposal] of old.proposals.entries()) {
          if (proposal.status !== 'pending') continue;
          proposal.status = 'superseded';
          proposal.decidedAtMs = timestampMs;
          await append({ type: 'decision', id: old.id, index, status: 'superseded', decidedAtMs: timestampMs });
        }
      }
      reviews = [...reviews, review].slice(-MAX_KEPT);
      const autoApply = autopilot.enabled;
      if (autoApply) {
        for (const proposal of proposals) {
          if (proposal.withinAutopilot && proposal.replayGate === 'failed' && !disableOnly(proposal.changes)) {
            proposal.replayBlockedAutopilot = true;
          }
        }
      }
      await append({ type: 'review', review });
      lastFailure = null;
      for (const asset of new Set(proposals.map(proposal => proposal.asset))) {
        if (!autoApply || !autopilot.enabled) break;
        const activeDeps = deps;
        await activeDeps.withState(async () => {
          if (!autopilot.enabled) return;
          const indexes = proposals.flatMap((p, i) => p.asset === asset && p.status === 'pending'
            && p.withinAutopilot && !p.replayBlockedAutopilot ? [i] : []);
          if (!indexes.length) return;
          const changes: SettingChanges = Object.assign({}, ...indexes.map(i => proposals[i].changes));
          if (indexes.some(i => Object.entries(proposals[i].changes).some(([key, value]) => changes[key as AutoGapSettingKey] !== value))) {
            await recordDecision(review, indexes, { status: 'failed', decidedAtMs: now(), error: 'Conflicting changes for the same setting.' });
            return;
          }
          const riskReducing = disableOnly(changes);
          const replay = riskReducing ? null : await replayProposal(activeDeps, asset, changes);
          // A user may switch autopilot off while the replay runs or while this asset waits for the lock.
          if (!autopilot.enabled) return;
          if (replayFailed(replay) || (indexes.length > 1 && replay === null && !riskReducing)) {
            await recordDecision(review, indexes, { status: 'pending', replayBlockedAutopilot: true,
              combinedReplayDeltaUsdt: replay?.deltaTotalUsdt ?? null });
            return;
          }
          await applyLocked(review, indexes, asset, changes, 'auto_applied');
        });
      }
      return review;
    })().finally(() => { running = null; });
    return running;
  }

  async function recordDecision(review: Review, indexes: number[], decision: Decision) {
    const lines = indexes.map((index): LogLine => {
      Object.assign(review.proposals[index], decision);
      return { type: 'decision', id: review.id, index, ...decision };
    });
    await append(...lines);
  }

  async function applyLocked(review: Review, indexes: number[], asset: Asset, changes: SettingChanges, status: 'applied' | 'auto_applied') {
    const decision: Decision = { status, decidedAtMs: now() };
    try {
      if (!deps) throw new Error('engine unavailable');
      await deps.applyLocked(asset, changes);
    } catch (failure) {
      decision.status = 'failed';
      decision.error = failure instanceof Error ? failure.message.slice(0, 200) : 'apply failed';
    }
    await recordDecision(review, indexes, decision);
  }

  function status() {
    const last = latestReviewMs();
    return {
      enabled, attached: Boolean(deps), running: Boolean(running), lastFailure, intervalMs,
      nextScheduledMs: Number.isFinite(last) ? last + intervalMs : startedAtMs + firstDelayMs,
      autopilot: { ...autopilot, bounds: AUTOPILOT_BOUNDS },
    };
  }

  return {
    attach(next: ReviewDeps) {
      deps = next;
      // Load saved reviews first, so a restart keeps the hourly rhythm instead of reviewing at once.
      void ensureLoaded().catch(() => { loaded = true; });
    },
    /** Called after each engine tick. Never throws and never blocks the tick loop. */
    afterTick() {
      if (!enabled || !deps || !loaded) return;
      try {
        const probe = deps.probe();
        // Keep sampling during a review, so a move that starts meanwhile still triggers the next one.
        collect(probe);
        if (running) return;
        const trigger = nextTrigger(probe.nowMs);
        if (trigger) void run(...trigger).catch(error => { lastFailure = { timestampMs: now(), trigger: trigger[0], error: String(error?.message ?? error).slice(0, 200) }; });
      } catch {
        // Event detection is best effort; the hourly schedule still runs.
      }
    },
    run: (trigger: ReviewTrigger = 'manual') => run(trigger),
    /** Resolves when no review is in progress. */
    idle: () => running ? running.then(() => {}, () => {}) : Promise.resolve(),
    async latest() {
      await ensureLoaded();
      return { status: status(), review: reviews.at(-1) ?? null };
    },
    async list(limit = 20) {
      await ensureLoaded();
      return { status: status(), reviews: reviews.slice(-limit).reverse() };
    },
    async decide(id: string, index: number, action: 'apply' | 'dismiss') {
      await ensureLoaded();
      const review = reviews.find(item => item.id === id);
      if (!review) throw new ReviewConflictError('review not found');
      const decide = async () => {
        const proposal = review.proposals[index];
        if (!proposal || proposal.status !== 'pending') throw new ReviewConflictError('proposal is not pending');
        if (action === 'apply') await applyLocked(review, [index], proposal.asset, proposal.changes, 'applied');
        else await recordDecision(review, [index], { status: 'dismissed', decidedAtMs: now() });
        return review;
      };
      return deps ? deps.withState(decide) : decide();
    },
    async setAutopilot(on: boolean) {
      await ensureLoaded();
      autopilot = { enabled: on, updatedAtMs: now() };
      await mkdir(dir, { recursive: true });
      const temporary = `${autopilotPath}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(autopilot), 'utf8');
      await rename(temporary, autopilotPath);
      return status();
    },
  };
}

export type Reviewer = ReturnType<typeof createReviewer>;
