import { readQuotes } from "../chain/pools.ts";
import type { BlockTag, RpcClient } from "../chain/rpc.ts";
import type { Asset } from "../config.ts";
import { REPLAY_LIQUIDITY, REPLAY_SWAP_FEE_BPS } from "./config.ts";
import type { Side } from "./types.ts";

export interface QuoteProvider {
  quoteBuy(asset: Asset, usdtRaw: bigint): Promise<bigint>;
  quoteSell(asset: Asset, assetRaw: bigint): Promise<bigint>;
}

export function createLiveQuoteProvider(rpc: RpcClient, block: BlockTag, signal?: AbortSignal): QuoteProvider {
  async function quote(asset: Asset, side: Side, amountInRaw: bigint): Promise<bigint> {
    const [reading] = await readQuotes(rpc, block, [{ asset, side, amountInRaw }], signal);
    if (reading.quote === null) throw new Error(reading.error);
    return reading.quote.amountOutRaw;
  }

  return {
    quoteBuy: (asset, amount) => quote(asset, "buy", amount),
    quoteSell: (asset, amount) => quote(asset, "sell", amount),
  };
}

export interface ReplayPoolState {
  readonly sqrtPriceX96: bigint;
  readonly liquidity?: bigint;
}

export function replayQuote(side: Side, amountInRaw: bigint, sqrtPriceX96: bigint, liquidity: bigint): bigint {
  if (amountInRaw <= 0n || sqrtPriceX96 <= 0n || liquidity <= 0n) {
    throw new RangeError("Replay input, square-root price and liquidity must be positive");
  }

  const sqrtP = Number(sqrtPriceX96) / 2 ** 96;
  const activeLiquidity = Number(liquidity);
  // Uniswap floors the fee-adjusted input in base units before moving the price.
  const netInput = Number(amountInRaw * BigInt(10_000 - REPLAY_SWAP_FEE_BPS) / 10_000n);
  if (![sqrtP, activeLiquidity, netInput].every(Number.isFinite)) {
    throw new RangeError("Replay quote inputs exceed floating-point range");
  }

  const sqrtAfter = side === "buy"
    ? sqrtP + netInput / activeLiquidity
    : sqrtP / (1 + netInput * sqrtP / activeLiquidity);
  // These are the one-tick output formulas factored to avoid subtracting nearly equal prices.
  const output = side === "buy" ? netInput / sqrtP / sqrtAfter : netInput * sqrtP * sqrtAfter;
  if (!Number.isFinite(output)) throw new RangeError("Replay quote output exceeds floating-point range");
  return BigInt(Math.floor(output));
}

export function createReplayQuoteProvider(states: Readonly<Partial<Record<Asset, ReplayPoolState>>>): QuoteProvider {
  function quote(asset: Asset, side: Side, amountInRaw: bigint): bigint {
    const state = states[asset];
    if (!state) throw new Error(`Missing replay pool state for ${asset}`);
    return replayQuote(side, amountInRaw, state.sqrtPriceX96, state.liquidity ?? REPLAY_LIQUIDITY[asset]);
  }

  return {
    quoteBuy: async (asset, amount) => quote(asset, "buy", amount),
    quoteSell: async (asset, amount) => quote(asset, "sell", amount),
  };
}
