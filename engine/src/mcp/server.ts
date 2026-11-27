/**
 * Nunchi MCP server. Other AI agents (Claude Desktop, Cursor, other trading agents) use the chat agent's market and
 * drafting tools through it. Transport is stdio: one JSON-RPC 2.0 message per line on stdin and stdout. Logs go to
 * stderr only, because stdout carries the protocol.
 *
 * Calls go through the chat agent's validating dispatcher to the same local engine API. Drafts and proposals stay
 * non-binding: they take effect only after a human confirms them in the Nunchi dashboard.
 *
 * Start the engine first, then: node src/mcp/server.ts
 */
import { createInterface } from 'node:readline';
import { AgentBackendError, HttpAgentBackend } from '../agent/backend.ts';
import type { AgentBackend } from '../agent/backend.ts';
import { dispatchTool, TOOL_DEFINITIONS, ToolInputError } from '../agent/tools.ts';
import { DCA_PLAN_DEFAULTS, SMART_ORDER_DEFAULTS, STOP_ORDER_DEFAULTS } from '../orders/config.ts';

export const SERVER_INFO = { name: 'nunchi', version: '1.0.0' } as const;
/** The answer when a client asks for a revision this server does not support. */
export const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
/** A tools-only server behaves the same in each of these revisions. Batches, which only 2025-03-26 allows, are
 * accepted from any client. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
/** State changes stay with the human in the dashboard. Every other tool in TOOL_DEFINITIONS is exposed, including
 * tools added later, so a new tool that changes state belongs here. */
export const DENIED_TOOLS: ReadonlySet<string> = new Set(['cancel_order']);

const ENGINE_URL = 'http://127.0.0.1:8787'; // The local origin HttpAgentBackend calls.
const DCA_PERIOD_HOURS = DCA_PLAN_DEFAULTS.periodMs / 3_600_000;
const STOP_WINDOW_MINUTES = STOP_ORDER_DEFAULTS.urgentWindowMs / 60_000;
const MIN_LEG_USDT = SMART_ORDER_DEFAULTS.clipMinUsdt; // The smallest rebalance leg, as in planRebalance.

export const INSTRUCTIONS = [
  'Nunchi is a trading agent for HSK Chain.',
  "These tools read live market data and the local Nunchi engine's orders, fills, auto-gap strategy and AI review,",
  'and they create drafts and proposals.',
  'Drafts and proposals are non-binding: they never trade, cancel an order or change a setting.',
  'They take effect only after a human confirms them in the Nunchi dashboard,',
  "and on-chain limit changes also need the contract owner's MetaMask signature.",
  'After drafting, tell the user that it still needs their confirmation. Never say that an order was placed.',
  'Fills marked shadow or simulated, and results from replay, are not live trades.',
].join(' ');

/** English tool descriptions by tool name. A tool missing here keeps its original description. */
export const ENGLISH_DESCRIPTIONS: ReadonlyMap<string, string> = new Map(Object.entries({
  get_market: 'Read live market data for the whitelisted HSK Chain assets: the HSKSwap pool mid price, the exchange '
    + 'reference price and whether it is reliable, the pool-versus-reference gap in bps, the buy and sell edge in bps '
    + 'for a 100 USDT quote (positive means a better price than the exchange reference), and the on-chain oracle price '
    + 'with its age. Each record has a timestamp, its age in seconds and a stale flag. Pass asset as null for every asset.',
  estimate_wait: 'Estimate the probability that a buy or sell of an asset reaches a target edge within horizon_hours, '
    + 'and the median wait. edge_bps is in bps versus the exchange reference and may be negative. The estimate uses the '
    + 'last seven days of monitor history, or research replay data when there is none; the source field says which. '
    + 'It is a historical estimate, not a promise.',
  draft_order: 'Create an order draft for a human to review and confirm in the Nunchi dashboard. A draft is not an '
    + 'order: nothing trades until a human clicks Confirm, and an unconfirmed draft expires (see expiresAtMs). kinds: '
    + 'smart works the order in small clips, waiting for a good pool price before the deadline. stop is a lag-aware '
    + 'stop-loss (sell only) that fires when the exchange reference price falls to or below trigger_price. take_profit '
    + '(sell only) waits for the exchange price to rise to trigger_price, which must be above the current price, then '
    + 'sells within the execution window as the pool catches up. buy_dip (buy only) waits for the exchange price to fall '
    + 'to trigger_price, which must be below the current price, then buys as the pool follows. trailing_stop (sell only) '
    + 'keeps its stop trailing_pct percent below the highest exchange price and, once hit, sells into the lagging pool. '
    + `stop and trailing_stop sell within a fixed ${STOP_WINDOW_MINUTES}-minute window. dca is a recurring buy every `
    + `${DCA_PERIOD_HOURS} hours (buy only; amount_usdt is the amount per period). amount_usdt is the notional in USDT. `
    + 'Optional fields, null for the engine default: deadline_hours (execution window; it starts at the trigger for '
    + 'take_profit and buy_dip), max_premium_pct (how much worse than the exchange reference a fill may be, in percent: '
    + '0.3 means 0.3%), target_edge_bps (initial target edge; not for stop or trailing_stop), trigger_price (USDT; '
    + 'required for stop, take_profit and buy_dip, and only for them), trailing_pct (required for trailing_stop only; 5 '
    + 'means 5%), valid_hours (take_profit and buy_dip only: how long the condition stays armed) and period_hours (dca '
    + "only; the local engine supports only its default period). The result has the draft ID, the engine's parameters "
    + 'and a wait estimate. Find it under Orders → Pending drafts in the dashboard.',
  draft_rebalance: 'Draft a smart rebalance toward target weights for USDT, WHSK, WETH and WBTC. The four '
    + 'target_*_pct values are percentages that must add up to 100 (null counts as 0). It creates one smart order draft '
    + 'for each asset that needs to move, sells before buys, and each still fills only while the pool price is favorable '
    + `versus the exchanges. Assets off target by less than band_pct percentage points, or by less than ${MIN_LEG_USDT} `
    + 'USDT, are left alone. In live mode the engine reads the contract balances; in shadow mode pass the holding_* '
    + 'amounts in token units. Optional, null for the defaults: deadline_hours (execution window per order), '
    + 'max_premium_pct (per order, in percent) and band_pct. Nothing trades until a human confirms the drafts in the '
    + 'Nunchi dashboard under Orders → Pending drafts.',
  list_orders: "List active and recent orders with their fill progress and the reason for each order's latest decision.",
  cancel_order: 'Cancel an order by order ID. Call only when the user explicitly asks to cancel that order.',
  get_report: 'Get the execution report for one order (order_id from list_orders). It compares the fills with '
    + 'benchmarks: the exchange reference price when the order arrived and a quote for swapping the whole amount at once.',
  get_scoreboard: "Get the fill scoreboard: each fill's edge versus the exchange reference price, in bps and USDT, and "
    + 'whether it was simulated (shadow) or live, with totals for each.',
  get_autogap: 'Get the auto-gap strategy for each asset. The strategy buys from the HSKSwap pool when the pool price '
    + 'lags the exchanges and sells the position back once the sell edge reaches its take-profit threshold. Returns the '
    + 'settings, the position, P&L split into gap capture and inventory price change (valued at exchange prices), and a '
    + 'status field that explains what it is waiting for: entry is the buy condition, exit the sell condition.',
  backtest_autogap: 'Replay proposed auto-gap settings for one asset against its current settings. Supply at least '
    + 'one of enabled, entry_edge_bps, take_profit_edge_bps, clip_usdt, max_inventory_usdt, cooldown_minutes or stop_loss_bps. '
    + 'If the asset is off and enabled is omitted, both settings replay as if on and the result has assumedEnabled: true. '
    + 'An explicit enabled: false replays as off, which opens no positions. '
    + 'Returns both historical total P&Ls before gas, sell counts and the replay period. No settings are saved.',
  get_opportunities: 'Read ranked HSKSwap buy and sell edges, the best watch-only cross-DEX route at each quote size, '
    + 'new pools and the last radar scan time. Cross-DEX comparisons include estimated gas and can show a loss.',
  propose_autogap_change: 'Propose new auto-gap settings for one asset. This changes nothing: it returns the current '
    + 'values and the proposed changes, and a human must apply them in the Nunchi dashboard. Give at least one setting; '
    + 'null keeps the current value. enabled turns the strategy on or off. clip_usdt (USDT per trade) and '
    + 'max_inventory_usdt (position cap, valued at the reference price) set the position size. cooldown_minutes '
    + '(minimum minutes between fills) sets the trade frequency. entry_edge_bps, take_profit_edge_bps and stop_loss_bps '
    + '(the loss in bps at exchange prices that triggers a stop-loss sale) set the risk; a higher entry edge is more '
    + 'conservative and trades less. Tunable proposals include the historical backtest when available.',
  propose_limit_change: 'Describe a change to the on-chain limits that the Nunchi contract enforces: max_swaps_per_day, '
    + "max_notional_usdt_per_day, or for one asset's pool max_buy_usdt (USDT per buy) and max_sell_tokens (tokens per "
    + 'sell), which need asset. Give at least one limit; null leaves a limit unchanged. This only returns a description '
    + 'and sends no transaction: the contract owner checks it in the owner panel and signs in MetaMask.',
  get_ai_review: 'Get the latest background AI review of the engine: when it ran, what triggered it, the risk level, '
    + 'its observations, and suggested setting changes with their status.',
  safety_check: 'Check a token contract address against the HSK Chain mainnet tokens that Nunchi trades, and flag '
    + 'addresses that look like an imitation of a known token (one character off, or the same shortened form). The '
    + 'check runs locally and does not call the chain.',
}));

type RequestId = string | number;
type RpcError = { code: number; message: string };
type RpcResponse =
  | { jsonrpc: '2.0'; id: RequestId; result: unknown }
  | { jsonrpc: '2.0'; id: RequestId | null; error: RpcError };
type Outcome = { result: unknown } | { error: RpcError };
type ToolDefinitionLike = {
  readonly function: { readonly name: string; readonly description: string; readonly parameters: object };
};

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function failure(id: RequestId | null, code: number, message: string): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolResult(text: string, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

/** Raw on-chain amounts can be bigints, which JSON.stringify rejects. */
function toJsonText(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? item.toString() : item) ?? 'null';
}

function clip(text: string): string {
  return text.length > 100 ? `${text.slice(0, 100)}...` : text;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

function logToStderr(message: string) {
  process.stderr.write(`[nunchi-mcp] ${message}\n`);
}

/** The MCP tool list, read from the definitions at call time so new tools appear without changes here. */
export function listMcpTools(definitions: readonly ToolDefinitionLike[] = TOOL_DEFINITIONS) {
  return definitions
    .filter(definition => !DENIED_TOOLS.has(definition.function.name))
    .map(({ function: { name, description, parameters } }) => ({
      name, description: ENGLISH_DESCRIPTIONS.get(name) ?? description, inputSchema: parameters,
    }));
}

/**
 * Serves MCP on the given streams until the input ends or close() is called. Requests run concurrently, so a slow
 * tool call does not hold up a ping; each response carries its request ID. `closed` resolves once every request
 * read before the end has been answered.
 */
export function createMcpServer({ backend, input, output, log = logToStderr }: {
  backend: AgentBackend;
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  log?: (message: string) => void;
}) {
  function initialize(params: unknown): Outcome {
    const requested = isRecord(params) ? params.protocolVersion : undefined;
    const protocolVersion = typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested : DEFAULT_PROTOCOL_VERSION;
    const client = isRecord(params) && isRecord(params.clientInfo) ? params.clientInfo : {};
    log(`initialize: client ${JSON.stringify(clip(String(client.name ?? 'unknown')))}, protocol ${protocolVersion}`);
    return { result: {
      protocolVersion, capabilities: { tools: {} }, serverInfo: { ...SERVER_INFO }, instructions: INSTRUCTIONS,
    } };
  }

  async function callTool(params: unknown): Promise<Outcome> {
    if (!isRecord(params) || typeof params.name !== 'string') {
      return { error: { code: INVALID_PARAMS, message: 'Invalid params: tools/call needs a tool name' } };
    }
    const { name } = params;
    if (DENIED_TOOLS.has(name)) {
      log(`tools/call ${name}: refused, not exposed over MCP`);
      return { result: toolResult(`${name} is not available over MCP. Cancelling orders and other state changes `
        + 'stay with the human in the Nunchi dashboard.', true) };
    }
    if (!TOOL_DEFINITIONS.some(definition => definition.function.name === name)) {
      log(`tools/call ${JSON.stringify(clip(name))}: unknown tool`);
      return { result: toolResult(`Unknown tool "${clip(name)}". Call tools/list for the available tools.`, true) };
    }
    const startedAt = Date.now();
    try {
      const value = await dispatchTool(backend, name, JSON.stringify(params.arguments ?? {}));
      const text = toJsonText(value);
      log(`tools/call ${name}: ok in ${Date.now() - startedAt} ms`);
      return { result: toolResult(text) };
    } catch (error) {
      // Validation and engine errors carry fixed messages meant for the model. Anything else stays in the log.
      if (error instanceof ToolInputError || error instanceof AgentBackendError) {
        log(`tools/call ${name}: ${error.name}: ${error.message}`);
        return { result: toolResult(error.message, true) };
      }
      log(`tools/call ${name}: unexpected error: ${describeError(error)}`);
      return { result: toolResult('The tool could not complete this request. Check that the Nunchi engine is running '
        + `on ${ENGINE_URL} and try again.`, true) };
    }
  }

  async function respond(method: string, params: unknown): Promise<Outcome> {
    switch (method) {
      case 'initialize': return initialize(params);
      case 'ping': return { result: {} };
      case 'tools/list': return { result: { tools: listMcpTools() } };
      case 'tools/call': return callTool(params);
      default: return { error: { code: METHOD_NOT_FOUND, message: `Method not found: ${clip(method)}` } };
    }
  }

  async function handleMessage(message: unknown): Promise<RpcResponse | undefined> {
    if (!isRecord(message)) return failure(null, INVALID_REQUEST, 'Invalid Request');
    const id = isRequestId(message.id) ? message.id : null;
    if (message.jsonrpc !== '2.0') return failure(id, INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
    if (typeof message.method !== 'string') {
      // A response to a server request. This server sends none, so there is nothing to match it to.
      if (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) return undefined;
      return failure(id, INVALID_REQUEST, 'Invalid Request: method must be a string');
    }
    // A notification (no id) gets no response, and no tool runs for one.
    if (!Object.hasOwn(message, 'id')) return undefined;
    if (id === null) return failure(null, INVALID_REQUEST, 'Invalid Request: id must be a string or a number');
    try {
      const outcome = await respond(message.method, message.params);
      return 'error' in outcome ? { jsonrpc: '2.0', id, error: outcome.error } : { jsonrpc: '2.0', id, result: outcome.result };
    } catch (error) {
      log(`${clip(message.method)}: internal error: ${describeError(error)}`);
      return failure(id, INTERNAL_ERROR, 'Internal error');
    }
  }

  async function handleLine(line: string): Promise<RpcResponse | RpcResponse[] | undefined> {
    const text = line.trim();
    if (!text) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      log('parse error: a line on stdin is not valid JSON');
      return failure(null, PARSE_ERROR, 'Parse error');
    }
    if (!Array.isArray(parsed)) return handleMessage(parsed);
    if (parsed.length === 0) return failure(null, INVALID_REQUEST, 'Invalid Request: empty batch');
    const responses: RpcResponse[] = [];
    for (const message of parsed) {
      const response = await handleMessage(message);
      if (response) responses.push(response);
    }
    return responses.length ? responses : undefined;
  }

  const lines = createInterface({ input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  let writable = true;

  output.on('error', (error: Error) => {
    // The client closed its end of stdout. Stop reading; nobody is left to answer.
    if (!writable) return;
    writable = false;
    log(`output closed: ${error.message}`);
    lines.close();
  });

  lines.on('line', (line: string) => {
    const task = (async () => {
      try {
        const response = await handleLine(line);
        if (response !== undefined && writable) output.write(`${JSON.stringify(response)}\n`);
      } catch (error) {
        log(`unexpected error: ${describeError(error)}`);
      }
    })();
    pending.add(task);
    void task.then(() => pending.delete(task));
  });

  const closed = new Promise<void>(resolve => lines.once('close', resolve)).then(async () => {
    while (pending.size > 0) await Promise.all(pending);
  });

  return { closed, close: () => lines.close() };
}

if (import.meta.main) {
  const server = createMcpServer({ backend: new HttpAgentBackend({ draftSource: 'mcp' }), input: process.stdin, output: process.stdout });
  logToStderr(`Nunchi MCP server ${SERVER_INFO.version} ready on stdio. Engine API: ${ENGINE_URL}`);
  const untranslated = listMcpTools().filter(tool => !ENGLISH_DESCRIPTIONS.has(tool.name)).map(tool => tool.name);
  if (untranslated.length) logToStderr(`No English description yet, so these keep the original: ${untranslated.join(', ')}`);
  await server.closed;
}
