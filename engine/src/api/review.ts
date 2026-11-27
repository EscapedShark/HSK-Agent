import { AUTO_GAP_SETTING_KEYS } from '../agent/backend.ts';
import type { AutoGapSettingKey } from '../agent/backend.ts';
import { roundForModel, tidyNumbers } from '../agent/index.ts';
import { createOpenAIClient } from '../agent/openai.ts';
import { ReviewConflictError } from '../agent/review.ts';
import type { Completer, Reviewer, ReviewDeps, Snapshot } from '../agent/review.ts';
import { URGENT_EXIT_EDGE_BPS } from '../autogap/config.ts';
import { ASSETS, SUMMARY_CONFIG, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import { SHADOW_EVIDENCE } from '../store/index.ts';
import { radarOverview, radarReviewSummary } from './radar.ts';
import type { RadarController } from './radar.ts';
import { RequestError } from './request.ts';
import { applyAutoGapSettings, autoGapOverview, backtestAutoGapSettings, riskOverview } from './runner.ts';
import type { RunnerApi } from './runner.ts';

type JsonValue = Parameters<typeof roundForModel>[0];
type MarketReader = () => unknown;
type HistoryPoint = { t: string; refMid: number | null; gapBps: number | null; buyEdgeBps: number | null; sellEdgeBps: number | null };
type HistoryReader = (asset: Asset, hours: number, maxPoints: number, nowMs: number) => unknown;

const HOUR_MS = 3_600_000;

/** A completer for one review, or null when no API key is configured. Read per review, like the chat route. */
export function createReviewCompleter(): Completer | null {
  try {
    const client = createOpenAIClient({ timeoutMs: 120_000 });
    return { model: client.model, completeJson: client.completeJson };
  } catch {
    return null;
  }
}

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function finite(values: (number | null | undefined)[]) {
  return values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
}

type Status = ReturnType<typeof autoGapOverview>[Asset]['status'];

/** One plain sentence of what the rules are doing for an asset, so the model cannot mistake holding for buying. */
function engineState(enabled: boolean, inventoryUsdt: number | null, status: Status) {
  const round = (value: number | null) => value === null ? 'unknown' : String(Math.round(value));
  const parts = [inventoryUsdt ? `holding about ${inventoryUsdt.toFixed(2)} USDT (exchange price)` : 'no position'];
  const block = status.entry.blockedBy;
  parts.push(block === null ? 'buying now: the buy edge meets the entry threshold'
    : block === 'edge' ? `not buying: needs a ${status.entry.requiredBuyEdgeBps} bps buy edge, now ${round(status.entry.currentBuyEdgeBps)} bps`
    : `not buying: ${block === 'disabled' && !enabled ? 'auto-gap is off for this asset' : block.replace('_', ' ')}`);
  if (status.exit) {
    parts.push(status.exit.met ? `selling now under the ${status.exit.rule.replace('_', ' ')} rule`
      : `not selling: the ${status.exit.rule.replace('_', ' ')} rule needs ${status.exit.requiredSellEdgeBps} bps, now ${round(status.exit.currentSellEdgeBps)} bps`);
  }
  return parts.join('; ');
}

function historyStats(points: HistoryPoint[], nowMs: number) {
  const gaps = finite(points.map(point => point.gapBps));
  const sells = finite(points.map(point => point.sellEdgeBps));
  const buys = finite(points.map(point => point.buyEdgeBps));
  const refs = points.filter(point => typeof point.refMid === 'number' && Number.isFinite(point.refMid) && point.refMid > 0);
  const last = refs.at(-1)?.refMid ?? null;
  const hourAgo = refs.find(point => Date.parse(point.t) >= nowMs - HOUR_MS)?.refMid ?? null;
  const first = refs[0]?.refMid ?? null;
  const change = (from: number | null) => from && last ? (last / from - 1) * 100 : null;
  return {
    samples: points.length,
    gapBps: { min: gaps.length ? Math.min(...gaps) : null, median: median(gaps), max: gaps.length ? Math.max(...gaps) : null },
    buyEdgeMaxBps: buys.length ? Math.max(...buys) : null,
    sellEdgeMaxBps: sells.length ? Math.max(...sells) : null,
    shareOfTimeSellEdgeAbove0: sells.length ? sells.filter(value => value > 0).length / sells.length : null,
    exchangeChange1hPct: change(hourAgo),
    exchangeChange24hPct: change(first),
  };
}

export function createReviewDeps({ runner, now, readMarket, readHistory, radar }: {
  runner: RunnerApi;
  now: () => number;
  readMarket: MarketReader;
  readHistory: HistoryReader;
  radar?: RadarController;
}): ReviewDeps {
  function settings(asset: Asset) {
    const config = runner.store.state.autoGap[asset]?.config;
    if (!config) return null;
    return Object.fromEntries(AUTO_GAP_SETTING_KEYS.map(key => [key, config[key]])) as Record<AutoGapSettingKey, number | boolean>;
  }

  return {
    probe() {
      const market = runner.getMarket();
      const state = runner.store.state;
      return {
        nowMs: now(), fillCount: runner.store.fills.length,
        assets: Object.fromEntries(ASSETS.map(asset => {
          const entry = state.autoGap[asset];
          return [asset, {
            refMid: market[asset]?.refMid ?? null, gapBps: market[asset]?.gapBps ?? null,
            openedAtMs: entry && entry.state.inventoryRaw > 0n ? entry.state.openedAtMs : null,
          }];
        })),
      };
    },

    async snapshot(): Promise<Snapshot> {
      const nowMs = now();
      const market = (await readMarket() ?? {}) as Partial<Record<Asset, Record<string, unknown> & {
        quotes?: { sizeUsdt: number; buyEdgeBps: number | null; sellEdgeBps: number | null }[];
        flags?: { noReference?: boolean; unreliableReference?: boolean };
      }>>;
      const overview = autoGapOverview(runner, nowMs);
      const risk = riskOverview(runner);
      const state = runner.store.state;
      const assets: Record<string, unknown> = {};
      for (const asset of ASSETS) {
        const record = market[asset];
        const quote = record?.quotes?.find(item => item?.sizeUsdt === SUMMARY_CONFIG.edgeSizeUsdt);
        const entry = overview[asset];
        const { config } = entry;
        const points = (await readHistory(asset, 24, 288, nowMs) ?? []) as HistoryPoint[];
        assets[asset] = {
          market: record ? {
            poolMid: record.poolMid ?? null, exchangeReference: record.refMid ?? null, gapBps: record.gapBps ?? null,
            ageSeconds: record.ageSeconds ?? null, stale: record.stale ?? null,
            referenceReliable: record.flags?.noReference === false && record.flags?.unreliableReference === false,
            quoteSizeUsdt: SUMMARY_CONFIG.edgeSizeUsdt, buyEdgeBps: quote?.buyEdgeBps ?? null, sellEdgeBps: quote?.sellEdgeBps ?? null,
          } : null,
          last24h: historyStats(points, nowMs),
          engineState: engineState(config.enabled, entry.inventoryUsdt, entry.status),
          autoGap: {
            enabled: config.enabled,
            settings: {
              entryEdgeBps: config.entryEdgeBps, takeProfitEdgeBps: config.takeProfitEdgeBps, clipUsdt: config.clipUsdt,
              maxInventoryUsdt: config.maxInventoryUsdt, cooldownMinutes: config.cooldownMs / 60_000, stopLossBps: config.stopLossBps,
            },
            exitRules: {
              maxHoldHours: config.maxHoldMs / HOUR_MS, unwindEdgeBps: config.unwindEdgeBps,
              hardUnwindHours: config.hardUnwindMs / HOUR_MS, urgentExitEdgeBps: URGENT_EXIT_EDGE_BPS,
            },
            inventoryUsdtAtExchange: entry.inventoryUsdt,
            costBasisUsdt: Number(entry.state.costBasisUsdtRaw) / 10 ** USDT.decimals,
            realizedPnlUsdt: entry.state.realizedPnlUsdt,
            paperPnlUsdt: entry.pnl.totalUsdt, edgeCaptureUsdt: entry.pnl.edgeCaptureUsdt,
            inventoryDriftUsdt: entry.pnl.inventoryDriftUsdt,
            fills: entry.state.fills.length,
            status: entry.status,
          },
          activeUserOrders: Object.values(state.orders).filter(order => order.status === 'active' && order.asset === asset)
            .map(order => ({ kind: order.kind, side: order.side, progress: Number(order.filledInRaw) / Number(order.amountInRaw) })),
        };
      }
      const fills = runner.store.fills.slice(-8).map(fill => ({
        asset: fill.asset, side: fill.side, strategy: fill.strategy, edgeBps: fill.edgeBps, simulated: fill.simulated,
        atUtc: new Date(fill.timestampMs).toISOString(),
        usdt: Number(fill.side === 'buy' ? fill.amountInRaw : fill.amountOutRaw) / 10 ** USDT.decimals,
      }));
      const snapshot = {
        generatedAtUtc: new Date(nowMs).toISOString(), mode: runner.mode, evidence: runner.evidence ?? SHADOW_EVIDENCE,
        assets,
        radar: radar ? radarReviewSummary(radarOverview(runner, radar, nowMs), nowMs) : null,
        risk: {
          paused: risk.paused, tradingAllowed: risk.verdict.allowed, reasons: risk.verdict.reasons,
          dailyLossLimitUsdt: risk.limits.dailyLossLimitUsdt,
          dayStartValueUsdt: risk.state.startValueUsdt, currentValueUsdt: risk.state.currentValueUsdt,
        },
        recentFills: fills,
      };
      return tidyNumbers(roundForModel(JSON.parse(JSON.stringify(snapshot)) as JsonValue)) as Snapshot;
    },

    settings,
    backtest: (asset, changes) => backtestAutoGapSettings(runner, asset, changes),

    apply(asset, changes) {
      const current = settings(asset);
      if (!current) throw new RequestError(404, 'unknown asset');
      return applyAutoGapSettings(runner, asset, { ...changes, enabled: changes.enabled ?? current.enabled }, now);
    },
  };
}

type ReviewRoute = { method: 'GET' | 'POST'; run: (body: Record<string, unknown>) => Promise<unknown> };

export function createReviewRoutes(reviewer: Reviewer | undefined) {
  const guard = <T>(work: (active: Reviewer) => Promise<T>) => async () => {
    if (!reviewer) throw new RequestError(503, 'AI review is not running');
    try {
      return await work(reviewer);
    } catch (error) {
      if (error instanceof ReviewConflictError) throw new RequestError(409, error.message);
      throw error;
    }
  };
  const routes = new Map<string, ReviewRoute>([
    ['/api/agent/reviews', { method: 'GET', run: guard(active => active.list(20)) }],
    ['/api/agent/reviews/latest', { method: 'GET', run: guard(active => active.latest()) }],
    ['/api/agent/reviews/run', { method: 'POST', run: guard(async active => {
      await active.run('manual');
      return active.latest();
    }) }],
    ['/api/agent/autopilot', { method: 'POST', run: async body => {
      if (typeof body.enabled !== 'boolean') throw new RequestError(400, 'enabled must be a boolean');
      return guard(active => active.setAutopilot(body.enabled as boolean))();
    } }],
  ]);

  return function findReviewRoute(path: string): ReviewRoute | undefined {
    const exact = routes.get(path);
    if (exact) return exact;
    const decision = /^\/api\/agent\/reviews\/([0-9a-f-]{36})\/proposals\/(\d)\/(apply|dismiss)$/.exec(path);
    if (decision) {
      const [, id, index, action] = decision;
      return { method: 'POST', run: guard(async active => {
        await active.decide(id, Number(index), action as 'apply' | 'dismiss');
        return active.latest();
      }) };
    }
    return undefined;
  };
}
