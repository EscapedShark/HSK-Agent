import { makeTicker, tickerObject } from "./ticker.ts";
import type { TickerParser } from "./ticker.ts";

export const parseCoinbase: TickerParser = (body, config, fetchedAtMs) => {
  const ticker = tickerObject(body);
  return makeTicker(config, ticker.bid, ticker.ask, fetchedAtMs);
};
