import { compareAutoGap } from '../autogap/backtest.ts';
import { AUTO_GAP_LIMITS, AUTO_GAP_SETTING_KEYS, URGENT_EXIT_EDGE_BPS } from '../autogap/config.ts';
import { ASSETS, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import type { MonitorRecord } from '../monitor.ts';
import { clipNotionalUsdt, positivePrice } from '../orders/amounts.ts';
import { createDcaPlan, createSmartOrder, createStopOrder, thresholdBps } from '../orders/decide.ts';
import type { ExecutionAmounts } from '../orders/report.ts';
import type { Order } from '../orders/types.ts';
import { assessRisk, setKillSwitch } from '../risk/index.ts';
import type { RiskLimits } from '../risk/index.ts';
import { buildScoreboard, SHADOW_EVIDENCE } from '../store/index.ts';
import type { EngineState, RecordedDecision, StateStore } from '../store/index.ts';
import { createDraft, HOUR_MS, numberInRange, parseAsset } from './drafts.ts';
import type { OrderDraft } from './drafts.ts';
import { holdingsFromBalances, LIVE_HOLDINGS_ERROR, parseHoldings, parseTargets, planRebalance, REBALANCE_DEFAULTS } from './rebalance.ts';
import { readOrderReport, reliableReference } from './reports.ts';
import { RequestError } from './request.ts';

const RECENT_LIMIT = 100;

export interface RunnerApi {
  readonly mode: 'shadow' | 'live';
  /** Evidence label of the runner's fills; live runners report e.g. 'mainnet live' or 'anvil fork'. */
  readonly evidence?: string;
  readonly store: StateStore;
  readonly riskLimits: RiskLimits;
  getMarket(): Partial<Record<Asset, MonitorRecord>>;
  /** Live mode: the executor contract's token balances from the latest chain read. */
  balances?(): Readonly<Record<string, bigint | null>> | null;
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

/** The order type as the user chose it; conditional and trailing orders are stored as smart and stop orders. */
function orderType(order: Order) {
  if (order.kind === 'smart' && order.trigger) return order.trigger.kind;
  if (order.kind === 'stop' && order.trailingBps !== undefined) return 'trailing_stop';
  return order.kind;
}

function publicOrder(order: Order, state: EngineState, nowMs: number) {
  return {
    ...order, type: orderType(order), progress: Number(order.filledInRaw) / Number(order.amountInRaw),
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

export function recentReference(market: Partial<Record<Asset, MonitorRecord>>, asset: Asset, nowMs: number) {
  const record = market[asset];
  const age = record ? nowMs - Date.parse(record.timestamp) : Infinity;
  return age >= 0 && age <= 30_000 ? reliableReference(record) : null;
}

type AutoGapEntry = EngineState['autoGap'][Asset];
type EntryBlock = 'disabled' | 'paused' | 'user_order' | 'inventory_cap' | 'cooldown' | 'no_quote' | 'edge' | null;

/** Why auto-gap is or is not trading right now, in the same terms as the decision rules, so the chat and the AI
 * review can explain a wait ("needs the pool 0.8% above the exchange, it is 3.1% below"). Quotes are the
 * monitor's quote nearest the clip size, so the edges are close to, not identical with, the decision's. */
function autoGapStatus(runner: RunnerApi, asset: Asset, entry: AutoGapEntry, inventoryUsdt: number | null, nowMs: number) {
  const { config, state } = entry;
  const record = runner.getMarket()[asset];
  const quote = [...(record?.quotes ?? [])].filter(item => item && (item.buyEdgeBps !== null || item.sellEdgeBps !== null))
    .sort((a, b) => Math.abs(a.sizeUsdt - config.clipUsdt) - Math.abs(b.sizeUsdt - config.clipUsdt))[0];
  const buyEdgeBps = quote?.buyEdgeBps ?? null;
  const sellEdgeBps = quote?.sellEdgeBps ?? null;
  const costBasisUsdt = Number(state.costBasisUsdtRaw) / 10 ** USDT.decimals;
  let exit = null;
  if (state.inventoryRaw > 0n) {
    const heldMs = state.openedAtMs === null ? 0 : Math.max(0, nowMs - state.openedAtMs);
    const rule = heldMs > config.hardUnwindMs ? 'hard_unwind' : heldMs > config.maxHoldMs ? 'soft_unwind' : 'take_profit';
    const requiredSellEdgeBps = rule === 'take_profit' ? config.takeProfitEdgeBps
      : rule === 'soft_unwind' ? config.unwindEdgeBps : URGENT_EXIT_EDGE_BPS;
    const quantity = Number(state.inventoryRaw);
    const reference = recentReference(runner.getMarket(), asset, nowMs);
    exit = {
      rule, requiredSellEdgeBps, currentSellEdgeBps: sellEdgeBps,
      met: sellEdgeBps !== null && sellEdgeBps >= requiredSellEdgeBps,
      heldHours: heldMs / HOUR_MS,
      hoursUntilSoftUnwind: rule === 'take_profit' ? (config.maxHoldMs - heldMs) / HOUR_MS : null,
      hoursUntilHardUnwind: rule === 'hard_unwind' ? null : (config.hardUnwindMs - heldMs) / HOUR_MS,
      // The exchange price at which the inventory is worth the cost basis less the stop-loss.
      stopLossReferencePrice: reference !== null && inventoryUsdt !== null && inventoryUsdt > 0 && quantity > 0
        ? reference * costBasisUsdt * (1 - config.stopLossBps / 10_000) / inventoryUsdt : null,
      ifSoldNowUsdt: inventoryUsdt !== null && sellEdgeBps !== null
        ? state.realizedPnlUsdt + inventoryUsdt * (1 + sellEdgeBps / 10_000) - costBasisUsdt : null,
    };
  }
  const roomUsdt = inventoryUsdt === null ? null : Math.max(0, config.maxInventoryUsdt - inventoryUsdt);
  const current = runner.store.state;
  const userOrder = Object.values(current.orders).some(order => order.status === 'active' && order.asset === asset);
  const coolingDown = state.lastFillMs !== null && nowMs - state.lastFillMs < config.cooldownMs;
  const blockedBy: EntryBlock = !config.enabled ? 'disabled' : current.risk.killSwitch ? 'paused'
    : userOrder ? 'user_order' : roomUsdt !== null && roomUsdt < config.minClipUsdt ? 'inventory_cap'
    : coolingDown ? 'cooldown' : buyEdgeBps === null ? 'no_quote' : buyEdgeBps < config.entryEdgeBps ? 'edge' : null;
  return {
    quoteSizeUsdt: quote?.sizeUsdt ?? null,
    entry: { requiredBuyEdgeBps: config.entryEdgeBps, currentBuyEdgeBps: buyEdgeBps, roomUsdt, blockedBy },
    exit,
  };
}

export function autoGapOverview(runner: RunnerApi, nowMs: number) {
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
      status: autoGapStatus(runner, asset, entry, inventoryUsdt, nowMs),
      lastDecision: lastDecision(own(lastDecisions, `autogap:${asset}`)),
    }];
  }));
}

/** Merges a settings change onto a config after the same range checks the dashboard form uses. */
function mergeAutoGapSettings(base: AutoGapEntry['config'], body: JsonBody) {
  type Key = 'entryEdgeBps' | 'takeProfitEdgeBps' | 'clipUsdt' | 'maxInventoryUsdt' | 'cooldownMs' | 'stopLossBps';
  const setting = (key: Key, min: number, max: number) =>
    body[key] === undefined ? base[key] : numberInRange(body[key], key, min, max);
  const [cooldownMin, cooldownMax] = AUTO_GAP_LIMITS.cooldownMinutes;
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new RequestError(400, 'enabled must be a boolean');
  const config = { ...base, enabled: typeof body.enabled === 'boolean' ? body.enabled : base.enabled,
    entryEdgeBps: setting('entryEdgeBps', ...AUTO_GAP_LIMITS.entryEdgeBps),
    takeProfitEdgeBps: setting('takeProfitEdgeBps', ...AUTO_GAP_LIMITS.takeProfitEdgeBps),
    clipUsdt: setting('clipUsdt', base.minClipUsdt, AUTO_GAP_LIMITS.clipUsdt[1]),
    maxInventoryUsdt: setting('maxInventoryUsdt', base.minClipUsdt, AUTO_GAP_LIMITS.maxInventoryUsdt[1]),
    cooldownMs: setting('cooldownMs', cooldownMin * 60_000, cooldownMax * 60_000),
    stopLossBps: setting('stopLossBps', ...AUTO_GAP_LIMITS.stopLossBps) };
  if (![config.entryEdgeBps, config.takeProfitEdgeBps, config.stopLossBps, config.cooldownMs].every(Number.isInteger)) {
    throw new RequestError(400, 'edges, stop-loss and cooldown must be whole numbers');
  }
  if (config.clipUsdt > config.maxInventoryUsdt) throw new RequestError(400, 'clipUsdt cannot exceed maxInventoryUsdt');
  return config;
}

/** Validates and saves a settings change; the dashboard form, chat proposals and the AI review all go through here. */
export function applyAutoGapSettings(runner: RunnerApi, asset: Asset, body: JsonBody, now: () => number) {
  if (!AUTO_GAP_SETTING_KEYS.some(key => Object.hasOwn(body, key))) throw new RequestError(400, 'provide an auto-gap setting');
  return runner.withState(async () => {
    await commitAutoGapSettings(runner, asset, body);
    return autoGapOverview(runner, now())[asset];
  });
}

/** The caller holds the runner lock from reading the current config through this partial update. */
export function commitAutoGapSettings(runner: RunnerApi, asset: Asset, body: JsonBody) {
  const current = runner.store.state;
  const entry = current.autoGap[asset];
  const config = mergeAutoGapSettings(entry.config, body);
  return runner.store.commit({ ...current, autoGap: { ...current.autoGap, [asset]: { ...entry, config } } });
}

/**
 * Replays the current and the changed settings over the research samples. Saves nothing. A disabled config opens no
 * positions, so a settings question about an asset that is off (no explicit `enabled`) replays both sides as if on.
 */
export async function backtestAutoGapSettings(runner: RunnerApi, asset: Asset, body: JsonBody) {
  const current = runner.store.state.autoGap[asset].config;
  const proposed = mergeAutoGapSettings(current, body);
  if (current.enabled || body.enabled !== undefined) return compareAutoGap(asset, current, proposed);
  const result = await compareAutoGap(asset, { ...current, enabled: true }, { ...proposed, enabled: true });
  return { ...result, assumedEnabled: true as const };
}

export function riskOverview(runner: RunnerApi) {
  const state = runner.store.state.risk;
  const verdict = assessRisk(state, runner.riskLimits);
  return { mode: runner.mode, evidence: runner.evidence ?? SHADOW_EVIDENCE, state, limits: runner.riskLimits,
    verdict, paused: state.killSwitch };
}

function orderForDraft(draft: OrderDraft, nowMs: number, market: Partial<Record<Asset, MonitorRecord>>) {
  const { id, asset, kind, side, amountInRaw, deadlineHours, targetEdgeBps, worstEdgeBps, forceCompleteAtDeadline } = draft;
  const deadlineSpan = Math.round(deadlineHours * HOUR_MS);
  const childDefaults = { targetEdgeBps, worstEdgeBps, forceCompleteAtDeadline,
    ...(side === 'buy' && draft.maxPremiumPct !== undefined ? { maxPremiumPct: draft.maxPremiumPct } : {}) };
  if (kind === 'dca') {
    return createDcaPlan({ id, asset, usdtPerPeriodRaw: amountInRaw, nextRunMs: nowMs, windowMs: deadlineSpan, childDefaults });
  }
  const common = { id, asset, amountInRaw, createdAtMs: nowMs };
  if (kind === 'stop') {
    return createStopOrder({ ...common, triggerRefPrice: draft.triggerRefPrice!, maxDiscountBps: -worstEdgeBps });
  }
  if (kind === 'trailing_stop') {
    // Start at confirmation. Keep the draft fallback unless its stop would already hit a newer known price.
    const record = market[asset];
    const sampledAt = record ? Date.parse(record.timestamp) : NaN;
    const reference = recentReference(market, asset, nowMs);
    let peak = reference ?? draft.referenceAtDraft;
    if (!positivePrice(peak)) throw new RequestError(409, 'a recent reliable exchange reference is required for a trailing stop');
    if (reference === null && record && sampledAt <= nowMs && positivePrice(record.refMid) &&
      peak * (1 - draft.trailingBps! / 10_000) >= record.refMid) peak = record.refMid;
    return createStopOrder({ ...common, triggerRefPrice: peak, peakRefPrice: peak, trailingBps: draft.trailingBps!,
      maxDiscountBps: -worstEdgeBps });
  }
  if (kind === 'take_profit' || kind === 'buy_dip') {
    return createSmartOrder({ ...common, ...childDefaults, side, trigger: {
      kind, direction: kind === 'take_profit' ? 'above' : 'below', refPrice: draft.triggerRefPrice!,
      windowMs: deadlineSpan, expiresAtMs: nowMs + Math.round(draft.validHours! * HOUR_MS),
    } });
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
      const order = orderForDraft(draft, timestampMs, runner.getMarket());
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

  function cancel(runner: RunnerApi, id: string, draftOnly: boolean) {
    return runner.withState(async () => {
      if (drafts.delete(id)) return { id, status: 'cancelled' };
      if (draftOnly) throw new RequestError(409, 'draft is no longer pending');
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

  function setPaused(runner: RunnerApi, enabled: boolean) {
    return runner.withState(async () => {
      const current = runner.store.state;
      await runner.store.commit({ ...current, risk: setKillSwitch(current.risk, enabled) });
      return riskOverview(runner);
    });
  }

  const routes = new Map<string, Route>([
    ['/api/orders', { method: 'GET', run: runner => listOrders(runner.store.state, now()) }],
    ['/api/orders/drafts', { method: 'GET', run: () => {
      const timestampMs = now();
      return [...drafts.values()].filter(draft => draft.expiresAtMs > timestampMs)
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .map(draft => ({ ...draft, type: draft.kind }));
    } }],
    ['/api/orders/draft', { method: 'POST', run: async (runner, body) => {
      const draft = await createDraft(body, logDir, now, asset => recentReference(runner.getMarket(), asset, now()));
      for (const [id, previous] of drafts) if (previous.expiresAtMs <= draft.createdAtMs) drafts.delete(id);
      drafts.set(draft.id, draft);
      return draft;
    } }],
    ['/api/orders/rebalance/draft', { method: 'POST', run: async (runner, body) => {
      const nowMs = now();
      const targets = parseTargets(body.targets);
      const contractBalances = runner.balances?.() ?? null;
      let holdings;
      if (runner.mode === 'live' || contractBalances !== null) {
        if (body.holdings !== undefined) throw new RequestError(400, LIVE_HOLDINGS_ERROR);
        if (!contractBalances) throw new RequestError(409, 'executor contract balances are unavailable');
        holdings = holdingsFromBalances(contractBalances);
      } else {
        if (body.holdings === undefined) throw new RequestError(400, 'holdings are required in shadow mode; live mode reads the contract balances');
        holdings = parseHoldings(body.holdings);
      }
      const reference = (asset: Asset) => recentReference(runner.getMarket(), asset, now());
      const prices = Object.fromEntries(ASSETS.map(asset => [asset, recentReference(runner.getMarket(), asset, nowMs)]));
      const bandPct = body.bandPct === undefined ? REBALANCE_DEFAULTS.bandPct : numberInRange(body.bandPct, 'bandPct', 0.5, 20);
      const maxPremiumPct = body.maxPremiumPct === undefined ? undefined : numberInRange(body.maxPremiumPct, 'maxPremiumPct', 0, 10);
      const plan = planRebalance({ holdings, targets, prices, bandPct });
      const legDrafts: OrderDraft[] = [];
      for (const leg of plan.legs) {
        const draft = await createDraft({ kind: 'smart', asset: leg.asset, side: leg.side, amountUsdt: leg.amountUsdt,
          deadlineHours: body.deadlineHours ?? REBALANCE_DEFAULTS.deadlineHours, maxPremiumPct,
          worstEdgeBps: body.worstEdgeBps, source: body.source },
        logDir, now, reference);
        legDrafts.push(draft);
      }
      for (const [id, previous] of drafts) if (previous.expiresAtMs <= nowMs) drafts.delete(id);
      for (const draft of legDrafts) drafts.set(draft.id, draft);
      return { holdingsSource: body.holdings === undefined ? 'contract' : 'provided', plan, drafts: legDrafts };
    } }],
    ['/api/fills', { method: 'GET', run: runner => runner.store.fills.slice(-RECENT_LIMIT).reverse() }],
    ['/api/scoreboard', { method: 'GET', run: runner => buildScoreboard(runner.store.fills) }],
    ['/api/autogap', { method: 'GET', run: runner => autoGapOverview(runner, now()) }],
    ['/api/risk', { method: 'GET', run: riskOverview }],
    ['/api/engine/pause', { method: 'POST', run: runner => setPaused(runner, true) }],
    ['/api/engine/resume', { method: 'POST', run: runner => setPaused(runner, false) }],
  ]);

  return function findRunnerRoute(path: string): Route | undefined {
    const exact = routes.get(path);
    if (exact) return exact;
    const orderAction = /^\/api\/orders\/([^/]+)\/(confirm|cancel)$/.exec(path);
    if (orderAction) {
      const [, id, action] = orderAction;
      return { method: 'POST', run: (runner, body) => action === 'confirm' ? confirm(runner, id, body) : cancel(runner, id, body.draftOnly === true) };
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
    const backtestAsset = /^\/api\/autogap\/([^/]+)\/backtest$/.exec(path)?.[1];
    if (backtestAsset) return { method: 'POST', run: (runner, body) => backtestAutoGapSettings(runner, parseAsset(backtestAsset), body) };
    const autoGapAsset = /^\/api\/autogap\/([^/]+)$/.exec(path)?.[1];
    if (autoGapAsset) return { method: 'POST', run: (runner, body) => applyAutoGapSettings(runner, parseAsset(autoGapAsset), body, now) };
    return undefined;
  };
}
