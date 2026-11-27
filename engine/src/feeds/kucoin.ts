import { makeTicker, tickerObject } from "./ticker.ts";
import type { TickerParser } from "./ticker.ts";

export const parseKuCoin: TickerParser = (body, config, fetchedAtMs) => {
  const response = tickerObject(body);
  if (response.code !== "200000") throw new Error(`KuCoin returned code ${String(response.code)}`);
  const ticker = tickerObject(response.data);
  return makeTicker(config, ticker.bestBid, ticker.bestAsk, fetchedAtMs);
};
