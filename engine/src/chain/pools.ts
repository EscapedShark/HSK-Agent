import { ASSETS, MONITOR_CONFIG, POOLS, QUOTER_V2, USDT } from "../config.ts";
import type { Asset } from "../config.ts";
import { SELECTORS, decodeInt, decodeUint, decodeWords, encodeAddress, encodeUint } from "./abi.ts";
import { ethCall } from "./rpc.ts";
import type { BlockTag, RpcClient, RpcResult } from "./rpc.ts";

const Q192 = 1n << 192n;

export interface QuoteRequest {
  asset: Asset;
  side: "buy" | "sell";
  amountInRaw: bigint;
}

export interface Quote {
  amountInRaw: bigint;
  amountOutRaw: bigint;
  sqrtPriceX96After: bigint;
  initializedTicksCrossed: bigint;
  gasEstimate: bigint;
  effectivePrice: number | null;
}

export interface OrderQuotes {
  sizeUsdt: number;
  buy: Quote | null;
  sell: Quote | null;
}

export interface PoolReading {
  asset: Asset;
  poolMid: number | null;
  sqrtPriceX96: bigint | null;
  tick: bigint | null;
  liquidity: bigint | null;
  quotes: OrderQuotes[];
  errors: string[];
}

export type QuoteReading = { quote: Quote; error: null } | { quote: null; error: string };

export function poolMidPrice(sqrtPriceX96: bigint, assetDecimals: number): number {
  const numerator = sqrtPriceX96 ** 2n * 10n ** BigInt(assetDecimals);
  const denominator = Q192 * 10n ** BigInt(USDT.decimals);
  return Number(numerator) / Number(denominator);
}

export function sellAmountAtMid(orderUsdtRaw: bigint, sqrtPriceX96: bigint): bigint {
  return orderUsdtRaw * Q192 / sqrtPriceX96 ** 2n;
}

function quoteData({ asset, side, amountInRaw }: QuoteRequest): string {
  const { token0, fee } = POOLS[asset];
  const [tokenIn, tokenOut] = side === "buy" ? [USDT.address, token0.address] : [token0.address, USDT.address];
  return SELECTORS.quoteExactInputSingle + encodeAddress(tokenIn) + encodeAddress(tokenOut) +
    encodeUint(amountInRaw) + encodeUint(BigInt(fee), 24) + encodeUint(0n, 160);
}

function resultOf(response: RpcResult): unknown {
  if (!response.ok) throw response.error;
  return response.result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function decodeQuote(request: QuoteRequest, response: RpcResult): QuoteReading {
  try {
    const [amountOutRaw, sqrtPriceWord, ticksWord, gasEstimate] = decodeWords(resultOf(response), 4);
    const { asset, side, amountInRaw } = request;
    const [usdtRaw, assetRaw] = side === "buy" ? [amountInRaw, amountOutRaw] : [amountOutRaw, amountInRaw];
    const numerator = usdtRaw * 10n ** BigInt(POOLS[asset].token0.decimals);
    const denominator = assetRaw * 10n ** BigInt(USDT.decimals);
    const effectivePrice = numerator > 0n && denominator > 0n ? Number(numerator) / Number(denominator) : null;
    return {
      quote: {
        amountInRaw,
        amountOutRaw,
        sqrtPriceX96After: decodeUint(sqrtPriceWord, 160),
        initializedTicksCrossed: decodeUint(ticksWord, 32),
        gasEstimate,
        effectivePrice,
      },
      error: null,
    };
  } catch (error) {
    return { quote: null, error: errorMessage(error) };
  }
}

export async function readQuotes(
  rpc: RpcClient,
  block: BlockTag,
  requests: readonly QuoteRequest[],
  signal?: AbortSignal,
): Promise<QuoteReading[]> {
  const pending = requests.map((request) => {
    try {
      if (request.amountInRaw <= 0n) throw new RangeError("Quote amount must be positive");
      return { call: ethCall(QUOTER_V2, quoteData(request), block), error: null };
    } catch (error) {
      return { call: null, error: errorMessage(error) };
    }
  });
  const responses = await rpc.batch(pending.flatMap(({ call }) => call ? [call] : []), signal);
  let index = 0;
  return pending.map(({ error }, requestIndex) => error === null
    ? decodeQuote(requests[requestIndex], responses[index++])
    : { quote: null, error });
}

export async function readPools(
  rpc: RpcClient,
  block: BlockTag,
  orderSizesUsdt: readonly number[] = MONITOR_CONFIG.orderSizesUsdt,
  signal?: AbortSignal,
): Promise<PoolReading[]> {
  const sizes = orderSizesUsdt.map((sizeUsdt) => {
    if (!Number.isSafeInteger(sizeUsdt) || sizeUsdt <= 0) {
      throw new RangeError("Order sizes must be positive whole USDT amounts");
    }
    return { sizeUsdt, usdtRaw: BigInt(sizeUsdt) * 10n ** BigInt(USDT.decimals) };
  });
  const states = await rpc.batch(ASSETS.flatMap((asset) => {
    const { address } = POOLS[asset];
    return [ethCall(address, SELECTORS.slot0, block), ethCall(address, SELECTORS.liquidity, block)];
  }), signal);
  const pools = ASSETS.map((asset, index): PoolReading => {
    const pool: PoolReading = {
      asset, poolMid: null, sqrtPriceX96: null, tick: null, liquidity: null, quotes: [], errors: [],
    };
    try {
      const [sqrtPriceWord, tickWord] = decodeWords(resultOf(states[2 * index]), 7);
      const sqrtPriceX96 = decodeUint(sqrtPriceWord, 160);
      if (sqrtPriceX96 === 0n) throw new RangeError("Pool price is zero");
      pool.tick = decodeInt(tickWord, 24);
      pool.sqrtPriceX96 = sqrtPriceX96;
      pool.poolMid = poolMidPrice(sqrtPriceX96, POOLS[asset].token0.decimals);
    } catch (error) {
      pool.errors.push(`slot0: ${errorMessage(error)}`);
    }
    try {
      const [liquidityWord] = decodeWords(resultOf(states[2 * index + 1]), 1);
      pool.liquidity = decodeUint(liquidityWord, 128);
    } catch (error) {
      pool.errors.push(`liquidity: ${errorMessage(error)}`);
    }
    return pool;
  });

  const pending: { request: QuoteRequest; order: OrderQuotes; errors: string[] }[] = [];
  for (const pool of pools) {
    for (const { sizeUsdt, usdtRaw } of sizes) {
      const order: OrderQuotes = { sizeUsdt, buy: null, sell: null };
      pool.quotes.push(order);
      pending.push({ request: { asset: pool.asset, side: "buy", amountInRaw: usdtRaw }, order, errors: pool.errors });
      if (pool.sqrtPriceX96 === null) continue;
      const amountInRaw = sellAmountAtMid(usdtRaw, pool.sqrtPriceX96);
      if (amountInRaw === 0n) {
        pool.errors.push(`sell ${sizeUsdt} USDT: amount rounds to zero`);
      } else {
        pending.push({ request: { asset: pool.asset, side: "sell", amountInRaw }, order, errors: pool.errors });
      }
    }
  }
  const quotes = await readQuotes(rpc, block, pending.map(({ request }) => request), signal);
  for (const [index, { request, order, errors }] of pending.entries()) {
    const { quote, error } = quotes[index];
    order[request.side] = quote;
    if (error !== null) errors.push(`${request.side} ${order.sizeUsdt} USDT: ${error}`);
  }
  return pools;
}
