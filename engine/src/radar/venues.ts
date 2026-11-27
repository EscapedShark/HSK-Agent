// Reads WHSK/USDT quotes on the HSKSwap main pool and the three small WHSK/USDT venues.
// Everything a scan needs goes into one pinned-block eth_call batch (the RpcClient splits it
// into chunks of at most 40 calls and sends the chunks in parallel). Results are JSON-safe:
// raw token amounts are decimal strings, never bigint.
import { POOLS, QUOTER_V2, USDT } from "../config.ts";
import { SELECTORS, decodeAddress, decodeUint, decodeWords, encodeAddress, encodeUint } from "../chain/abi.ts";
import { poolMidPrice } from "../chain/pools.ts";
import { ethCall } from "../chain/rpc.ts";
import type { BlockTag, RpcCall, RpcClient, RpcResult } from "../chain/rpc.ts";

/** Canonical WHSK, token0 of the main WHSK/USDT pool. Always match tokens by address. */
export const WHSK = { address: POOLS.WHSK.token0.address, decimals: POOLS.WHSK.token0.decimals };
export const DEFAULT_SIZES_USDT: readonly number[] = [20, 50, 100];
/** Neutral trader address for DODO queries; DODO's fee-rate model gives it the default maintainer fee. */
export const DEFAULT_DODO_TRADER = "0x000000000000000000000000000000000000dEaD";

/** Four-byte selectors; test/radar/venues.test.ts checks each against viem's toFunctionSelector. */
export const VENUE_SELECTORS = {
  slot0: SELECTORS.slot0,
  quoteExactInputSingle: SELECTORS.quoteExactInputSingle,
  token0: "0x0dfe1681",
  token1: "0xd21220a7",
  balanceOf: "0x70a08231",
  getReserves: "0x0902f1ac",
  stable: "0x22be3de1",
  getAmountOut: "0xf140a35a",
  baseToken: "0x4a248d2a",
  quoteToken: "0xd4b97046",
  getMidPrice: "0xee27c689",
  getVaultReserve: "0x36223ce9",
  getUserFeeRate: "0x44096609",
  querySellBase: "0x79a04876",
  querySellQuote: "0x66410a21",
} as const;

export type VenueId = "hskswap" | "dodo" | "woof" | "hyperindex";
export type VenueKind = "uniswap-v3" | "dodo-dvm" | "solidly-volatile" | "uniswap-v2";
export type Side = "buy" | "sell";
/** Price used to size the sell quotes: the exchange reference, or the HSKSwap mid when no reference was given. */
export type SizingSource = "reference" | "hskswap-mid";

export interface VenueConfig {
  id: VenueId;
  name: string;
  kind: VenueKind;
  /** Pool or pair address. Every venue must have WHSK as token0/base and USDT as token1/quote. */
  address: string;
  /** Total swap fee in bps. The quotes already include it; DODO's value is re-read every scan. */
  feeBps: number;
  feeSource: string;
}

export const MAIN_VENUE_ID: VenueId = "hskswap";

// Fees checked on 2026-11-26 against chain state and Blockscout-verified sources:
// - DODO: clone of the verified DVM 0x5580704224CE8090fc685FeeF0E35Fa6f86d8381; _LP_FEE_RATE_ = 0.24% plus a
//   ~0.06% maintainer fee, and querySellBase/querySellQuote return amounts net of both.
// - Woof: verified Solidly-style Pair; its PairFactory 0x40d7C438Cc61D97597284994379166Ad571c27c4 returns
//   getFee(false) = 20 (bps) and getAmountOut deducts it from the input.
// - HyperIndex: the pair is unverified, but its factory() is the verified HyperindexV2Factory
//   0x09ee9ecc6e2b458508e05da7f90e324ae54620d2, whose bundled HyperindexV2Pair charges 3/1000 of the input.
export const VENUES: readonly VenueConfig[] = [
  {
    id: "hskswap",
    name: "HSKSwap V3",
    kind: "uniswap-v3",
    address: POOLS.WHSK.address,
    feeBps: POOLS.WHSK.fee / 100,
    feeSource: "pool fee tier 3000; QuoterV2 outputs include it",
  },
  {
    id: "dodo",
    name: "DODO DVM",
    kind: "dodo-dvm",
    address: "0xc070B6a1386b0f13Caf24168539C2566Bda11E47",
    feeBps: 30,
    feeSource: "LP 0.24% + maintainer ~0.06%, re-read with getUserFeeRate; query outputs are net of both",
  },
  {
    id: "woof",
    name: "WoofSwap vAMM",
    kind: "solidly-volatile",
    address: "0x340bDfC78724B3C4E28385462D9A36d469ad047B",
    feeBps: 20,
    feeSource: "PairFactory getFee(false) = 20 bps; getAmountOut deducts it",
  },
  {
    id: "hyperindex",
    name: "HyperIndex V2",
    kind: "uniswap-v2",
    address: "0xF8365695ccC4FCa53241d7d42BbDc3b2e7d43AE4",
    feeBps: 30,
    feeSource: "verified HyperindexV2Pair source charges 3/1000 of the input",
  },
];

export interface SwapQuote {
  amountInRaw: string;
  amountOutRaw: string;
  /** Human units: USDT in for a buy, WHSK in for a sell. */
  amountIn: number;
  amountOut: number;
  /** USDT paid or received per WHSK, including fee and price impact. */
  price: number | null;
}

export interface VenueSizeQuote {
  sizeUsdt: number;
  /** USDT in (sizeUsdt) → WHSK out. */
  buy: SwapQuote | null;
  /** WHSK in (sizeUsdt / sizingPrice) → USDT out. */
  sell: SwapQuote | null;
  buyError: string | null;
  sellError: string | null;
}

export interface VenueReserves {
  whskRaw: string;
  usdtRaw: string;
  whsk: number;
  usdt: number;
}

export interface VenueReading {
  id: VenueId;
  name: string;
  kind: VenueKind;
  address: string;
  feeBps: number;
  feeSource: string;
  /** True when token0/token1 (or DODO base/quote) were read in this block and are WHSK/USDT. */
  verified: boolean;
  /** Fee-free mid in USDT per WHSK: slot0 (V3), getMidPrice (DODO), reserves (Solidly, V2). */
  mid: number | null;
  /** Pool token balances (V3) or pair/vault reserves (others). */
  reserves: VenueReserves | null;
  /** reserves.whsk × sizingPrice + reserves.usdt. */
  depthUsd: number | null;
  quotes: VenueSizeQuote[];
  errors: string[];
}

export interface VenueSnapshot {
  block: number;
  /** Exchange reference given by the caller, or null. */
  referencePrice: number | null;
  sizingPrice: number;
  sizingSource: SizingSource;
  sizesUsdt: number[];
  venues: VenueReading[];
}

export type VenueRpc = Pick<RpcClient, "batch" | "call" | "getBlockNumber">;

export interface ReadVenueOptions {
  sizesUsdt?: readonly number[];
  /** Exchange WHSK price in USDT. Sizes the sell quotes; without it the HSKSwap mid is used. */
  referencePrice?: number | null;
  /** Pin every call to this block; read eth_blockNumber when omitted. */
  block?: BlockTag;
  signal?: AbortSignal;
  dodoTrader?: string;
  venues?: readonly VenueConfig[];
}

export interface SellLegRequest {
  venue: VenueId;
  whskInRaw: string;
}

export interface SellLegQuote extends SellLegRequest {
  usdtOutRaw: string | null;
  error: string | null;
}

export interface QuoterOutput {
  amountOut: bigint;
  sqrtPriceX96After: bigint;
  initializedTicksCrossed: bigint;
  gasEstimate: bigint;
}

export interface DodoQueryOutput {
  /** Amount the trader receives, already net of the LP and maintainer fees. */
  amountOut: bigint;
  mtFee: bigint;
}

export interface PairReserves {
  reserve0: bigint;
  reserve1: bigint;
  blockTimestampLast: bigint;
}

interface SizeInput {
  sizeUsdt: number;
  usdtRaw: bigint;
  whskRaw: bigint;
}

interface VenueState {
  verified: boolean;
  mid: number | null;
  whskRaw: bigint | null;
  usdtRaw: bigint | null;
  feeBps: number;
  errors: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resultOf(response: RpcResult | undefined): unknown {
  if (!response) throw new Error("missing RPC response");
  if (!response.ok) throw response.error;
  return response.result;
}

function isPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Scales a non-negative number to an integer with `decimals` places, rounding down. It uses the shortest
 * decimal that round-trips (String(0.08) = "0.08"), so 0.08 scales to exactly 8e16 rather than to the
 * binary expansion 0.08000000000000000166….
 */
export function toRaw(value: number, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) throw new RangeError("Invalid decimals");
  const match = Number.isFinite(value) && value >= 0 ? /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value)) : null;
  if (!match) throw new RangeError(`Cannot scale ${value}`);
  const [, whole, fraction = "", exponent = "0"] = match;
  const shift = Number(exponent) - fraction.length + decimals;
  const digits = BigInt(whole + fraction);
  return shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);
}

export function fromRaw(raw: bigint, decimals: number): number {
  return Number(raw) / 10 ** decimals;
}

/** WHSK amount worth `usdtRaw` at `priceUsdtPerWhsk`, rounded down. */
export function whskForUsdt(usdtRaw: bigint, priceUsdtPerWhsk: number): bigint {
  if (!isPositive(priceUsdtPerWhsk)) throw new RangeError("Sizing price must be positive");
  const priceE18 = toRaw(priceUsdtPerWhsk, 18);
  if (priceE18 === 0n) throw new RangeError("Sizing price rounds to zero");
  return usdtRaw * 10n ** BigInt(WHSK.decimals + 18 - USDT.decimals) / priceE18;
}

/** Uniswap-V2 output for an exact input; feeBps = 30 is identical to the 997/1000 formula. */
export function v2AmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps = 30): bigint {
  if (amountIn <= 0n) throw new RangeError("Input amount must be positive");
  if (reserveIn <= 0n || reserveOut <= 0n) throw new RangeError("Pair reserves must be positive");
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) throw new RangeError("Fee must be whole bps below 100%");
  const amountInWithFee = amountIn * BigInt(10_000 - feeBps);
  return amountInWithFee * reserveOut / (reserveIn * 10_000n + amountInWithFee);
}

export function decodeQuoterOutput(data: unknown): QuoterOutput {
  const [amountOut, sqrtPriceWord, ticksWord, gasEstimate] = decodeWords(data, 4);
  return {
    amountOut,
    sqrtPriceX96After: decodeUint(sqrtPriceWord, 160),
    initializedTicksCrossed: decodeUint(ticksWord, 32),
    gasEstimate,
  };
}

export function decodeDodoQuery(data: unknown): DodoQueryOutput {
  const [amountOut, mtFee] = decodeWords(data, 2);
  return { amountOut, mtFee };
}

export function decodeSolidlyAmountOut(data: unknown): bigint {
  return decodeWords(data, 1)[0];
}

/** getReserves() of a V2 pair (uint112, uint112, uint32) or a Solidly pair (three uint256). */
export function decodeReserves(data: unknown): PairReserves {
  const [reserve0, reserve1, blockTimestampLast] = decodeWords(data, 3);
  return { reserve0, reserve1, blockTimestampLast };
}

function decodeAddressResult(data: unknown): string {
  return decodeAddress(decodeWords(data, 1)[0]);
}

function decodeBoolResult(data: unknown): boolean {
  const [word] = decodeWords(data, 1);
  if (word > 1n) throw new RangeError("Expected an ABI bool");
  return word === 1n;
}

/** DODO getMidPrice() is quote-raw per base-raw scaled by 1e18. */
export function dodoMidPrice(midRaw: bigint): number {
  return Number(midRaw) * 10 ** (WHSK.decimals - USDT.decimals) / 1e18;
}

export function reserveMidPrice(whskRaw: bigint, usdtRaw: bigint): number | null {
  return whskRaw > 0n ? fromRaw(usdtRaw, USDT.decimals) / fromRaw(whskRaw, WHSK.decimals) : null;
}

function quoterCalldata(tokenIn: string, tokenOut: string, amountIn: bigint, feeTier: number): string {
  return SELECTORS.quoteExactInputSingle + encodeAddress(tokenIn) + encodeAddress(tokenOut) +
    encodeUint(amountIn) + encodeUint(BigInt(feeTier), 24) + encodeUint(0n, 160);
}

type SwapVenue = Pick<VenueConfig, "kind" | "address" | "feeBps">;

/** The eth_call that quotes one swap, or null for V2 pairs, which are quoted from reserves. */
function swapCall(venue: SwapVenue, side: Side, amountIn: bigint, block: BlockTag, trader: string): RpcCall | null {
  switch (venue.kind) {
    case "uniswap-v3": {
      const [tokenIn, tokenOut] = side === "buy" ? [USDT.address, WHSK.address] : [WHSK.address, USDT.address];
      return ethCall(QUOTER_V2, quoterCalldata(tokenIn, tokenOut, amountIn, Math.round(venue.feeBps * 100)), block);
    }
    case "dodo-dvm": {
      const selector = side === "buy" ? VENUE_SELECTORS.querySellQuote : VENUE_SELECTORS.querySellBase;
      return ethCall(venue.address, selector + encodeAddress(trader) + encodeUint(amountIn), block);
    }
    case "solidly-volatile": {
      const tokenIn = side === "buy" ? USDT.address : WHSK.address;
      return ethCall(venue.address, VENUE_SELECTORS.getAmountOut + encodeUint(amountIn) + encodeAddress(tokenIn), block);
    }
    case "uniswap-v2":
      return null;
  }
}

function decodeSwapOutput(kind: VenueKind, data: unknown): bigint {
  switch (kind) {
    case "uniswap-v3":
      return decodeQuoterOutput(data).amountOut;
    case "dodo-dvm":
      return decodeDodoQuery(data).amountOut;
    case "solidly-volatile":
      return decodeSolidlyAmountOut(data);
    case "uniswap-v2":
      throw new Error("V2 quotes are computed from reserves");
  }
}

function stateCalls(venue: VenueConfig, block: BlockTag, trader: string): RpcCall[] {
  const at = (data: string, to = venue.address) => ethCall(to, data, block);
  const s = VENUE_SELECTORS;
  switch (venue.kind) {
    case "uniswap-v3":
      return [
        at(s.token0), at(s.token1), at(s.slot0),
        at(s.balanceOf + encodeAddress(venue.address), WHSK.address),
        at(s.balanceOf + encodeAddress(venue.address), USDT.address),
      ];
    case "dodo-dvm":
      return [at(s.baseToken), at(s.quoteToken), at(s.getMidPrice), at(s.getVaultReserve), at(s.getUserFeeRate + encodeAddress(trader))];
    case "solidly-volatile":
      return [at(s.token0), at(s.token1), at(s.stable), at(s.getReserves)];
    case "uniswap-v2":
      return [at(s.token0), at(s.token1), at(s.getReserves)];
  }
}

function readState(venue: VenueConfig, results: readonly RpcResult[]): VenueState {
  const state: VenueState = { verified: false, mid: null, whskRaw: null, usdtRaw: null, feeBps: venue.feeBps, errors: [] };
  const step = (label: string, read: () => void) => {
    try {
      read();
    } catch (error) {
      state.errors.push(`${label}: ${errorMessage(error)}`);
    }
  };
  step(venue.kind === "dodo-dvm" ? "base/quote tokens" : "token0/token1", () => {
    const first = decodeAddressResult(resultOf(results[0]));
    const second = decodeAddressResult(resultOf(results[1]));
    if (!sameAddress(first, WHSK.address) || !sameAddress(second, USDT.address)) {
      throw new Error(`expected WHSK/USDT, found ${first}/${second}`);
    }
    state.verified = true;
  });
  if (!state.verified) return state;

  switch (venue.kind) {
    case "uniswap-v3":
      step("slot0", () => {
        const sqrtPriceX96 = decodeUint(decodeWords(resultOf(results[2]), 7)[0], 160);
        if (sqrtPriceX96 === 0n) throw new RangeError("pool price is zero");
        state.mid = poolMidPrice(sqrtPriceX96, WHSK.decimals);
      });
      step("balanceOf", () => {
        const whskRaw = decodeWords(resultOf(results[3]), 1)[0];
        const usdtRaw = decodeWords(resultOf(results[4]), 1)[0];
        [state.whskRaw, state.usdtRaw] = [whskRaw, usdtRaw];
      });
      break;
    case "dodo-dvm":
      step("getMidPrice", () => {
        state.mid = dodoMidPrice(decodeWords(resultOf(results[2]), 1)[0]);
      });
      step("getVaultReserve", () => {
        const [baseReserve, quoteReserve] = decodeWords(resultOf(results[3]), 2);
        [state.whskRaw, state.usdtRaw] = [baseReserve, quoteReserve];
      });
      step("getUserFeeRate", () => {
        const [lpFeeRate, mtFeeRate] = decodeWords(resultOf(results[4]), 2);
        state.feeBps = Number(lpFeeRate + mtFeeRate) / 1e14;
      });
      break;
    case "solidly-volatile": {
      let stable = true;
      step("stable", () => {
        stable = decodeBoolResult(resultOf(results[2]));
        if (stable) throw new Error("pair uses the stable curve, so a reserve ratio is not its price");
      });
      step("getReserves", () => {
        const { reserve0, reserve1 } = decodeReserves(resultOf(results[3]));
        [state.whskRaw, state.usdtRaw] = [reserve0, reserve1];
        if (!stable) state.mid = reserveMidPrice(reserve0, reserve1);
      });
      break;
    }
    case "uniswap-v2":
      step("getReserves", () => {
        const { reserve0, reserve1 } = decodeReserves(resultOf(results[2]));
        [state.whskRaw, state.usdtRaw] = [reserve0, reserve1];
        state.mid = reserveMidPrice(reserve0, reserve1);
      });
      break;
  }
  return state;
}

function makeQuote(side: Side, amountInRaw: bigint, amountOutRaw: bigint): SwapQuote {
  const [inDecimals, outDecimals] = side === "buy" ? [USDT.decimals, WHSK.decimals] : [WHSK.decimals, USDT.decimals];
  const amountIn = fromRaw(amountInRaw, inDecimals);
  const amountOut = fromRaw(amountOutRaw, outDecimals);
  const [usdt, whsk] = side === "buy" ? [amountIn, amountOut] : [amountOut, amountIn];
  return {
    amountInRaw: amountInRaw.toString(),
    amountOutRaw: amountOutRaw.toString(),
    amountIn,
    amountOut,
    price: whsk > 0 ? usdt / whsk : null,
  };
}

function localV2Output(state: Pick<VenueState, "whskRaw" | "usdtRaw">, side: Side, amountIn: bigint, feeBps: number): bigint {
  if (state.whskRaw === null || state.usdtRaw === null) throw new Error("reserves unavailable");
  return side === "buy"
    ? v2AmountOut(amountIn, state.usdtRaw, state.whskRaw, feeBps)
    : v2AmountOut(amountIn, state.whskRaw, state.usdtRaw, feeBps);
}

function finishVenue(
  venue: VenueConfig,
  sizes: readonly SizeInput[],
  sizingPrice: number,
  results: readonly RpcResult[],
  stateCount: number,
): VenueReading {
  const state = readState(venue, results.slice(0, stateCount));
  const errors = [...state.errors];
  let index = stateCount;
  const quotes = sizes.map((size): VenueSizeQuote => {
    const quote: VenueSizeQuote = { sizeUsdt: size.sizeUsdt, buy: null, sell: null, buyError: null, sellError: null };
    for (const side of ["buy", "sell"] as const) {
      const amountIn = side === "buy" ? size.usdtRaw : size.whskRaw;
      const response = venue.kind === "uniswap-v2" ? undefined : results[index++];
      const fail = (message: string) => {
        if (side === "buy") quote.buyError = message;
        else quote.sellError = message;
      };
      if (!state.verified) {
        fail("venue not verified");
        continue;
      }
      try {
        const amountOut = venue.kind === "uniswap-v2"
          ? localV2Output(state, side, amountIn, state.feeBps)
          : decodeSwapOutput(venue.kind, resultOf(response));
        quote[side] = makeQuote(side, amountIn, amountOut);
      } catch (error) {
        fail(errorMessage(error));
        errors.push(`${side} ${size.sizeUsdt} USDT: ${errorMessage(error)}`);
      }
    }
    return quote;
  });
  const reserves = state.whskRaw !== null && state.usdtRaw !== null
    ? {
      whskRaw: state.whskRaw.toString(),
      usdtRaw: state.usdtRaw.toString(),
      whsk: fromRaw(state.whskRaw, WHSK.decimals),
      usdt: fromRaw(state.usdtRaw, USDT.decimals),
    }
    : null;
  return {
    id: venue.id,
    name: venue.name,
    kind: venue.kind,
    address: venue.address,
    feeBps: state.feeBps,
    feeSource: venue.feeSource,
    verified: state.verified,
    mid: state.mid,
    reserves,
    depthUsd: reserves ? reserves.whsk * sizingPrice + reserves.usdt : null,
    quotes,
    errors,
  };
}

export function normalizeSizes(sizesUsdt: readonly number[]): number[] {
  if (sizesUsdt.length === 0) throw new RangeError("At least one order size is required");
  const sizes = [...new Set(sizesUsdt)];
  for (const size of sizes) {
    if (!isPositive(size) || size > 1e9) throw new RangeError(`Invalid order size: ${size} USDT`);
    if (toRaw(size, USDT.decimals) === 0n) throw new RangeError(`Order size rounds to zero: ${size} USDT`);
  }
  return sizes;
}

export function toBlockTag(block: number): BlockTag {
  if (!Number.isSafeInteger(block) || block < 0) throw new RangeError(`Invalid block number: ${block}`);
  return `0x${block.toString(16)}`;
}

/**
 * Quotes every venue for each size in one batched round at one block: buy = sizeUsdt USDT → WHSK,
 * sell = (sizeUsdt / sizingPrice) WHSK → USDT. A failing venue only fills its own `errors`; this
 * function throws only when the block number (or, without a reference, the HSKSwap mid) cannot be read.
 */
export async function readVenueQuotes(rpc: VenueRpc, options: ReadVenueOptions = {}): Promise<VenueSnapshot> {
  const { signal } = options;
  const venues = options.venues ?? VENUES;
  const trader = options.dodoTrader ?? DEFAULT_DODO_TRADER;
  const sizesUsdt = normalizeSizes(options.sizesUsdt ?? DEFAULT_SIZES_USDT);
  const block = options.block ?? await rpc.getBlockNumber(signal);
  const referencePrice = isPositive(options.referencePrice) ? options.referencePrice : null;

  let sizingPrice: number;
  let sizingSource: SizingSource;
  if (referencePrice !== null) {
    sizingPrice = referencePrice;
    sizingSource = "reference";
  } else {
    const main = venues.find(({ kind }) => kind === "uniswap-v3");
    if (!main) throw new Error("No reference price and no HSKSwap venue to size sells with");
    const sqrtPriceX96 = decodeUint(decodeWords(await rpc.call(ethCall(main.address, SELECTORS.slot0, block), signal), 7)[0], 160);
    if (sqrtPriceX96 === 0n) throw new RangeError("HSKSwap pool price is zero");
    sizingPrice = poolMidPrice(sqrtPriceX96, WHSK.decimals);
    sizingSource = "hskswap-mid";
  }

  const sizes = sizesUsdt.map((sizeUsdt) => {
    const usdtRaw = toRaw(sizeUsdt, USDT.decimals);
    const whskRaw = whskForUsdt(usdtRaw, sizingPrice);
    if (whskRaw === 0n) throw new RangeError(`Sell size rounds to zero for ${sizeUsdt} USDT`);
    return { sizeUsdt, usdtRaw, whskRaw };
  });
  const plans = venues.map((venue) => {
    const state = stateCalls(venue, block, trader);
    const quotes = sizes.flatMap(({ usdtRaw, whskRaw }) => [
      swapCall(venue, "buy", usdtRaw, block, trader),
      swapCall(venue, "sell", whskRaw, block, trader),
    ]).filter((call): call is RpcCall => call !== null);
    return { venue, stateCount: state.length, calls: [...state, ...quotes] };
  });
  const responses = await rpc.batch(plans.flatMap(({ calls }) => calls), signal);
  let offset = 0;
  const readings = plans.map(({ venue, stateCount, calls }) => {
    const slice = responses.slice(offset, offset + calls.length);
    offset += calls.length;
    return finishVenue(venue, sizes, sizingPrice, slice, stateCount);
  });
  return { block: Number(BigInt(block)), referencePrice, sizingPrice, sizingSource, sizesUsdt, venues: readings };
}

/**
 * Quotes exact WHSK → USDT sells (the second leg of each round trip) at the snapshot's block in one
 * batch. V2 sells are computed from the snapshot's reserves. Failures are reported per leg.
 */
export async function readSellLegs(
  rpc: Pick<RpcClient, "batch">,
  snapshot: VenueSnapshot,
  requests: readonly SellLegRequest[],
  options: { signal?: AbortSignal; dodoTrader?: string } = {},
): Promise<SellLegQuote[]> {
  const block = toBlockTag(snapshot.block);
  const trader = options.dodoTrader ?? DEFAULT_DODO_TRADER;
  const readings = new Map(snapshot.venues.map((reading) => [reading.id, reading]));
  const pending = requests.map((request) => {
    const leg: SellLegQuote = { venue: request.venue, whskInRaw: request.whskInRaw, usdtOutRaw: null, error: null };
    try {
      const reading = readings.get(request.venue);
      if (!reading?.verified) throw new Error("venue not verified in this snapshot");
      const amountIn = BigInt(request.whskInRaw);
      if (amountIn <= 0n) throw new RangeError("sell amount must be positive");
      if (reading.kind === "uniswap-v2") {
        const reserves = reading.reserves
          ? { whskRaw: BigInt(reading.reserves.whskRaw), usdtRaw: BigInt(reading.reserves.usdtRaw) }
          : { whskRaw: null, usdtRaw: null };
        leg.usdtOutRaw = localV2Output(reserves, "sell", amountIn, reading.feeBps).toString();
        return { leg, kind: reading.kind, call: null };
      }
      return { leg, kind: reading.kind, call: swapCall(reading, "sell", amountIn, block, trader) };
    } catch (error) {
      leg.error = errorMessage(error);
      return { leg, kind: null, call: null };
    }
  });
  const calls = pending.flatMap(({ call }) => call ? [call] : []);
  const responses = calls.length === 0 ? [] : await rpc.batch(calls, options.signal);
  let index = 0;
  for (const { leg, kind, call } of pending) {
    if (!call || !kind) continue;
    try {
      leg.usdtOutRaw = decodeSwapOutput(kind, resultOf(responses[index++])).toString();
    } catch (error) {
      leg.error = errorMessage(error);
    }
  }
  return pending.map(({ leg }) => leg);
}
