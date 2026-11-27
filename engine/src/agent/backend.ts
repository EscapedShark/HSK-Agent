import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ASSETS, CHAIN_ID, DEFAULT_LOG_DIR, POOLS, SUMMARY_CONFIG, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import type { MonitorRecord } from '../monitor.ts';
import { compactRadarSummary } from '../api/radar.ts';
import type { RadarOverview } from '../api/radar.ts';
import { LIVE_HOLDINGS_ERROR } from '../api/rebalance.ts';
import type { BacktestComparison } from '../autogap/backtest.ts';
import { AUTO_GAP_SETTING_KEYS } from '../autogap/config.ts';
import type { AutoGapSettingKey } from '../autogap/config.ts';
import { maxPremiumWorstEdgeBps } from '../orders/amounts.ts';
import { DCA_PLAN_DEFAULTS } from '../orders/config.ts';
import type { OrderSide } from '../orders/types.ts';
import { estimateWait } from '../stats/estimateWait.ts';
import type { EdgeSample } from '../stats/estimateWait.ts';
import { loadMonitorEdges, loadResearchEdges } from '../stats/loaders.ts';
import { withTimeout } from './timeout.ts';

export { maxPremiumWorstEdgeBps };

export type EstimateWaitArgs = {
  asset: Asset;
  side: OrderSide;
  edge_bps: number;
  horizon_hours: number;
};

export type DraftOrderArgs = {
  kind: 'smart' | 'stop' | 'dca' | 'take_profit' | 'buy_dip' | 'trailing_stop';
  asset: Asset;
  side: OrderSide;
  amount_usdt: number;
  deadline_hours?: number;
  max_premium_pct?: number;
  target_edge_bps?: number;
  trigger_price?: number;
  trailing_pct?: number;
  valid_hours?: number;
  period_hours?: number;
};

export type ProposeAutoGapArgs = {
  asset: Asset;
  enabled?: boolean;
  entry_edge_bps?: number;
  take_profit_edge_bps?: number;
  clip_usdt?: number;
  max_inventory_usdt?: number;
  cooldown_minutes?: number;
  stop_loss_bps?: number;
};
export type BacktestAutoGapArgs = ProposeAutoGapArgs;

export { AUTO_GAP_SETTING_KEYS };
export type { AutoGapSettingKey };

export function autoGapChanges(args: Omit<ProposeAutoGapArgs, 'asset'>) {
  const proposed: Record<AutoGapSettingKey, number | boolean | undefined> = {
    enabled: args.enabled, entryEdgeBps: args.entry_edge_bps, takeProfitEdgeBps: args.take_profit_edge_bps,
    clipUsdt: args.clip_usdt, maxInventoryUsdt: args.max_inventory_usdt,
    cooldownMs: args.cooldown_minutes === undefined ? undefined : Math.round(args.cooldown_minutes * 60_000),
    stopLossBps: args.stop_loss_bps,
  };
  return Object.fromEntries(Object.entries(proposed).filter(([, value]) => value !== undefined)) as
    Partial<Record<AutoGapSettingKey, number | boolean>>;
}

export type DraftRebalanceArgs = {
  target_usdt_pct?: number;
  target_whsk_pct?: number;
  target_weth_pct?: number;
  target_wbtc_pct?: number;
  holding_usdt?: number;
  holding_whsk?: number;
  holding_weth?: number;
  holding_wbtc?: number;
  deadline_hours?: number;
  max_premium_pct?: number;
  band_pct?: number;
};

export type ProposeLimitArgs = {
  max_swaps_per_day?: number;
  max_notional_usdt_per_day?: number;
  asset?: Asset;
  max_buy_usdt?: number;
  max_sell_tokens?: number;
};

export interface AgentBackend {
  getMarket(asset?: Asset): Promise<unknown>;
  estimateWait(args: EstimateWaitArgs): Promise<unknown>;
  draftOrder(args: DraftOrderArgs): Promise<unknown>;
  draftRebalance(args: DraftRebalanceArgs): Promise<unknown>;
  listOrders(): Promise<unknown>;
  cancelOrder(orderId: string): Promise<unknown>;
  getReport(orderId: string): Promise<unknown>;
  getScoreboard(): Promise<unknown>;
  getAutoGap(): Promise<unknown>;
  backtestAutoGap(args: BacktestAutoGapArgs): Promise<unknown>;
  getOpportunities(): Promise<unknown>;
  proposeAutoGapChange(args: ProposeAutoGapArgs): Promise<unknown>;
  proposeLimitChange(args: ProposeLimitArgs): Promise<unknown>;
  getAiReview(): Promise<unknown>;
  safetyCheck(tokenAddress: string): Promise<unknown>;
}

const LOCAL_ORIGIN = 'http://127.0.0.1:8787';
const DEFAULT_TIMEOUT_MS = 10_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const EDGE_SIZE_USDT = SUMMARY_CONFIG.edgeSizeUsdt;
const REVIEW_ERROR_CODES = new Set(['auth', 'quota', 'timeout', 'unavailable', 'not_attached', 'no_api_key', 'invalid_output']);
const DRAFT_SUMMARY = '已生成订单草稿。只有在界面点击确认后，订单才会生效。';
const KNOWN_TOKENS = [
  { symbol: 'USDT', ...USDT },
  ...ASSETS.map(symbol => ({ symbol, ...POOLS[symbol].token0 })),
];

const BACKEND_MESSAGES = {
  invalidOrderId: '订单编号格式无效。',
  invalidTokenAddress: '代币合约地址格式无效。',
  invalidTimeout: '本地引擎超时设置无效。',
  connection: '无法连接本地引擎，请检查引擎是否已启动。',
  unavailable: '本地引擎尚未提供此功能。',
  rejected: '本地引擎拒绝了请求，请检查订单或请求参数。',
  liveHoldings: LIVE_HOLDINGS_ERROR,
  invalidData: '本地引擎返回了无法读取的数据。',
  timeout: '本地引擎请求超时，请稍后重试。',
  unsupportedDcaPeriod: '当前本地引擎只支持默认定投周期。请选择默认周期后再起草。',
};

export class AgentBackendError extends Error {
  constructor(code: keyof typeof BACKEND_MESSAGES) {
    super(BACKEND_MESSAGES[code]);
    this.name = 'AgentBackendError';
  }
}

type MarketRecord = MonitorRecord & { ageSeconds: number; stale: boolean };

function orderPathSegment(orderId: string): string {
  if (!/^[A-Za-z0-9_:-]{1,128}$/.test(orderId)) throw new AgentBackendError('invalidOrderId');
  return encodeURIComponent(orderId);
}

async function recentMonitorEdges(asset: Asset): Promise<EdgeSample[]> {
  const now = Date.now();
  const cutoff = now - 7 * DAY_MS;
  const earliestFileDay = Math.floor(cutoff / DAY_MS) * DAY_MS;
  const entries = await readdir(DEFAULT_LOG_DIR, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const paths = entries.filter(entry => {
    if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.name)) return false;
    const fileDay = Date.parse(entry.name.slice(0, 10));
    return fileDay >= earliestFileDay && fileDay <= now;
  }).map(entry => join(DEFAULT_LOG_DIR, entry.name));
  return (await loadMonitorEdges(paths, asset, EDGE_SIZE_USDT))
    .filter(sample => sample.timestampMs >= cutoff && sample.timestampMs <= now);
}

function looksLikeAddress(candidate: string, known: string): boolean {
  // Catch one-character typos and vanity addresses that match a shortened display.
  if (candidate.slice(0, 6) === known.slice(0, 6) && candidate.slice(-4) === known.slice(-4)) return true;
  let differences = 0;
  for (let index = 2; index < candidate.length; index++) {
    if (candidate[index] !== known[index] && ++differences > 1) return false;
  }
  return true;
}

export class HttpAgentBackend implements AgentBackend {
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #draftSource?: 'chat' | 'mcp';

  constructor({ fetch: transport = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, draftSource }: {
    fetch?: typeof fetch;
    timeoutMs?: number;
    draftSource?: 'chat' | 'mcp';
  } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new AgentBackendError('invalidTimeout');
    }
    this.#fetch = transport;
    this.#timeoutMs = timeoutMs;
    this.#draftSource = draftSource;
  }

  async #request<T = unknown>(path: string, body?: object, errorSource?: 'execution' | 'review'): Promise<T> {
    return withTimeout(this.#timeoutMs, async signal => {
      const headers: Record<string, string> = { 'X-HSK-Local': '1', Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      let response: Response;
      try {
        response = await this.#fetch(`${LOCAL_ORIGIN}${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          body: body === undefined ? undefined : JSON.stringify(body),
          headers,
          redirect: 'error',
          signal,
        });
      } catch {
        throw new AgentBackendError('connection');
      }
      if (response.status === 503 || response.status === 501) throw new AgentBackendError('unavailable');
      if (!response.ok) {
        if (path === '/api/orders/rebalance/draft' && response.status === 400) {
          const failure = await response.json().catch(() => null);
          if (failure?.error === LIVE_HOLDINGS_ERROR) throw new AgentBackendError('liveHoldings');
        }
        throw new AgentBackendError('rejected');
      }
      try {
        if (errorSource) {
          // Fills keep the exchange source alongside its diagnostic. Execution and review records can
          // also carry upstream messages, including in older logs read by the chat and MCP tools.
          return JSON.parse(await response.text(), (key, value: unknown) => {
            if (key !== 'error' || typeof value !== 'string') return value;
            if (errorSource === 'review' && REVIEW_ERROR_CODES.has(value)) return value;
            return `${errorSource}_error`;
          }) as T;
        }
        return await response.json() as T;
      } catch {
        throw new AgentBackendError('invalidData');
      }
    }, () => new AgentBackendError('timeout'));
  }

  async getMarket(asset?: Asset) {
    const market = await this.#request<Partial<Record<Asset, MarketRecord>>>('/api/market');
    const assets = asset === undefined ? ASSETS : [asset];
    return Object.fromEntries(assets.flatMap(symbol => {
      const record = market?.[symbol];
      if (!record) return [];
      const quote = record.quotes?.find(item => item?.sizeUsdt === EDGE_SIZE_USDT);
      return [[symbol, {
        timestamp: record.timestamp,
        ageSeconds: record.ageSeconds,
        stale: record.stale,
        poolMid: record.poolMid,
        refMid: record.refMid,
        referenceReliable: record.refMid !== null && Number.isFinite(record.refMid) && record.refMid > 0
          && record.flags?.noReference === false
          && record.flags?.unreliableReference === false,
        gapBps: record.gapBps,
        quoteSizeUsdt: EDGE_SIZE_USDT,
        buyEdgeBps: quote?.buyEdgeBps ?? null,
        sellEdgeBps: quote?.sellEdgeBps ?? null,
        oracle: record.oracle ? {
          feed: record.oracle.feed,
          priceUsd: record.oracle.priceUsd,
          ageSecondsAtSample: record.oracle.ageSeconds,
        } : null,
      }]];
    }));
  }

  async estimateWait({ asset, side, edge_bps, horizon_hours }: EstimateWaitArgs) {
    const summarize = (series: EdgeSample[], source: 'monitor_history' | 'replay') => {
      const first = series[0];
      const last = series.at(-1);
      const estimate = estimateWait(series, side, edge_bps, Math.round(horizon_hours * HOUR_MS));
      return {
        ...estimate, source: estimate.sampleCount === 0 ? 'unavailable' : source,
        asset, side, edgeBps: edge_bps, horizonHours: horizon_hours, quoteSizeUsdt: EDGE_SIZE_USDT,
        sampleStart: first ? new Date(first.timestampMs).toISOString() : null,
        sampleEnd: last ? new Date(last.timestampMs).toISOString() : null,
      };
    };
    const monitor = summarize(await recentMonitorEdges(asset), 'monitor_history');
    if (monitor.sampleCount > 0) return monitor;
    const research = await loadResearchEdges(asset, EDGE_SIZE_USDT).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const now = Date.now();
    return summarize(research.filter(sample => sample.timestampMs <= now), 'replay');
  }

  async draftOrder(args: DraftOrderArgs) {
    const { kind, asset, side, amount_usdt, deadline_hours, target_edge_bps, trigger_price, period_hours,
      max_premium_pct, trailing_pct, valid_hours } = args;
    if (kind === 'dca' && period_hours !== undefined && period_hours !== DCA_PLAN_DEFAULTS.periodMs / HOUR_MS) {
      throw new AgentBackendError('unsupportedDcaPeriod');
    }
    const worstEdgeBps = max_premium_pct === undefined ? undefined : maxPremiumWorstEdgeBps(side, max_premium_pct);
    const draft = await this.#request<Record<string, unknown>>('/api/orders/draft', {
      kind, asset, side, amountUsdt: amount_usdt, deadlineHours: deadline_hours, worstEdgeBps,
      maxPremiumPct: side === 'buy' ? max_premium_pct : undefined,
      targetEdgeBps: target_edge_bps, triggerRefPrice: trigger_price, trailingPct: trailing_pct, validHours: valid_hours,
      source: this.#draftSource,
    });
    if (typeof draft?.id !== 'string' || !draft.id) throw new AgentBackendError('invalidData');
    return {
      ...draft, id: draft.id,
      ...(kind === 'dca' ? { periodHours: DCA_PLAN_DEFAULTS.periodMs / HOUR_MS } : {}),
      summary: typeof draft.summary === 'string' && draft.summary ? draft.summary : DRAFT_SUMMARY,
    };
  }

  async draftRebalance(args: DraftRebalanceArgs) {
    const targets = { USDT: args.target_usdt_pct ?? 0, WHSK: args.target_whsk_pct ?? 0, WETH: args.target_weth_pct ?? 0,
      WBTC: args.target_wbtc_pct ?? 0 };
    const provided = [args.holding_usdt, args.holding_whsk, args.holding_weth, args.holding_wbtc].some(value => value !== undefined);
    let holdings;
    if (provided && (await this.#request<{ mode: string }>('/api/risk')).mode === 'shadow') {
      holdings = { USDT: args.holding_usdt ?? 0, WHSK: args.holding_whsk ?? 0, WETH: args.holding_weth ?? 0,
        WBTC: args.holding_wbtc ?? 0 };
    }
    const plan = await this.#request<Record<string, unknown>>('/api/orders/rebalance/draft', {
      targets, holdings, deadlineHours: args.deadline_hours, maxPremiumPct: args.max_premium_pct, bandPct: args.band_pct, source: this.#draftSource,
    });
    return { ...plan, summary: '调仓草稿。用户在界面点「全部确认」后订单才会生效。' };
  }

  listOrders() { return this.#request('/api/orders', undefined, 'execution'); }
  async cancelOrder(orderId: string) { return this.#request(`/api/orders/${orderPathSegment(orderId)}/cancel`, {}); }
  async getReport(orderId: string) { return this.#request(`/api/reports/${orderPathSegment(orderId)}`); }
  getScoreboard() { return this.#request('/api/scoreboard', undefined, 'execution'); }
  getAutoGap() { return this.#request('/api/autogap', undefined, 'execution'); }

  async getOpportunities() {
    return compactRadarSummary(await this.#request<RadarOverview>('/api/radar'));
  }

  backtestAutoGap({ asset, ...settings }: BacktestAutoGapArgs) {
    return this.#request<BacktestComparison>(`/api/autogap/${asset}/backtest`, autoGapChanges(settings));
  }

  async proposeAutoGapChange({ asset, ...settings }: ProposeAutoGapArgs) {
    // The current values let the dashboard show "from → to" and apply the change on top of them.
    let current: Record<string, unknown> | null = null;
    try {
      const overview = await this.#request<Record<string, { config?: Record<string, unknown> }>>('/api/autogap');
      const config = overview?.[asset]?.config;
      if (config) current = Object.fromEntries(AUTO_GAP_SETTING_KEYS.map(key => [key, config[key] ?? null]));
    } catch {
      // A proposal is still useful without the comparison; applying it re-reads the engine.
    }
    const changes = autoGapChanges(settings);
    const backtest = await this.backtestAutoGap({ asset, ...settings }).catch(() => null);
    return {
      asset, applied: false, current, changes, backtest,
      summary: '自动价差设置提案。用户在界面点「应用」后才会生效。',
    };
  }

  async proposeLimitChange({ max_swaps_per_day, max_notional_usdt_per_day, asset, max_buy_usdt,
    max_sell_tokens }: ProposeLimitArgs) {
    const functions: string[] = [];
    if (max_swaps_per_day !== undefined || max_notional_usdt_per_day !== undefined) functions.push('setDailyLimits');
    if (asset !== undefined) functions.push('setPool');
    const changes = Object.fromEntries(Object.entries({
      maxSwapsPerDay: max_swaps_per_day, maxNotionalUsdtPerDay: max_notional_usdt_per_day,
      asset, maxBuyUsdt: max_buy_usdt, maxSellTokens: max_sell_tokens,
    }).filter(([, value]) => value !== undefined));
    return {
      applied: false, requiresOwnerSignature: true, functions, changes,
      summary: '链上限额变更提案。所有者需要在所有者面板核对当前参数，保留其余参数，再在 MetaMask 签名。',
    };
  }

  getAiReview() { return this.#request('/api/agent/reviews/latest', undefined, 'review'); }

  async safetyCheck(tokenAddress: string) {
    if (!/^0x[0-9a-f]{40}$/i.test(tokenAddress)) throw new AgentBackendError('invalidTokenAddress');
    const normalized = tokenAddress.toLowerCase();
    const token = KNOWN_TOKENS.find(item => item.address.toLowerCase() === normalized);
    if (token) return { known: true, chainId: CHAIN_ID, token, lookalikeOf: [] };
    const lookalikeOf = KNOWN_TOKENS.filter(item => looksLikeAddress(normalized, item.address.toLowerCase()))
      .map(item => item.symbol);
    return {
      known: false, chainId: CHAIN_ID, lookalikeOf,
      warning: '此地址未列入项目代币清单。核对完整合约地址，警惕仿冒代币。',
    };
  }
}
