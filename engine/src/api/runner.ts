import { AUTO_GAP_DEFAULTS } from '../autogap/config.ts';
import { ASSETS, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import type { MonitorRecord } from '../monitor.ts';
import { clipNotionalUsdt } from '../orders/amounts.ts';
import { createDcaPlan, createSmartOrder, createStopOrder, thresholdBps } from '../orders/decide.ts';
import type { ExecutionAmounts } from '../orders/report.ts';
import type { Order } from '../orders/types.ts';
import { assessRisk, setKillSwitch } from '../risk/index.ts';
import type { RiskLimits } from '../risk/index.ts';
import { buildScoreboard, SHADOW_EVIDENCE } from '../store/index.ts';
import type { EngineState, RecordedDecision, StateStore } from '../store/index.ts';
import { createDraft, HOUR_MS, numberInRange, parseAsset } from './drafts.ts';
import type { OrderDraft } from './drafts.ts';
import { readOrderReport, reliableReference } from './reports.ts';
import { RequestError } from './request.ts';

const RECENT_LIMIT = 100;

export interface RunnerApi {
  readonly mode: 'shadow';
  /** Evidence label of the runner's fills; live runners report e.g. 'mainnet live' or 'anvil fork'. */
  readonly evidence?: string;
  readonly store: StateStore;
  readonly riskLimits: RiskLimits;
  getMarket(): Partial<Record<Asset, MonitorRecord>>;
  withState<T>(callback: () => Promise<T>): Promise<T>;
  captureArrival(order: Order): Promise<{ arrivalReference: number | null; immediateQuote: ExecutionAmounts | null }>;
}

type JsonBody = Record<string, unknown>;
type Route = {
  method: 'GET' | 'POST';
  run: (runner: RunnerApi, body: JsonBody) => unknown;
};

function own<T>(dictionary: Readonly<Record<string, T>>, id: string): T | undefined {
  return Object.hasOwn(dictionary, id) ? dictionary[id] : undefined;
}

function lastDecision(record: RecordedDecision | undefined) {
  if (!record) return null;
  return { ...record.decision, timestampMs: record.timestampMs, reasonHash: record.reasonHash, execution: record.execution };
}

function publicOrder(order: Order, state: EngineState, nowMs: number) {
  return {
    ...order, progress: Number(order.filledInRaw) / Number(order.amountInRaw),
    thresholdBps: order.kind === 'smart' ? thresholdBps(order, nowMs) : -order.maxDiscountBps,
    lastDecision: lastDecision(own(state.lastDecisions, order.id)),
  };
}

function publicPlan(id: string, state: EngineState) {
  const plan = own(state.plans, id);
  if (!plan) return null;
  return { ...plan, id, side: 'buy', status: 'active', progress: null, thresholdBps: null, lastDecision: null };
}

function listOrders(state: EngineState, nowMs: number) {
  const orders = Object.values(state.orders).sort((a, b) => b.createdAtMs - a.createdAtMs);
  return [
    ...orders.filter(order => order.status === 'active').map(order => publicOrder(order, state, nowMs)),
    ...Object.keys(state.plans).map(id => publicPlan(id, state)),
    ...orders.filter(order => order.status !== 'active').slice(0, RECENT_LIMIT).map(order => publicOrder(order, state, nowMs)),
  ];
}

function recentReference(market: Partial<Record<Asset, MonitorRecord>>, asset: Asset, nowMs: number) {
  const record = market[asset];
  const age = record ? nowMs - Date.parse(record.timestamp) : Infinity;
  return age >= 0 && age <= 30_000 ? reliableReference(record) : null;
}

function autoGapOverview(runner: RunnerApi, nowMs: number) {
  const { autoGap, lastDecisions } = runner.store.state;
  const market = runner.getMarket();
  const fills = runner.store.fills.filter(fill => fill.strategy === 'autogap');
  return Object.fromEntries(ASSETS.map(asset => {
    const entry = autoGap[asset];
    const reference = recentReference(market, asset, nowMs);
    const inventoryUsdt = entry.state.inventoryRaw === 0n ? 0 : reference === null ? null
      : clipNotionalUsdt(asset, 'sell', entry.state.inventoryRaw, reference);
    const edgeCaptureUsdt = buildScoreboard(fills.filter(fill => fill.asset === asset)).totals.edgeUsdt;
    const totalUsdt = inventoryUsdt === null ? null
      : entry.state.realizedPnlUsdt + inventoryUsdt - Number(entry.state.costBasisUsdtRaw) / 10 ** USDT.decimals;
    return [asset, { ...entry, inventoryUsdt,
      pnl: { totalUsdt, edgeCaptureUsdt, inventoryDriftUsdt: totalUsdt === null ? null : totalUsdt - edgeCaptureUsdt },
      lastDecision: lastDecision(own(lastDecisions, `autogap:${asset}`)),
    }];
  }));
}

function orderForDraft(draft: OrderDraft, nowMs: number) {
  const { id, asset, kind, side, amountInRaw, deadlineHours, targetEdgeBps, worstEdgeBps, forceCompleteAtDeadline } = draft;
  const deadlineSpan = Math.round(deadlineHours * HOUR_MS);
  const childDefaults = { targetEdgeBps, worstEdgeBps, forceCompleteAtDeadline };
  if (kind === 'dca') {
    return createDcaPlan({ id, asset, usdtPerPeriodRaw: amountInRaw, nextRunMs: nowMs, windowMs: deadlineSpan, childDefaults });
  }
  const common = { id, asset, amountInRaw, createdAtMs: nowMs };
  if (kind === 'stop') {
    return createStopOrder({ ...common, triggerRefPrice: draft.triggerRefPrice!, maxDiscountBps: -worstEdgeBps });
  }
  return createSmartOrder({ ...common, ...childDefaults, side, deadlineMs: nowMs + deadlineSpan });
}

export function createRunnerRoutes(logDir: string, now: () => number) {
  const drafts = new Map<string, OrderDraft>();

  function confirm(runner: RunnerApi, id: string, body: JsonBody) {
    if (body.confirm !== true) throw new RequestError(400, 'confirm must be true');
    return runner.withState(async () => {
      const current = runner.store.state;
      const timestampMs = now();
      const draft = drafts.get(id);
      if (!draft) {
        const activatedOrder = own(current.orders, id);
        const activated = activatedOrder ? publicOrder(activatedOrder, current, timestampMs) : publicPlan(id, current);
        if (activated) return activated;
        throw new RequestError(404, 'draft not found');
      }
      if (timestampMs >= draft.expiresAtMs) {
        drafts.delete(id);
        throw new RequestError(410, 'draft expired');
      }
      const order = orderForDraft(draft, timestampMs);
      if (order.kind === 'dca') {
        await runner.store.commit({ ...current, plans: { ...current.plans, [id]: order } });
        drafts.delete(id);
        return publicPlan(id, runner.store.state);
      }
      const arrival = await runner.captureArrival(order);
      await runner.store.commit({ ...current, orders: { ...current.orders, [id]: order },
        reports: { ...current.reports, [id]: arrival } });
      drafts.delete(id);
      return publicOrder(order, runner.store.state, timestampMs);
    });
  }

  function cancel(runner: RunnerApi, id: string) {
    return runner.withState(async () => {
      if (drafts.delete(id)) return { id, status: 'cancelled' };
      const current = runner.store.state;
      const order = own(current.orders, id);
      const plan = own(current.plans, id);
      if (!order && !plan) throw new RequestError(404, 'order not found');
      if (order?.status === 'cancelled') return { id, status: 'cancelled' };
      if (order && order.status !== 'active') throw new RequestError(409, 'order is no longer active');
      const affected = order ? [order] : Object.values(current.orders).filter(child =>
        child.status === 'active' && child.id.startsWith(`${id}:`));
      const orders = { ...current.orders };
      const reports = { ...current.reports };
      const plans = { ...current.plans };
      if (plan) delete plans[id];
      const endedAtMs = now();
      for (const affectedOrder of affected) {
        orders[affectedOrder.id] = { ...affectedOrder, status: 'cancelled' };
        reports[affectedOrder.id] = { arrivalReference: null, immediateQuote: null,
          ...own(reports, affectedOrder.id), endedAtMs };
      }
      await runner.store.commit({ ...current, orders, plans, reports });
      return { id, status: 'cancelled' };
    });
  }

  function updateAutoGap(runner: RunnerApi, asset: Asset, body: JsonBody) {
    if (typeof body.enabled !== 'boolean') throw new RequestError(400, 'enabled must be a boolean');
    const enabled = body.enabled;
    return runner.withState(async () => {
      const current = runner.store.state;
      const entry = current.autoGap[asset];
      const cap = AUTO_GAP_DEFAULTS.budgetUsdt;
      const minClip = entry.config.minClipUsdt;
      const setting = (key: 'entryEdgeBps' | 'takeProfitEdgeBps' | 'clipUsdt' | 'maxInventoryUsdt', min: number, max: number) =>
        body[key] === undefined ? entry.config[key] : numberInRange(body[key], key, min, max);
      const config = { ...entry.config, enabled, entryEdgeBps: setting('entryEdgeBps', 0, 1000),
        takeProfitEdgeBps: setting('takeProfitEdgeBps', 0, 1000), clipUsdt: setting('clipUsdt', minClip, cap),
        maxInventoryUsdt: setting('maxInventoryUsdt', minClip, cap) };
      if (!Number.isInteger(config.entryEdgeBps) || !Number.isInteger(config.takeProfitEdgeBps)) {
        throw new RequestError(400, 'edges must be whole basis points');
      }
      if (config.clipUsdt > config.maxInventoryUsdt) throw new RequestError(400, 'clipUsdt cannot exceed maxInventoryUsdt');
      await runner.store.commit({ ...current, autoGap: { ...current.autoGap, [asset]: { ...entry, config } } });
      return autoGapOverview(runner, now())[asset];
    });
  }

  function risk(runner: RunnerApi) {
    const state = runner.store.state.risk;
    const verdict = assessRisk(state, runner.riskLimits);
    return { mode: runner.mode, evidence: runner.evidence ?? SHADOW_EVIDENCE, state, limits: runner.riskLimits,
      verdict, paused: state.killSwitch };
  }

  function setPaused(runner: RunnerApi, enabled: boolean) {
    return runner.withState(async () => {
      const current = runner.store.state;
      await runner.store.commit({ ...current, risk: setKillSwitch(current.risk, enabled) });
      return risk(runner);
    });
  }

  const routes = new Map<string, Route>([
    ['/api/orders', { method: 'GET', run: runner => listOrders(runner.store.state, now()) }],
    ['/api/orders/draft', { method: 'POST', run: async (runner, body) => {
      const draft = await createDraft(body, logDir, now, asset => recentReference(runner.getMarket(), asset, now()));
      for (const [id, previous] of drafts) if (previous.expiresAtMs <= draft.createdAtMs) drafts.delete(id);
      drafts.set(draft.id, draft);
      return draft;
    } }],
    ['/api/fills', { method: 'GET', run: runner => runner.store.fills.slice(-RECENT_LIMIT).reverse() }],
    ['/api/scoreboard', { method: 'GET', run: runner => buildScoreboard(runner.store.fills) }],
    ['/api/autogap', { method: 'GET', run: runner => autoGapOverview(runner, now()) }],
    ['/api/risk', { method: 'GET', run: risk }],
    ['/api/engine/pause', { method: 'POST', run: runner => setPaused(runner, true) }],
    ['/api/engine/resume', { method: 'POST', run: runner => setPaused(runner, false) }],
  ]);

  return function findRunnerRoute(path: string): Route | undefined {
    const exact = routes.get(path);
    if (exact) return exact;
    const orderAction = /^\/api\/orders\/([^/]+)\/(confirm|cancel)$/.exec(path);
    if (orderAction) {
      const [, id, action] = orderAction;
      return { method: 'POST', run: (runner, body) => action === 'confirm' ? confirm(runner, id, body) : cancel(runner, id) };
    }
    const orderId = /^\/api\/orders\/([^/]+)$/.exec(path)?.[1];
    if (orderId) return { method: 'GET', run: runner => {
      const state = runner.store.state;
      const order = own(state.orders, orderId);
      const result = order ? publicOrder(order, state, now()) : publicPlan(orderId, state);
      if (!result) throw new RequestError(404, 'order not found');
      return result;
    } };
    const reportId = /^\/api\/reports\/([^/]+)$/.exec(path)?.[1];
    if (reportId) return { method: 'GET', run: runner => {
      const state = runner.store.state;
      const order = own(state.orders, reportId);
      if (!order) throw new RequestError(404, 'order not found');
      return readOrderReport(order, logDir, now(), own(state.reports, reportId));
    } };
    const autoGapAsset = /^\/api\/autogap\/([^/]+)$/.exec(path)?.[1];
    if (autoGapAsset) return { method: 'POST', run: (runner, body) => updateAutoGap(runner, parseAsset(autoGapAsset), body) };
    return undefined;
  };
}
