import { AUTO_GAP_DEFAULTS, AUTO_GAP_LIMITS } from '../autogap/config.ts';
import { ASSETS } from '../config.ts';
import type { Asset } from '../config.ts';
import {
  CONDITIONAL_ORDER_DEFAULTS, DCA_PLAN_DEFAULTS, SMART_ORDER_DEFAULTS, STOP_ORDER_DEFAULTS, TRAILING_STOP_LIMITS,
} from '../orders/config.ts';
import { maxPremiumWorstEdgeBps } from './backend.ts';
import type {
  AgentBackend, BacktestAutoGapArgs, DraftOrderArgs, DraftRebalanceArgs, EstimateWaitArgs, ProposeAutoGapArgs, ProposeLimitArgs,
} from './backend.ts';

type ScalarType = 'string' | 'boolean' | 'integer' | 'number';
type FieldSchema = {
  readonly type: ScalarType | readonly [ScalarType, 'null'];
  readonly description?: string;
  readonly enum?: readonly (string | null)[];
  readonly pattern?: string;
  readonly minimum?: number;
  readonly maximum?: number;
};
type Fields = Readonly<Record<string, FieldSchema>>;

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

function optional(schema: FieldSchema & { readonly type: ScalarType }): FieldSchema {
  return {
    ...schema,
    type: [schema.type, 'null'],
    ...(schema.enum === undefined ? {} : { enum: [...schema.enum, null] }),
  };
}

function validateValue(field: FieldSchema, value: unknown): boolean {
  const type = typeof field.type === 'string' ? field.type : field.type[0];
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'string') {
    return typeof value === 'string' &&
      (field.enum === undefined || field.enum.includes(value)) &&
      (field.pattern === undefined || new RegExp(field.pattern).test(value));
  }
  return typeof value === 'number' && Number.isFinite(value) &&
    (type === 'number' || Number.isSafeInteger(value)) &&
    (field.minimum === undefined || value >= field.minimum) &&
    (field.maximum === undefined || value <= field.maximum);
}

function parseArguments(jsonArguments: string, fields: Fields): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonArguments);
  } catch {
    throw new ToolInputError('工具参数必须是有效的 JSON 对象。');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ToolInputError('工具参数必须是有效的 JSON 对象。');
  }
  if (Object.keys(parsed).some(name => !Object.hasOwn(fields, name))) {
    throw new ToolInputError('工具参数包含未定义的字段。');
  }

  const input = parsed as Record<string, unknown>;
  const validated: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(fields)) {
    const value = Object.hasOwn(input, name) ? input[name] : undefined;
    if (typeof field.type !== 'string' && (value === undefined || value === null)) continue;
    if (!validateValue(field, value)) throw new ToolInputError(`工具参数 ${name} 缺失或不符合要求。`);
    validated[name] = value;
  }
  return validated;
}

function defineTool<Args extends object>(
  name: string,
  description: string,
  fields: Fields & { readonly [Field in keyof Args]-?: FieldSchema },
  execute: (backend: AgentBackend, args: Args) => Promise<unknown>,
) {
  return {
    definition: {
      type: 'function' as const,
      function: {
        name, description, strict: true as const,
        parameters: {
          type: 'object' as const, properties: fields, required: Object.keys(fields),
          additionalProperties: false as const,
        },
      },
    },
    execute: (backend: AgentBackend, rawArguments: string) =>
      execute(backend, parseArguments(rawArguments, fields) as Args),
  };
}

const asset = { type: 'string', enum: ASSETS, description: '白名单交易资产。' } as const;
const side = { type: 'string', enum: ['buy', 'sell'], description: '买入或卖出。' } as const;
const orderId = { type: 'string', pattern: '^[A-Za-z0-9_:-]{1,128}$', description: '订单工具返回的订单 ID。' } as const;
const nonnegative = { type: 'number', minimum: 0 } as const;
const HOUR_MS = 3_600_000;
const stopWindowHours = STOP_ORDER_DEFAULTS.urgentWindowMs / HOUR_MS;
const dcaPeriodHours = DCA_PLAN_DEFAULTS.periodMs / HOUR_MS;
const hours = { type: 'number', minimum: 1 / HOUR_MS, maximum: Number.MAX_SAFE_INTEGER / HOUR_MS } as const;
const targetEdge = { type: 'integer', minimum: 0, maximum: 1000 } as const;
const pct = { type: 'number', minimum: 0, maximum: 100 } as const;
const autoGapAmount = { type: 'number', minimum: AUTO_GAP_DEFAULTS.minClipUsdt, maximum: AUTO_GAP_DEFAULTS.budgetUsdt } as const;

const backtestFields = {
  asset,
  enabled: optional({ type: 'boolean', description: '开启或关闭，留空保持当前设置。' }),
  entry_edge_bps: optional({ ...targetEdge, description: '入场边际阈值，单位 bps。越高越保守，成交越少。' }),
  take_profit_edge_bps: optional({ ...targetEdge, description: '止盈边际阈值，单位 bps。' }),
  clip_usdt: optional({ ...autoGapAmount, description: '单次名义金额，单位 USDT。' }),
  max_inventory_usdt: optional({ ...autoGapAmount, description: '持仓上限，按参考价折算为 USDT。' }),
  cooldown_minutes: optional({ type: 'number', minimum: AUTO_GAP_LIMITS.cooldownMinutes[0],
    maximum: AUTO_GAP_LIMITS.cooldownMinutes[1], description: '两笔成交之间至少间隔的分钟数，控制交易频率。' }),
  stop_loss_bps: optional({ type: 'integer', minimum: AUTO_GAP_LIMITS.stopLossBps[0],
    maximum: AUTO_GAP_LIMITS.stopLossBps[1], description: '持仓按交易所价格亏损达到多少 bps 时止损卖出。' }),
};

function validateAutoGapArgs(args: ProposeAutoGapArgs) {
  if (!Object.keys(args).some(key => key !== 'asset')) throw new ToolInputError('请至少指定一项自动价差设置。');
  if (args.clip_usdt !== undefined && args.max_inventory_usdt !== undefined && args.clip_usdt > args.max_inventory_usdt) {
    throw new ToolInputError('自动价差单次金额不能超过持仓上限。');
  }
}

const tools = [
  defineTool<{ asset?: Asset }>('get_market', '查询池价、交易所参考价、价差、100 USDT 报价边际及预言机价格和时效。', {
    asset: optional({ ...asset, description: '留空时查询全部白名单资产。' }),
  }, (backend, args) => backend.getMarket(args.asset)),

  defineTool<EstimateWaitArgs>('estimate_wait', '估计在给定时间内达到目标边际的概率和中位等待时间。', {
    asset, side,
    edge_bps: { type: 'number', description: '目标边际，单位 bps。' },
    horizon_hours: { ...hours, description: '预估时间窗口，单位小时。' },
  }, (backend, args) => backend.estimateWait(args)),

  defineTool<DraftOrderArgs>('draft_order',
    '创建供用户在 UI 确认的订单草稿，草稿不会生效。smart 智能执行；stop 滞后感知止损（只卖）；dca 定投（只买）；'
    + 'take_profit 止盈（交易所涨到 trigger_price 后，在执行窗口内等池子跟上再卖）；buy_dip 抄底（交易所跌到 trigger_price 后，'
    + '等池子跟下来再买）；trailing_stop 移动止损（止损价跟随最高价下方 trailing_pct%，触发后立即卖进滞后的池子）。', {
    kind: { type: 'string', enum: ['smart', 'stop', 'dca', 'take_profit', 'buy_dip', 'trailing_stop'],
      description: '订单类型。' },
    asset, side,
    amount_usdt: { type: 'number', minimum: SMART_ORDER_DEFAULTS.clipMinUsdt, maximum: 100_000,
      description: '以 USDT 表示的订单名义金额，定投时为每期金额。' },
    deadline_hours: optional({ type: 'number', minimum: stopWindowHours, maximum: 168,
      description: '执行窗口，单位小时。止损和移动止损的窗口固定；止盈和抄底是触发后的执行窗口；定投窗口不得超过默认定投周期。' }),
    max_premium_pct: optional({ ...nonnegative, maximum: 100 / 9,
      description: '最多接受的不利成交价百分比，例如 0.3 表示 0.3%。按方向换算后受引擎的整数 bps 限制。' }),
    target_edge_bps: optional({ ...targetEdge,
      description: '智能执行、定投、止盈和抄底子单的初始目标边际，单位 bps。' }),
    trigger_price: optional({ type: 'number', minimum: 1e-8, maximum: 1e9,
      description: '止损、止盈、抄底必填的交易所参考价触发价，单位 USDT。止盈必须高于现价，抄底必须低于现价。' }),
    trailing_pct: optional({ type: 'number', minimum: TRAILING_STOP_LIMITS.minBps / 100, maximum: TRAILING_STOP_LIMITS.maxBps / 100,
      description: '仅用于移动止损：止损价保持在最高交易所参考价下方的百分比，例如 5 表示 5%。' }),
    valid_hours: optional({ type: 'number', minimum: 1, maximum: CONDITIONAL_ORDER_DEFAULTS.maxValidForMs / HOUR_MS,
      description: '仅用于止盈和抄底：条件保持有效的小时数，默认 168。' }),
    period_hours: optional({ ...hours, description: '仅用于定投，两期之间的间隔，单位小时。' }),
  }, (backend, args) => {
    const sellOnly = ['stop', 'take_profit', 'trailing_stop'].includes(args.kind);
    const buyOnly = ['dca', 'buy_dip'].includes(args.kind);
    const needsTrigger = ['stop', 'take_profit', 'buy_dip'].includes(args.kind);
    const stopLike = args.kind === 'stop' || args.kind === 'trailing_stop';
    if (sellOnly && args.side !== 'sell') throw new ToolInputError('止损、止盈和移动止损必须是卖出。');
    if (buyOnly && args.side !== 'buy') throw new ToolInputError('定投和抄底必须是买入。');
    if (needsTrigger !== (args.trigger_price !== undefined)) {
      throw new ToolInputError('止损、止盈和抄底必须提供触发价格，其他订单不能提供。');
    }
    if ((args.kind === 'trailing_stop') !== (args.trailing_pct !== undefined)) {
      throw new ToolInputError('移动止损必须提供 trailing_pct，其他订单不能提供。');
    }
    if (args.valid_hours !== undefined && args.kind !== 'take_profit' && args.kind !== 'buy_dip') {
      throw new ToolInputError('有效期只适用于止盈和抄底。');
    }
    if (stopLike && args.target_edge_bps !== undefined) {
      throw new ToolInputError('初始目标边际不适用于止损和移动止损。');
    }
    if (stopLike && args.deadline_hours !== undefined && args.deadline_hours !== stopWindowHours) {
      throw new ToolInputError('止损单使用引擎规定的固定执行窗口。');
    }
    if (args.kind === 'dca' && args.side !== 'buy') throw new ToolInputError('定投单必须为买入。');
    if (args.kind === 'dca' && args.deadline_hours !== undefined && args.deadline_hours > dcaPeriodHours) {
      throw new ToolInputError('定投单的执行窗口不能超过引擎允许的定投周期。');
    }
    if (args.kind !== 'dca' && args.period_hours !== undefined) throw new ToolInputError('周期只适用于定投单。');
    if (args.max_premium_pct !== undefined && maxPremiumWorstEdgeBps(args.side, args.max_premium_pct) < -1000) {
      throw new ToolInputError('最多接受的不利成交价超出引擎允许的范围。');
    }
    return backend.draftOrder(args);
  }),

  defineTool<DraftRebalanceArgs>('draft_rebalance',
    '智能调仓：按目标比例（四项合计 100%）生成一组智能订单草稿，先卖后买。每笔仍等池子相对交易所有利时才成交，'
    + '偏离小于 band_pct 或 20 USDT 的资产不动。实盘读取合约余额；影子模式必须提供 holding_* 持仓数量。草稿需用户在界面确认。', {
    target_usdt_pct: optional({ ...pct, description: 'USDT 的目标占比（%）。' }),
    target_whsk_pct: optional({ ...pct, description: 'WHSK 的目标占比（%）。' }),
    target_weth_pct: optional({ ...pct, description: 'WETH 的目标占比（%）。' }),
    target_wbtc_pct: optional({ ...pct, description: 'WBTC 的目标占比（%）。' }),
    holding_usdt: optional({ ...nonnegative, description: '影子模式下用户持有的 USDT 数量。' }),
    holding_whsk: optional({ ...nonnegative, description: '影子模式下用户持有的 WHSK 数量。' }),
    holding_weth: optional({ ...nonnegative, description: '影子模式下用户持有的 WETH 数量。' }),
    holding_wbtc: optional({ ...nonnegative, description: '影子模式下用户持有的 WBTC 数量。' }),
    deadline_hours: optional({ ...hours, maximum: 168, description: '每笔调仓订单的执行窗口，默认 24 小时。' }),
    max_premium_pct: optional({ ...nonnegative, maximum: 10, description: '每笔最多接受的不利成交价百分比，默认 0.3。' }),
    band_pct: optional({ type: 'number', minimum: 0.5, maximum: 20, description: '偏离目标多少个百分点以上才调整，默认 2。' }),
  }, (backend, args) => {
    const sum = (args.target_usdt_pct ?? 0) + (args.target_whsk_pct ?? 0) + (args.target_weth_pct ?? 0) + (args.target_wbtc_pct ?? 0);
    if (Math.abs(sum - 100) > 0.5) throw new ToolInputError(`目标比例合计必须是 100%，现在是 ${sum}%。`);
    return backend.draftRebalance(args);
  }),

  defineTool('list_orders', '查询活跃及近期订单、成交进度和最近决策原因。', {}, backend => backend.listOrders()),

  defineTool<{ order_id: string }>('cancel_order', '按订单 ID 取消订单。仅在用户明确要求取消时调用。', {
    order_id: orderId,
  }, (backend, args) => backend.cancelOrder(args.order_id)),

  defineTool<{ order_id: string }>('get_report', '查询订单执行报告和成交价基准比较。', {
    order_id: orderId,
  }, (backend, args) => backend.getReport(args.order_id)),

  defineTool('get_scoreboard', '查询成交记分牌、相对参考价的成交边际和模拟或实盘标记。', {},
    backend => backend.getScoreboard()),

  defineTool('get_autogap', '查询自动价差策略配置、仓位和按价差收益与持仓涨跌划分的 P&L。', {},
    backend => backend.getAutoGap()),

  defineTool('get_opportunities', '查询机会雷达：主池可执行边际、各金额的跨 DEX 观察路线、新池和扫描时间。', {},
    backend => backend.getOpportunities()),

  defineTool<BacktestAutoGapArgs>('backtest_autogap',
    '在相同历史区间比较当前与拟议的自动价差参数，返回扣除 gas 前的总盈亏和卖出次数，不更改设置。'
    + '资产关闭且未传 enabled 时，两边都按开启状态回放，结果带 assumedEnabled: true；明确传 enabled: false 时按关闭回放，不开新仓。',
    backtestFields, (backend, args) => {
      validateAutoGapArgs(args);
      return backend.backtestAutoGap(args);
    }),

  defineTool<ProposeAutoGapArgs>('propose_autogap_change',
    '生成自动价差设置提议，供用户在界面点「应用」。可调整目标资产（开关）、仓位大小（单次金额、持仓上限）、'
    + '交易频率（两笔之间的冷却时间）和风险偏好（入场、止盈阈值和止损）。此工具不会修改设置。', backtestFields, (backend, args) => {
    validateAutoGapArgs(args);
    return backend.proposeAutoGapChange(args);
  }),

  defineTool<ProposeLimitArgs>('propose_limit_change', '用文字描述链上限额变更，供用户核对后在 MetaMask 签名。', {
    max_swaps_per_day: optional({ type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
      description: '每日最大成交笔数。' }),
    max_notional_usdt_per_day: optional({ ...nonnegative, description: '每日成交名义金额上限，单位 USDT。' }),
    asset: optional({ ...asset, description: '修改单笔上限时指定池子对应的资产。' }),
    max_buy_usdt: optional({ ...nonnegative, description: '指定池子单笔买入可投入的 USDT 上限。' }),
    max_sell_tokens: optional({ ...nonnegative, description: '指定池子单笔卖出的代币数量上限。' }),
  }, (backend, args) => {
    const poolLimit = args.max_buy_usdt !== undefined || args.max_sell_tokens !== undefined;
    if (poolLimit !== (args.asset !== undefined)) throw new ToolInputError('单笔池子限额必须和资产一起提供。');
    if (!poolLimit && args.max_swaps_per_day === undefined && args.max_notional_usdt_per_day === undefined) {
      throw new ToolInputError('限额变更提议至少需要一项限额。');
    }
    return backend.proposeLimitChange(args);
  }),

  defineTool('get_ai_review', '查询后台 AI 复盘的最新结论：时间、触发原因、风险等级、观察和设置建议及其状态。', {},
    backend => backend.getAiReview()),

  defineTool<{ token_address: string }>('safety_check', '按 HSK 主网白名单核对代币地址，标记可疑仿冒地址。', {
    token_address: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$', description: '以 0x 开头的代币地址。' },
  }, (backend, args) => backend.safetyCheck(args.token_address)),
];

const toolsByName = new Map(tools.map(tool => [tool.definition.function.name, tool]));
export const TOOL_DEFINITIONS = tools.map(tool => tool.definition);

export async function dispatchTool(backend: AgentBackend, name: string, jsonArguments: string): Promise<unknown> {
  const tool = toolsByName.get(name);
  if (!tool) throw new ToolInputError('未知或未授权的工具。');
  return tool.execute(backend, jsonArguments);
}
