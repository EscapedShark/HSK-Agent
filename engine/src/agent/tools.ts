import { AUTO_GAP_DEFAULTS } from '../autogap/config.ts';
import { ASSETS } from '../config.ts';
import type { Asset } from '../config.ts';
import { DCA_PLAN_DEFAULTS, SMART_ORDER_DEFAULTS, STOP_ORDER_DEFAULTS } from '../orders/config.ts';
import { maxPremiumWorstEdgeBps } from './backend.ts';
import type {
  AgentBackend, DraftOrderArgs, EstimateWaitArgs, ProposeAutoGapArgs, ProposeLimitArgs,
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
const autoGapAmount = { type: 'number', minimum: AUTO_GAP_DEFAULTS.minClipUsdt, maximum: AUTO_GAP_DEFAULTS.budgetUsdt } as const;

const tools = [
  defineTool<{ asset?: Asset }>('get_market', '查询池价、交易所参考价、价差、100 USDT 报价边际及预言机价格和时效。', {
    asset: optional({ ...asset, description: '留空时查询全部白名单资产。' }),
  }, (backend, args) => backend.getMarket(args.asset)),

  defineTool<EstimateWaitArgs>('estimate_wait', '估计在给定时间内达到目标边际的概率和中位等待时间。', {
    asset, side,
    edge_bps: { type: 'number', description: '目标边际，单位 bps。' },
    horizon_hours: { ...hours, description: '预估时间窗口，单位小时。' },
  }, (backend, args) => backend.estimateWait(args)),

  defineTool<DraftOrderArgs>('draft_order', '创建供用户在 UI 确认的订单草稿。草稿不会生效。止损只卖出，定投只买入。', {
    kind: { type: 'string', enum: ['smart', 'stop', 'dca'], description: '智能执行、止损或定投。' },
    asset, side,
    amount_usdt: { type: 'number', minimum: SMART_ORDER_DEFAULTS.clipMinUsdt, maximum: 100_000,
      description: '以 USDT 表示的订单名义金额，定投时为每期金额。' },
    deadline_hours: optional({ type: 'number', minimum: stopWindowHours, maximum: 168,
      description: '执行窗口，单位小时。止损窗口固定，定投窗口不得超过默认定投周期。' }),
    max_premium_pct: optional({ ...nonnegative, maximum: 100 / 9,
      description: '最多接受的不利成交价百分比，例如 0.3 表示 0.3%。按方向换算后受引擎的整数 bps 限制。' }),
    target_edge_bps: optional({ ...targetEdge,
      description: '智能执行或定投子单的初始目标边际，单位 bps。' }),
    trigger_price: optional({ type: 'number', minimum: 1e-8, maximum: 1e9,
      description: '止损必填。交易所参考价达到或低于此价格时触发，单位 USDT。' }),
    period_hours: optional({ ...hours, description: '仅用于定投，两期之间的间隔，单位小时。' }),
  }, (backend, args) => {
    if (args.kind === 'stop' && (args.side !== 'sell' || args.trigger_price === undefined)) {
      throw new ToolInputError('止损单必须为卖出并提供触发价格。');
    }
    if (args.kind !== 'stop' && args.trigger_price !== undefined) {
      throw new ToolInputError('触发价格只适用于止损单。');
    }
    if (args.kind === 'stop' && args.target_edge_bps !== undefined) {
      throw new ToolInputError('初始目标边际只适用于智能执行和定投。');
    }
    if (args.kind === 'stop' && args.deadline_hours !== undefined && args.deadline_hours !== stopWindowHours) {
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

  defineTool<ProposeAutoGapArgs>('propose_autogap_change', '生成自动价差设置提议，供用户在 UI 应用。此工具不会修改设置。', {
    asset,
    enabled: optional({ type: 'boolean', description: '提议开启或关闭，留空保持设置。' }),
    entry_edge_bps: optional({ ...targetEdge, description: '入场边际阈值，单位 bps。' }),
    take_profit_edge_bps: optional({ ...targetEdge, description: '止盈边际阈值，单位 bps。' }),
    clip_usdt: optional({ ...autoGapAmount, description: '单次名义金额，单位 USDT。' }),
    max_inventory_usdt: optional({ ...autoGapAmount, description: '持仓上限，按参考价折算为 USDT。' }),
  }, (backend, args) => {
    if (args.enabled === undefined && args.entry_edge_bps === undefined && args.take_profit_edge_bps === undefined &&
        args.clip_usdt === undefined && args.max_inventory_usdt === undefined) {
      throw new ToolInputError('自动价差提议至少需要一项设置。');
    }
    if (args.clip_usdt !== undefined && args.max_inventory_usdt !== undefined && args.clip_usdt > args.max_inventory_usdt) {
      throw new ToolInputError('自动价差单次金额不能超过持仓上限。');
    }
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
