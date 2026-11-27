import { findTicker, makeTicker } from "./ticker.ts";
import type { TickerParser } from "./ticker.ts";

export const parseGate: TickerParser = (body, config, fetchedAtMs) => {
  const ticker = findTicker(body, "currency_pair", config.symbol);
  return makeTicker(config, ticker.highest_bid, ticker.lowest_ask, fetchedAtMs);
};
