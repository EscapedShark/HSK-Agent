import { makeTicker, tickerObject } from "./ticker.ts";
import type { TickerParser } from "./ticker.ts";

export const parseBinance: TickerParser = (body, config, fetchedAtMs) => {
  const ticker = tickerObject(body);
  if (ticker.symbol !== config.symbol) throw new Error(`Expected ticker for ${config.symbol}`);
  return makeTicker(config, ticker.bidPrice, ticker.askPrice, fetchedAtMs);
};
