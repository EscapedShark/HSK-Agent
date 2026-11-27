import { RpcClient } from '../chain/rpc.ts';
import type { BlockTag } from '../chain/rpc.ts';
import { ASSETS, REFERENCE_CONFIG } from '../config.ts';
import type { Asset } from '../config.ts';
import { decideAutoGap, applyAutoGapFill } from '../autogap/decide.ts';
import type { AutoGapContext, AutoGapDecision } from '../autogap/types.ts';
import { createMonitor } from '../monitor.ts';
import type { MonitorRecord } from '../monitor.ts';
import { createShadowExecutor, hashDecision } from '../exec/shadow.ts';
import type { ExecutionRequest, ExecutionResult, Executor, LiveEvidence } from '../exec/types.ts';
import type { readPreflight } from '../exec/preflight.ts';
import { redactError } from '../exec/security.ts';
import { edgeBps, effectivePrice, positivePrice, usdtToRaw } from '../orders/amounts.ts';
import { DECISION_DEFAULTS, RISK_DEFAULTS } from '../orders/config.ts';
import { advanceDcaPlan, applyDecision, applyFill, dcaDue, decide } from '../orders/decide.ts';
import { createLiveQuoteProvider } from '../orders/quotes.ts';
import type { QuoteProvider } from '../orders/quotes.ts';
import type { Decision, Order, OrderSide, Snapshot } from '../orders/types.ts';
import { assessRisk, markToReferenceUsdt, recordPortfolioMark, recordRpcResult, recordSendResult } from '../risk/index.ts';
import type { RiskLimits, RiskState } from '../risk/index.ts';
import { SHADOW_EVIDENCE } from '../store/index.ts';
import type { EngineState, RecordedDecision, RecordedFill, StateStore } from '../store/index.ts';
import { appendMonitorTick } from './monitor-log.ts';

const DAY_MS = 86_400_000;
const MAX_ARRIVAL_AGE_MS = 30_000;
// Model the initial limits from the mainnet deployment script in shadow mode.
const DAILY_SWAPS = 50;
const DAILY_USDT_RAW = 1_000_000_000n;
const CLIP_CAP_USDT = 100;
const SELL_CAP_RAW: Record<Asset, bigint> = {
  WHSK: 1_300n * 10n ** 18n,
  WETH: 6n * 10n ** 16n,
  WBTC: 170_000n,
};

type Market = Partial<Record<Asset, MonitorRecord>>;
type Strategy = RecordedDecision['strategy'];
type ChainState = Awaited<ReturnType<typeof readPreflight>>;
type RunnerFill = Omit<RecordedFill, 'evidence'> & {
  evidence: RecordedFill['evidence'] | LiveEvidence; gasUsed?: string; feeWei?: string;
};
type LiveRisk = RiskState & {
  pendingLiveExecution?: { orderId: string; reasonHash: string; txHash: string; nonce: number };
  liveBlockReason?: string;
};
export async function prepareLiveState(store: StateStore) {
  if ((store.state.risk as LiveRisk).pendingLiveExecution) {
    throw new Error('Unsettled live transaction: reconcile risk.pendingLiveExecution in orders.json before restarting');
  }
  if (store.state.risk.consecutiveFailedSends) {
    await store.commit({ ...store.state, risk: { ...store.state.risk, consecutiveFailedSends: 0 } });
  }
}
type RunnerOptions = {
  store: StateStore;
  intervalMs?: number;
  monitorLogDir?: string;
  monitor?: Pick<ReturnType<typeof createMonitor>, 'collect'>;
  quoteProviderForBlock?: (block: BlockTag, signal?: AbortSignal) => QuoteProvider;
  executor?: Executor;
  rpc?: RpcClient;
  live?: {
    evidence: LiveEvidence;
    maxNotionalUsdtRaw: bigint;
    readState(): Promise<ChainState>;
  };
  now?: () => number;
  riskLimits?: RiskLimits;
};

function reference(record: MonitorRecord | undefined): number | null {
  if (!record || record.flags.noReference || record.flags.unreliableReference) return null;
  return positivePrice(record.refMid) ? record.refMid : null;
}

function portfolioMark(state: EngineState, market: Market): number | null {
  const assetRaw: Partial<Record<Asset, bigint>> = {};
  const references: Partial<Record<Asset, number | null>> = {};
  let cashRaw = 0n;
  let realizedPnlUsdt = 0;
  for (const asset of ASSETS) {
    const { config, state: position } = state.autoGap[asset];
    assetRaw[asset] = position.inventoryRaw;
    references[asset] = reference(market[asset]);
    cashRaw += usdtToRaw(config.budgetUsdt) - position.costBasisUsdtRaw;
    realizedPnlUsdt += position.realizedPnlUsdt;
  }
  const marked = markToReferenceUsdt({ usdtRaw: cashRaw, assetRaw }, references);
  return marked === null ? null : Math.max(0, marked + realizedPnlUsdt);
}

function monitorQuote(record: MonitorRecord, side: OrderSide, amount: bigint) {
  return record.quotes.map(tier => tier[side]).find(quote => quote && BigInt(quote.amountInRaw) === amount);
}

function tallyFills(fills: readonly RunnerFill[], timestampMs: number) {
  const last: Partial<Record<Asset, RunnerFill>> = {};
  const dayStart = Math.floor(timestampMs / DAY_MS) * DAY_MS;
  let swaps = 0;
  let usdtRaw = 0n;
  for (const fill of fills) {
    if (fill.timestampMs >= (last[fill.asset]?.timestampMs ?? -Infinity)) last[fill.asset] = fill;
    if (fill.timestampMs >= dayStart && fill.timestampMs < dayStart + DAY_MS) {
      swaps++;
      usdtRaw += fill.side === 'buy' ? fill.amountInRaw : fill.amountOutRaw;
    }
  }
  return { last, swaps, usdtRaw };
}

export function createRunner({
  store, intervalMs = 10_000, monitorLogDir, now = Date.now, executor = createShadowExecutor(),
  riskLimits = { dailyLossLimitUsdt: 10 },
  monitor, quoteProviderForBlock, rpc = new RpcClient(), live,
}: RunnerOptions) {
  if ((executor.kind === 'contract') !== Boolean(live)) throw new Error('Live execution requires live chain state');
  const mode = live ? 'live' as const : 'shadow' as const;
  const evidenceLabel = live?.evidence ?? SHADOW_EVIDENCE;
  let processNotionalRaw = 0n;
  const collector = monitor ?? createMonitor({ rpc, intervalMs, now });
  const makeQuotes = quoteProviderForBlock ?? ((block, signal) => createLiveQuoteProvider(rpc, block, signal));
  let market: Market = {};
  // Live only: the executor contract's token balances from the latest chain read, for rebalancing plans.
  let lastBalances: Readonly<Record<Asset | 'USDT', bigint | null>> | null = null;
  const lastPoolMids: Partial<Record<Asset, number>> = {};
  let stateQueue = Promise.resolve();
  let pendingTick: ReturnType<typeof runTick> | undefined;

  function withState<T>(callback: () => Promise<T>): Promise<T> {
    const result = stateQueue.then(callback);
    stateQueue = result.then(() => {}, () => {});
    return result;
  }

  async function captureArrival(order: Order, record = market[order.asset], signal?: AbortSignal) {
    if (!record || order.createdAtMs - Date.parse(record.timestamp) > MAX_ARRIVAL_AGE_MS) {
      return { arrivalReference: null, immediateQuote: null };
    }
    const arrivalReference = reference(record);
    if (record.block === null) return { arrivalReference, immediateQuote: null };
    try {
      const sample = monitorQuote(record, order.side, order.amountInRaw);
      const quotes = makeQuotes(record.block as BlockTag, signal);
      const amountOutRaw = sample ? BigInt(sample.amountOutRaw) : await (order.side === 'buy'
        ? quotes.quoteBuy(order.asset, order.amountInRaw) : quotes.quoteSell(order.asset, order.amountInRaw));
      return { arrivalReference, immediateQuote: amountOutRaw > 0n ? { amountInRaw: order.amountInRaw, amountOutRaw } : null };
    } catch {
      return { arrivalReference, immediateQuote: null };
    }
  }

  async function runTick(signal?: AbortSignal) {
    // Chain-read failure must close every trade gate for this tick, including Mode B.
    let chainError: string | undefined;
    const [rawRecords, chain] = await Promise.all([collector.collect(signal), live?.readState().catch(error => {
      chainError = redactError(error);
      return undefined;
    })]);
    const records = rawRecords.map(record => ({
      ...record, pool: chain?.pools[record.asset].address ?? record.pool,
      rpcErrors: record.rpcErrors.map(redactError),
      sources: record.sources.map(item => item.error ? { ...item, error: redactError(item.error) } : item),
      flags: { ...record.flags, sourceErrors: record.flags.sourceErrors.map(item => ({ ...item, error: redactError(item.error) })) },
    }));
    if (chain) lastBalances = { ...chain.balances };
    signal?.throwIfAborted();
    if (monitorLogDir && records.length) await appendMonitorTick(monitorLogDir, records);
    const tickMarket: Market = {};
    for (const record of records) tickMarket[record.asset] = record;
    const timestampMs = records.length ? Math.max(...records.map(record => Date.parse(record.timestamp))) : now();

    return withState(async () => {
      signal?.throwIfAborted();
      market = tickMarket;
      let next = store.state;
      const pendingDecisions: RecordedDecision[] = [];
      const attemptedAssets = new Set<Asset>();
      const userOrderActive: Partial<Record<Asset, boolean>> = {};
      const usage = tallyFills(store.fills, timestampMs);
      let remainingSwaps = chain ? chain.daily.maxSwaps - chain.daily.swaps : BigInt(DAILY_SWAPS - usage.swaps);
      let dailyRemainingRaw = chain ? chain.daily.maxNotionalUsdt - chain.daily.notionalUsdt : DAILY_USDT_RAW - usage.usdtRaw;
      const balances = chain ? { ...chain.balances } : undefined;
      let rpcOk = !chainError && records.length > 0 && records.every(record => record.block !== null && !record.flags.rpcError);
      let decisionCount = 0;
      let fills = 0;

      function markRisk() {
        let value: number | null = null;
        if (!live) value = portfolioMark(next, tickMarket);
        else if (balances && balances.USDT !== null && ASSETS.every(asset => balances[asset] !== null && balances[asset]! >= 0n)
          && balances.USDT >= 0n) {
          value = markToReferenceUsdt({ usdtRaw: balances.USDT, assetRaw: Object.fromEntries(ASSETS.map(asset => [asset, balances[asset]])) },
            Object.fromEntries(ASSETS.map(asset => [asset, reference(tickMarket[asset])])));
        }
        next = { ...next, risk: recordPortfolioMark(next.risk, timestampMs, value) };
      }

      async function persist(fill?: RunnerFill) {
        // The journal serializes evidence verbatim. Its pre-live declaration lists only legacy labels.
        await store.commit(next, { fill: fill as RecordedFill | undefined, decisions: pendingDecisions });
        pendingDecisions.length = 0;
        next = store.state;
      }

      function context(asset: Asset, side: OrderSide, strategy: Strategy): AutoGapContext {
        const risk = assessRisk(recordRpcResult(next.risk, rpcOk), riskLimits);
        const exhausted = attemptedAssets.has(asset) && strategy === 'user';
        const pool = chain?.pools[asset];
        const pending = (next.risk as LiveRisk).pendingLiveExecution;
        return {
          enginePaused: next.risk.killSwitch || Boolean(pending),
          contractPaused: live ? !chain || chain.paused || !pool?.enabled : false,
          operatorGasOk: chain ? chain.operatorBalance >= BigInt(DECISION_DEFAULTS.minOperatorGasHsk * 1e18) : !live,
          risk: exhausted ? { allowed: false, reasons: [...risk.reasons, 'asset_execution_limit_per_tick'] } : risk,
          // An eligible Mode B evaluation with a user order still reports that reservation.
          lastFillAtMs: strategy === 'autogap' && userOrderActive[asset] ? undefined : usage.last[asset]?.timestampMs,
          lastFillBlock: usage.last[asset]?.block,
          contractCapUsdt: pool ? (side === 'buy' ? Number(pool.maxUsdtIn) / 1e6 : undefined) : CLIP_CAP_USDT,
          contractCapInRaw: side === 'sell' ? pool?.maxAssetIn ?? SELL_CAP_RAW[asset] : undefined,
          dailyRemainingUsdt: Math.max(0, Number(dailyRemainingRaw) / 1e6),
          dailySwapsRemaining: Math.max(0, Number(remainingSwaps)), userOrderActive,
        };
      }

      function evidence(orderId: string, asset: Asset, strategy: Strategy, decision: Decision | AutoGapDecision): RecordedDecision {
        decisionCount++;
        return { orderId, asset, strategy, timestampMs, block: tickMarket[asset]?.block ?? null,
          decision, reasonHash: hashDecision(decision) };
      }

      async function evaluate<T>(choose: () => Promise<T>) {
        const rpcWasHealthy = rpcOk;
        const decision = await choose();
        // A quote failure may make this tick cross the RPC risk limit.
        return rpcWasHealthy === rpcOk ? decision : choose();
      }

      async function execute(entry: RecordedDecision, side: OrderSide) {
        const { asset, orderId, strategy, decision, reasonHash } = entry;
        const record = tickMarket[asset];
        const refPriceAtDecision = reference(record);
        if (!record?.block || refPriceAtDecision === null || attemptedAssets.has(asset)) {
          throw new Error('Execution requires a reliable pinned market and an unused asset slot');
        }
        attemptedAssets.add(asset);
        const { amountInRaw, minAmountOutRaw, expectedOutRaw } = decision;
        const details = monitorQuote(record, side, amountInRaw);
        const quote: ExecutionRequest['quote'] = { amountInRaw, amountOutRaw: expectedOutRaw,
          ...(details?.amountOutRaw === expectedOutRaw.toString() ? { details } : {}) };
        async function reserve(tx: { txHash: string; nonce: number }) {
          signal?.throwIfAborted();
          const risk: LiveRisk = { ...next.risk, pendingLiveExecution: { orderId, reasonHash, ...tx } };
          next = { ...next, risk };
          pendingDecisions.push({ ...entry, phase: 'reserved' });
          await persist();
        }
        let result: ExecutionResult;
        try {
          if (live && processNotionalRaw + (side === 'buy' ? amountInRaw : expectedOutRaw) > live.maxNotionalUsdtRaw) {
            result = { ok: false, simulated: false, amountOutRaw: 0n, skipped: true, error: 'PROCESS_NOTIONAL_LIMIT' };
          } else {
            result = await executor.execute({ asset, side, orderId, reasonHash, block: record.block,
              amountInRaw, minAmountOutRaw, expectedOutRaw, quote, ...(live && { beforeBroadcast: reserve,
                signal, referenceValidUntilMs: Date.parse(record.timestamp) + REFERENCE_CONFIG.maxAgeMs,
                remainingNotionalUsdtRaw: live.maxNotionalUsdtRaw - processNotionalRaw }) });
          }
        } catch (error) {
          const pending = (next.risk as LiveRisk).pendingLiveExecution;
          result = { ok: false, simulated: !live, amountOutRaw: 0n, error: redactError(error),
            ...(pending && { uncertain: true, blocked: true, txHash: pending.txHash }) };
        }
        const paidRaw = live ? result.amountInRaw ?? amountInRaw : amountInRaw;
        const price = effectivePrice(asset, side, paidRaw, result.amountOutRaw);
        const edge = edgeBps(side, price, refPriceAtDecision);
        if (result.ok) {
          const invalid = live
            ? result.simulated || !/^0x[0-9a-f]{64}$/i.test(result.txHash ?? '') || !/^0x[0-9a-f]+$/i.test(result.block ?? '')
              || !/^\d+$/.test(result.gasUsed ?? '') || !/^\d+$/.test(result.feeWei ?? '') || paidRaw > amountInRaw
            : result.amountOutRaw !== expectedOutRaw || !result.simulated || result.txHash !== undefined
              || (result.block !== undefined && result.block !== record.block);
          if (invalid || price === null || edge === null || result.amountOutRaw < minAmountOutRaw) {
            result = { ...result, ok: false, amountOutRaw: 0n, error: `Invalid ${mode} execution result`,
              ...(live && { blocked: true, uncertain: true }) };
          }
        }
        if (result.error) result = { ...result, error: redactError(result.error) };
        pendingDecisions.push({ ...entry, execution: result });
        let risk: LiveRisk = result.skipped ? next.risk : recordSendResult(next.risk, result.ok);
        if (result.blocked && risk.consecutiveFailedSends < RISK_DEFAULTS.maxConsecutiveFailedSends) {
          risk = { ...risk, killSwitch: true, liveBlockReason: result.error };
        }
        if (risk.pendingLiveExecution && !result.uncertain) {
          const { pendingLiveExecution, ...settled } = risk;
          risk = settled;
        }
        next = { ...next, risk };
        if (!result.ok || price === null || edge === null) {
          await persist();
          return null;
        }
        const fill: RunnerFill = {
          asset, orderId, side, strategy, reasonHash, timestampMs: live ? Math.max(timestampMs, now()) : timestampMs,
          block: result.block ?? record.block,
          amountInRaw: paidRaw, amountOutRaw: result.amountOutRaw, effectivePrice: price, refPriceAtDecision, edgeBps: edge,
          simulated: result.simulated, evidence: evidenceLabel, quote,
          ...(live && { txHash: result.txHash, gasUsed: result.gasUsed, feeWei: result.feeWei }),
          oracle: record.oracle, usdtOracle: record.usdtOracle, sources: record.sources,
        };
        usage.last[asset] = fill;
        // The contract charges the requested USDT input even if a buy partially fills.
        const notional = side === 'buy' ? amountInRaw : fill.amountOutRaw;
        remainingSwaps--;
        dailyRemainingRaw -= notional;
        if (live) {
          processNotionalRaw += result.chargedNotionalUsdtRaw === undefined ? notional : BigInt(result.chargedNotionalUsdtRaw);
          if (balances && balances.USDT !== null && balances[asset] !== null) {
            balances.USDT += side === 'buy' ? -paidRaw : fill.amountOutRaw;
            balances[asset] += side === 'buy' ? fill.amountOutRaw : -paidRaw;
            markRisk();
          }
        }
        fills++;
        return fill;
      }

      const snapshots = new Map<Asset, Snapshot>();
      const providers = new Map<Asset, QuoteProvider>();
      for (const asset of ASSETS) {
        const record = tickMarket[asset];
        snapshots.set(asset, {
          asset, timestampMs, block: record?.block ?? null, poolMid: record?.poolMid ?? null,
          refMid: record?.refMid ?? null, referenceReliable: reference(record) !== null,
          prevPoolMid: lastPoolMids[asset] ?? null,
        });
        const live = record?.block ? makeQuotes(record.block as BlockTag, signal) : undefined;
        const quoted = new Map<string, Promise<bigint>>();
        function quote(side: OrderSide, amount: bigint) {
          const key = `${side}:${amount}`;
          const cached = quoted.get(key);
          if (cached) return cached;
          const lookup = (async () => {
            if (!record || !live) throw new Error('No block available for quoting');
            const sample = monitorQuote(record, side, amount);
            if (sample) return BigInt(sample.amountOutRaw);
            return side === 'buy' ? live.quoteBuy(asset, amount) : live.quoteSell(asset, amount);
          })().catch(error => { rpcOk = false; throw error; });
          quoted.set(key, lookup);
          return lookup;
        }
        providers.set(asset, { quoteBuy: (_asset, amount) => quote('buy', amount), quoteSell: (_asset, amount) => quote('sell', amount) });
      }

      markRisk();
      for (const [id, plan] of Object.entries(next.plans)) {
        const child = dcaDue(plan, timestampMs);
        if (!child) continue;
        if (!Object.hasOwn(next.orders, child.id)) {
          const report = await captureArrival(child, tickMarket[child.asset], signal);
          next = { ...next, orders: { ...next.orders, [child.id]: child }, reports: { ...next.reports, [child.id]: report } };
        }
        next = { ...next, plans: { ...next.plans, [id]: advanceDcaPlan(plan, timestampMs) } };
      }
      if (next.plans !== store.state.plans) await persist();

      function updateOrder(order: Order, endedAtMs = timestampMs) {
        next = { ...next, orders: { ...next.orders, [order.id]: order } };
        if (order.status !== 'active') {
          const report = next.reports[order.id] ?? { arrivalReference: null, immediateQuote: null };
          next = { ...next, reports: { ...next.reports, [order.id]: { ...report, endedAtMs } } };
        }
      }

      const active = Object.values(next.orders).filter(order => order.status === 'active');
      for (const { asset } of active) userOrderActive[asset] = true;
      for (const initialOrder of active) {
        signal?.throwIfAborted();
        let order = initialOrder;
        const { id, asset, side } = order;
        const choose = () => decide(order, snapshots.get(asset)!, providers.get(asset)!, context(asset, side, 'user'));
        let decision = await evaluate(choose);
        if (decision.action === 'trigger') {
          order = applyDecision(order, decision);
          updateOrder(order);
          pendingDecisions.push(evidence(id, asset, 'user', decision));
          await persist();
          decision = await evaluate(choose);
        }
        const updated = applyDecision(order, decision);
        if (updated !== order) updateOrder(updated);
        const entry = evidence(id, asset, 'user', decision);
        if (decision.action !== 'trade') {
          pendingDecisions.push(entry);
          continue;
        }
        // Reserve and record the one permitted final attempt before handing it to the executor.
        if (updated !== order) {
          pendingDecisions.push({ ...entry, phase: 'reserved' });
          await persist();
        }
        signal?.throwIfAborted();
        const fill = await execute(entry, side);
        if (fill) {
          updateOrder(applyFill(updated, fill), fill.timestampMs);
          await persist(fill);
        }
      }

      for (const asset of ASSETS) {
        signal?.throwIfAborted();
        const { config, state } = next.autoGap[asset];
        if (!config.enabled && state.inventoryRaw === 0n) continue;
        const snapshot = snapshots.get(asset)!;
        const quotes = providers.get(asset)!;
        // Mode B may choose either direction. The sell wrapper applies the asset input cap.
        const cappedQuotes = { ...quotes, quoteSell: (symbol: Asset, amount: bigint) =>
          amount > (chain?.pools[asset].maxAssetIn ?? SELL_CAP_RAW[asset]) ? Promise.resolve(0n) : quotes.quoteSell(symbol, amount) };
        const decision = await evaluate(() =>
          decideAutoGap(asset, state, config, snapshot, cappedQuotes, context(asset, 'buy', 'autogap'), timestampMs));
        const entry = evidence(`autogap:${asset}`, asset, 'autogap', decision);
        if (decision.action === 'wait') {
          pendingDecisions.push(entry);
          continue;
        }
        signal?.throwIfAborted();
        const fill = await execute(entry, decision.action);
        if (fill) {
          const updated = applyAutoGapFill(state, { ...fill, reasonCode: decision.reasonCode });
          next = { ...next, autoGap: { ...next.autoGap, [asset]: { config, state: updated } } };
          markRisk();
          await persist(fill);
        }
      }

      next = { ...next, risk: recordRpcResult(next.risk, rpcOk) };
      await persist();
      for (const record of records) {
        if (positivePrice(record.poolMid)) lastPoolMids[record.asset] = record.poolMid;
      }
      return {
        mode, evidence: evidenceLabel, timestamp: new Date(timestampMs).toISOString(),
        ...(live && { processNotionalUsdtRaw: String(processNotionalRaw), maxNotionalUsdtRaw: String(live.maxNotionalUsdtRaw),
          ...(chainError && { chainError }) }),
        records: records.length, rpcOk, market: records.map(({ asset, block, poolMid, refMid, flags, rpcErrors }) =>
          ({ asset, block, poolMid, refMid, referenceReliable: !flags.noReference && !flags.unreliableReference, rpcErrors })),
        activeOrders: Object.values(next.orders).filter(order => order.status === 'active').length,
        dcaPlans: Object.keys(next.plans).length, decisions: decisionCount, attempts: attemptedAssets.size, fills,
        risk: assessRisk(next.risk, riskLimits),
      };
    });
  }

  function tick(signal?: AbortSignal) {
    pendingTick ??= runTick(signal).finally(() => { pendingTick = undefined; });
    return pendingTick;
  }

  return { mode, evidence: evidenceLabel, store, riskLimits, withState, getMarket: () => ({ ...market }), captureArrival, tick,
    balances: () => lastBalances };
}

export type Runner = ReturnType<typeof createRunner>;
