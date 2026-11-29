// What-if study: would resting part of a smart order in the pool, as a range order, beat waiting?
//
// It reuses the replay's data, usable segments, order grid, quote model and taker decision code. The
// hybrid policy adds one thing. When the taker rule says "wait", the unfilled input rests in the pool
// as a single-sided position one tick spacing wide, priced off the exchange reference. If the pool
// trades through that range before the next sample, that part fills as a maker: it pays no swap fee
// and no price impact, and it earns the 0.3% fee on the flow it absorbed. Nothing here trades.
import { ASSETS, POOLS } from "../config.ts";
import type { Asset } from "../config.ts";
import { assetAmountAtPrice, clipNotionalUsdt, edgeBps, effectivePrice, usdtToRaw } from "../orders/amounts.ts";
import { REPLAY_DEFAULTS, REPLAY_LIQUIDITY, REPLAY_SWAP_FEE_BPS, SMART_ORDER_DEFAULTS } from "../orders/config.ts";
import { applyDecision, applyFill, createSmartOrder, decide } from "../orders/decide.ts";
import { createReplayQuoteProvider, replayQuote } from "../orders/quotes.ts";
import type { DecisionContext, OrderSide } from "../orders/types.ts";
import { loadResearchDataset, researchDataDir, usableSegments } from "./data.ts";
import type { HistoricalSample } from "./data.ts";
import { HOUR_MS } from "./simulate.ts";

const Q96 = 2 ** 96;
const FEE = REPLAY_SWAP_FEE_BPS / 10_000;
/** Tick spacing of the 0.3% pools. One spacing is about 0.6% of price. */
export const TICK_SPACING = 60;
/** Per-transaction cost in USDT at about 500 gwei and HSK near 0.08. The swap figure is the one FINDINGS uses; the other two are estimates. */
export const GAS_USDT = { swap: 0.008, openRange: 0.014, closeRange: 0.010 } as const;
const MIN_RESTING_USDT = 5;
const HISTORICAL_CONTEXT: DecisionContext = {
  enginePaused: false, contractPaused: false, risk: { allowed: true, reasons: [] }, operatorGasOk: true,
};
// The settings of the published smart-order replay: --worst-bps -1000 --force-at-deadline.
const ORDER = {
  everyMs: REPLAY_DEFAULTS.everyHours * HOUR_MS, horizonMs: SMART_ORDER_DEFAULTS.durationMs,
  targetEdgeBps: SMART_ORDER_DEFAULTS.targetEdgeBps, worstEdgeBps: -1000,
  urgencyStartFraction: SMART_ORDER_DEFAULTS.urgencyStartFraction, forceCompleteAtDeadline: true,
} as const;

/**
 * How a range fills between two consecutive samples.
 * - volume: the historical move is a fixed net volume. Our liquidity absorbs part of it, so the pool travels less far inside our range.
 * - path: the pool ends where it historically ended, as it would if price-targeting traders moved it.
 */
export type FillModel = "volume" | "path";

export interface RestingPolicy {
  /**
   * The limit price relative to the exchange reference, in the order's favour: a sell never fills below
   * reference × (1 + offset), a buy never above reference × (1 − offset). The range starts at the first
   * tick-spacing boundary on the far side of that limit, so it lies up to one spacing beyond it.
   */
  offsetBps: number;
  model: FillModel;
  /** Tick spacings the limit may drift in the order's favour before the range is moved. An adverse drift always moves it. */
  lazySpacings: number;
}

export interface RestingRange {
  lower: number;
  upper: number;
  sqrtLower: number;
  sqrtUpper: number;
  liquidity: number;
  amountRaw: bigint;
}

type Priced = Pick<HistoricalSample, "sqrtPriceX96">;
type Quoted = Pick<HistoricalSample, "asset" | "sqrtPriceX96" | "refMid">;

const sqrtOf = (sample: Priced) => Number(sample.sqrtPriceX96) / Q96;
const exactTickOfSqrt = (sqrt: number) => Math.log(sqrt * sqrt) / Math.log(1.0001);
const tickOfSqrt = (sqrt: number) => Math.floor(exactTickOfSqrt(sqrt));
const sqrtOfTick = (tick: number) => 1.0001 ** (tick / 2);
// Data recorded before the extended backfill has no liquidity column. The replay falls back the same way.
const liquidityOf = (sample: Pick<HistoricalSample, "asset" | "liquidity">) => sample.liquidity ?? REPLAY_LIQUIDITY[sample.asset];

/** Where the unfilled input rests: sells above the pool price as asset only, buys below it as USDT only. */
export function restingRange(side: OrderSide, sample: Quoted, amountRaw: bigint, offsetBps: number): RestingRange {
  const tick = tickOfSqrt(sqrtOf(sample));
  const limit = sample.refMid! * (side === "sell" ? 1 + offsetBps / 10_000 : 1 - offsetBps / 10_000);
  // The limit keeps the fraction of its tick: floored first, a sell range could start just below the limit.
  const limitTick = exactTickOfSqrt(Math.sqrt(limit / 10 ** (POOLS[sample.asset].token0.decimals - 6)));
  const lower = side === "sell"
    ? Math.ceil(Math.max(limitTick, tick + 1) / TICK_SPACING) * TICK_SPACING
    : Math.floor(Math.min(limitTick, tick) / TICK_SPACING) * TICK_SPACING - TICK_SPACING;
  const sqrtLower = sqrtOfTick(lower), sqrtUpper = sqrtOfTick(lower + TICK_SPACING);
  const liquidity = side === "sell"
    ? Number(amountRaw) * sqrtLower * sqrtUpper / (sqrtUpper - sqrtLower)
    : Number(amountRaw) / (sqrtUpper - sqrtLower);
  return { lower, upper: lower + TICK_SPACING, sqrtLower, sqrtUpper, liquidity, amountRaw };
}

/**
 * Input consumed and output received, fee income included, when the pool moved from one sample to the next.
 * `full` means the pool went through the whole range, which converts exactly the amount placed.
 */
export function restingFill(
  side: OrderSide, range: RestingRange, previous: Priced, current: Priced, poolLiquidity: number, model: FillModel,
): { inRaw: number; outRaw: number; full: boolean } | null {
  const before = sqrtOf(previous), after = sqrtOf(current);
  const { sqrtLower, sqrtUpper, liquidity } = range;
  if (side === "sell") {
    if (after <= sqrtLower) return null;
    let reached = Math.min(after, sqrtUpper);
    if (model === "volume") {
      // USDT that entered the pool, less what the pool needed to reach our range.
      const left = poolLiquidity * (after - before) - poolLiquidity * Math.max(0, sqrtLower - before);
      if (left <= 0) return null;
      reached = sqrtLower + Math.min(left / (poolLiquidity + liquidity), sqrtUpper - sqrtLower);
    }
    return { inRaw: liquidity * (1 / sqrtLower - 1 / reached), outRaw: liquidity * (reached - sqrtLower) / (1 - FEE), full: reached >= sqrtUpper };
  }
  if (after >= sqrtUpper) return null;
  let reached = Math.max(after, sqrtLower);
  if (model === "volume") {
    const left = poolLiquidity * (1 / after - 1 / before) - poolLiquidity * Math.max(0, 1 / sqrtUpper - 1 / before);
    if (left <= 0) return null;
    reached = 1 / (1 / sqrtUpper + Math.min(left / (poolLiquidity + liquidity), 1 / sqrtLower - 1 / sqrtUpper));
  }
  return { inRaw: liquidity * (sqrtUpper - reached), outRaw: liquidity * (1 / reached - 1 / sqrtUpper) / (1 - FEE), full: reached <= sqrtLower };
}

type Segment = readonly HistoricalSample[];

/** One order through its window. A null policy is the published taker-only replay. */
async function simulateOrder(window: Segment, side: OrderSide, sizeUsdt: number, policy: RestingPolicy | null) {
  const arrival = window[0];
  const { asset, timestampMs } = arrival;
  const amountInRaw = side === "buy" ? usdtToRaw(sizeUsdt) : assetAmountAtPrice(asset, usdtToRaw(sizeUsdt), arrival.poolMid);
  if (amountInRaw === 0n) return null;
  const deadlineMs = timestampMs + ORDER.horizonMs;
  let order = createSmartOrder({
    id: `${asset}-${side}-${timestampMs}`, asset, side, amountInRaw, createdAtMs: timestampMs, deadlineMs,
    targetEdgeBps: ORDER.targetEdgeBps, worstEdgeBps: ORDER.worstEdgeBps,
    urgencyStartFraction: ORDER.urgencyStartFraction, forceCompleteAtDeadline: ORDER.forceCompleteAtDeadline,
  });
  let resting: RestingRange | null = null;
  let opened = 0, closed = 0, swaps = 0, restingInRaw = 0n, edgeSeenWeight = 0, edgeRestingWeight = 0;
  let lastClip = { inRaw: 0n, outRaw: 0n };

  for (const [index, sample] of window.entries()) {
    if (resting && policy && index > 0) {
      const previous = window[index - 1];
      const fill = restingFill(side, resting, previous, sample, Number(liquidityOf(previous)), policy.model);
      const remaining = order.amountInRaw - order.filledInRaw;
      const inRaw = fill?.full ? remaining : BigInt(Math.floor(fill?.inRaw ?? 0));
      const outRaw = BigInt(Math.floor(fill?.outRaw ?? 0));
      const price = effectivePrice(asset, side, inRaw, outRaw);
      // Two readings of the same fill: against the reference when the order was left resting, and against
      // the reference at the sample where the fill is seen. The data cannot say when in between it happened.
      const seenEdge = edgeBps(side, price, sample.refMid);
      const restingEdge = edgeBps(side, price, previous.refMid);
      if (fill && inRaw > 0n && inRaw <= remaining && price !== null && seenEdge !== null && restingEdge !== null) {
        order = applyFill(order, {
          orderId: order.id, timestampMs: sample.timestampMs, block: sample.block,
          amountInRaw: inRaw, amountOutRaw: outRaw, effectivePrice: price, edgeBps: seenEdge, refPriceAtDecision: sample.refMid!,
        });
        restingInRaw += inRaw;
        edgeSeenWeight += seenEdge * Number(inRaw);
        edgeRestingWeight += restingEdge * Number(inRaw);
        resting = null; // The position is withdrawn after any fill, whole or partial.
        closed++;
        // The pool the model left behind is not the recorded one, and the fill may be seconds old.
        // Nothing else happens at this sample; the next one starts from recorded history again.
        if (order.status === "active") continue;
      }
    }
    if (order.status !== "active") break;

    const decision = await decide(order, sample, createReplayQuoteProvider({ [asset]: sample }), HISTORICAL_CONTEXT);
    order = applyDecision(order, decision);
    if (decision.action === "trade") {
      if (resting) { resting = null; closed++; }
      order = applyFill(order, {
        orderId: order.id, timestampMs: sample.timestampMs, block: sample.block,
        amountInRaw: decision.amountInRaw, amountOutRaw: decision.expectedOutRaw,
        effectivePrice: effectivePrice(asset, side, decision.amountInRaw, decision.expectedOutRaw)!,
        edgeBps: decision.edgeBps!, refPriceAtDecision: sample.refMid!,
      });
      swaps++;
      if (index === window.length - 1) lastClip = { inRaw: decision.amountInRaw, outRaw: decision.expectedOutRaw };
    }
    if (order.status !== "active") break;
    // Rest only when the taker rule chose to wait: after a clip it may want to trade again at the next sample.
    if (!policy || decision.action !== "wait" || sample.timestampMs >= deadlineMs || sample.refMid === null) continue;

    const remaining = order.amountInRaw - order.filledInRaw;
    if (clipNotionalUsdt(asset, side, remaining, sample.poolMid) < MIN_RESTING_USDT) {
      if (resting) { resting = null; closed++; }
      continue;
    }
    const wanted = restingRange(side, sample, remaining, policy.offsetBps);
    if (resting && resting.amountRaw === remaining) {
      // Positive drift: the old range is now priced worse for us than the limit. Negative: better, merely less likely to fill.
      const drift = (side === "sell" ? wanted.lower - resting.lower : resting.lower - wanted.lower) / TICK_SPACING;
      if (drift === 0 || (drift < 0 && -drift < policy.lazySpacings)) continue;
    }
    if (resting) closed++;
    resting = wanted;
    opened++;
  }
  if (resting) closed++;

  // Money outcome: whatever is still unfilled is swapped at the last sample of the window, whatever the price.
  // A clip that traded at that sample has already moved the pool, so the leftover is priced as the rest of one swap.
  const last = window[window.length - 1];
  const leftover = order.amountInRaw - order.filledInRaw;
  const leftoverOut = leftover > 0n
    ? replayQuote(side, lastClip.inRaw + leftover, last.sqrtPriceX96, liquidityOf(last)) - lastClip.outRaw
    : 0n;
  const immediateOut = replayQuote(side, amountInRaw, arrival.sqrtPriceX96, liquidityOf(arrival));
  let weighted = 0, weight = 0;
  for (const fill of order.fills) {
    weighted += fill.edgeBps * Number(fill.amountInRaw);
    weight += Number(fill.amountInRaw);
  }
  // An immediate swap pays for one swap too, so only the gas beyond that counts against the policy.
  const actionGasUsdt = swaps * GAS_USDT.swap + opened * GAS_USDT.openRange + closed * GAS_USDT.closeRange;
  const toBps = (usdt: number) => usdt / sizeUsdt * 10_000;
  return {
    edgeBps: weight ? weighted / weight : null,
    immediateEdgeBps: edgeBps(side, effectivePrice(asset, side, amountInRaw, immediateOut), arrival.refMid),
    extraGasBps: toBps(actionGasUsdt - GAS_USDT.swap),
    moneyAfterGasBps: (Number(order.filledOutRaw + leftoverOut) / Number(immediateOut) - 1) * 10_000
      - toBps(actionGasUsdt + (leftover > 0n ? GAS_USDT.swap : 0) - GAS_USDT.swap),
    restingShare: Number(restingInRaw) / Number(amountInRaw),
    restingInput: Number(restingInRaw), edgeSeenWeight, edgeRestingWeight, opened,
  };
}

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

export interface RestingReplaySummary {
  asset: Asset;
  side: OrderSide;
  policy: RestingPolicy | null;
  orders: number;
  /** Orders with at least one fill. The edge columns and the gas beside them cover these orders only. */
  pairedOrders: number;
  meanEdgeBps: number | null;
  immediateMeanEdgeBps: number | null;
  meanImprovementBps: number | null;
  medianImprovementBps: number | null;
  /** Gas of the policy's own transactions beyond the one swap an immediate order pays. */
  extraGasBps: number | null;
  improvementAfterGasBps: number | null;
  /** Total output against an immediate swap, any leftover swapped at the end of the window, after extra gas. All orders. */
  moneyAfterGasBps: number | null;
  restingSharePct: number | null;
  /** Edge of the resting fills against the reference at the sample where they are seen. */
  restingFillEdgeBps: number | null;
  /** The same fills against the reference one sample earlier, when the order was left resting. */
  restingFillEdgeWhenRestingBps: number | null;
  rangesOpenedPerOrder: number | null;
}

/** The published order grid, with or without resting. Paired statistics use orders that have both edges, as the replay does. */
export async function replayRestingOrders(
  asset: Asset, side: OrderSide, segments: readonly Segment[], sizeUsdt: number, policy: RestingPolicy | null,
): Promise<RestingReplaySummary> {
  const results: NonNullable<Awaited<ReturnType<typeof simulateOrder>>>[] = [];
  for (const samples of segments) {
    const first = samples[0]?.timestampMs ?? 0, lastMs = samples.at(-1)?.timestampMs ?? 0;
    let nextStartMs = first;
    for (const [index, sample] of samples.entries()) {
      if (sample.timestampMs < nextStartMs) continue;
      const deadlineMs = sample.timestampMs + ORDER.horizonMs;
      if (deadlineMs > lastMs) break;
      nextStartMs = first + (Math.floor((sample.timestampMs - first) / ORDER.everyMs) + 1) * ORDER.everyMs;
      let end = index + 1;
      while (samples[end].timestampMs < deadlineMs) end++;
      const result = await simulateOrder(samples.slice(index, end + 1), side, sizeUsdt, policy);
      if (result) results.push(result);
    }
  }
  const paired = results.filter(result => result.edgeBps !== null && result.immediateEdgeBps !== null);
  const improvements = paired.map(result => result.edgeBps! - result.immediateEdgeBps!);
  const restingInput = results.reduce((sum, result) => sum + result.restingInput, 0);
  const weighted = (pick: (result: (typeof results)[number]) => number) =>
    restingInput ? results.reduce((sum, result) => sum + pick(result), 0) / restingInput : null;
  return {
    asset, side, policy, orders: results.length, pairedOrders: paired.length,
    meanEdgeBps: mean(paired.map(result => result.edgeBps!)),
    immediateMeanEdgeBps: mean(paired.map(result => result.immediateEdgeBps!)),
    meanImprovementBps: mean(improvements), medianImprovementBps: median(improvements),
    extraGasBps: mean(paired.map(result => result.extraGasBps)),
    improvementAfterGasBps: mean(paired.map((result, index) => improvements[index] - result.extraGasBps)),
    moneyAfterGasBps: mean(results.map(result => result.moneyAfterGasBps)),
    restingSharePct: policy ? mean(results.map(result => result.restingShare * 100)) : null,
    restingFillEdgeBps: weighted(result => result.edgeSeenWeight),
    restingFillEdgeWhenRestingBps: weighted(result => result.edgeRestingWeight),
    rangesOpenedPerOrder: policy ? mean(results.map(result => result.opened)) : null,
  };
}

const USAGE = `node src/replay/resting.ts [--asset WETH|WBTC|WHSK|all] [--size-usdt 100] [--offset-bps -60]
  [--models volume,path] [--lazy-spacings 3] [--data-dir PATH] [--json]`;

function parseArgs(args: readonly string[]) {
  const json = args.includes("--json");
  const rest = args.filter(arg => arg !== "--json");
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    if (!["--asset", "--size-usdt", "--offset-bps", "--models", "--lazy-spacings", "--data-dir"].includes(rest[index]) ||
        rest[index + 1] === undefined) throw new Error(`Unknown or incomplete option ${rest[index]}`);
    values.set(rest[index], rest[index + 1]);
  }
  const asset = values.get("--asset") ?? "all";
  const assets = asset === "all" ? ASSETS : ASSETS.filter(candidate => candidate === asset);
  const numbers = (name: string, fallback: string) => (values.get(name) ?? fallback).split(",").map(Number);
  const models = (values.get("--models") ?? "volume,path").split(",") as FillModel[];
  const [sizeUsdt] = numbers("--size-usdt", String(REPLAY_DEFAULTS.sizeUsdt));
  const [lazySpacings] = numbers("--lazy-spacings", "3");
  const offsets = numbers("--offset-bps", "-60");
  if (!assets.length || !(sizeUsdt > 0) || !(lazySpacings >= 1) || offsets.some(Number.isNaN) ||
      models.some(model => model !== "volume" && model !== "path")) throw new Error("Invalid option value");
  return { assets, sizeUsdt, lazySpacings, offsets, models, json, dataDir: researchDataDir(values.get("--data-dir")) };
}

const cell = (value: number | null, digits = 1) => value === null ? "—" : value.toFixed(digits);

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { samples } = await loadResearchDataset(options.dataDir, options.assets);
  const policies: (RestingPolicy | null)[] = [null, ...options.offsets.flatMap(offsetBps =>
    options.models.map(model => ({ offsetBps, model, lazySpacings: options.lazySpacings })))];
  const rows: RestingReplaySummary[] = [];
  for (const asset of options.assets) {
    // The legacy 15-day file has no liquidity column, so every sample is usable and the replay's constants stand in.
    const segments = usableSegments(samples[asset]);
    for (const side of ["buy", "sell"] as const) {
      for (const policy of policies) rows.push(await replayRestingOrders(asset, side, segments, options.sizeUsdt, policy));
    }
  }
  if (options.json) return console.log(JSON.stringify({ sizeUsdt: options.sizeUsdt, rows }, null, 2));
  console.log([
    "# Resting-order what-if",
    "",
    `Orders of ${options.sizeUsdt} USDT every ${ORDER.everyMs / HOUR_MS} h with a ${ORDER.horizonMs / HOUR_MS} h horizon, the taker rule of the published replay (target ${ORDER.targetEdgeBps} bps relaxing to ${ORDER.worstEdgeBps} bps, one attempt at the deadline).`,
    "",
    "| Asset | Side | Policy | Orders (with a fill) | Edge (bps) | Improvement, mean / median (bps) | Extra gas (bps) | Improvement after gas (bps) | Money after gas (bps) | Resting share (%) | Resting-fill edge, when resting / when seen (bps) | Ranges opened per order |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(row => {
      const label = row.policy ? `rest ${row.policy.offsetBps >= 0 ? "+" : ""}${row.policy.offsetBps} bps, ${row.policy.model}` : "taker only";
      return `| ${row.asset} | ${row.side} | ${label} | ${row.orders} (${row.pairedOrders}) | ${cell(row.meanEdgeBps)} | ${cell(row.meanImprovementBps)} / ${cell(row.medianImprovementBps)} | ${cell(row.extraGasBps)} | ${cell(row.improvementAfterGasBps)} | ${cell(row.moneyAfterGasBps)} | ${cell(row.restingSharePct)} | ${cell(row.restingFillEdgeWhenRestingBps)} / ${cell(row.restingFillEdgeBps)} | ${cell(row.rangesOpenedPerOrder, 2)} |`;
    }),
    "",
    "- Improvement is the mean edge minus the immediate-swap edge, over the orders that had a fill. Extra gas is the policy's own transactions beyond the one swap an immediate order pays, over the same orders.",
    "- Money compares total output with an immediate swap at arrival over all orders, with any leftover swapped at the end of the window, after extra gas.",
    "- A resting range is one tick spacing wide, starts at the first spacing boundary beyond its limit price, opens only when the taker rule waits and is withdrawn after any fill.",
    "- A resting fill is priced twice: against the reference when the order was left resting, and against the reference at the sample where the fill is seen. The data cannot place the fill between the two.",
    "- volume treats each historical pool move as a fixed net volume that our liquidity partly absorbs. path lets the pool end where it historically ended.",
    `- Gas assumes ${GAS_USDT.swap} USDT per swap, ${GAS_USDT.openRange} to open a range and ${GAS_USDT.closeRange} to close one.`,
    "- Ten-minute samples hide fills that reverse within a sample and cannot re-quote faster than that. The live engine would re-quote more often and pay more gas for it.",
  ].join("\n"));
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    console.error(USAGE);
    process.exitCode = 1;
  });
}
