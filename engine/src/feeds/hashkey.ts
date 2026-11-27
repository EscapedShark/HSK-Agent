import { findTicker, makeTicker } from "./ticker.ts";
import type { TickerParser } from "./ticker.ts";

export const parseHashKey: TickerParser = (body, config, fetchedAtMs) => {
  const ticker = findTicker(body, "s", config.symbol);
  return makeTicker(config, ticker.b, ticker.a, fetchedAtMs);
};
