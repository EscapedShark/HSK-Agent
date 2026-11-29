import { REFERENCE_CONFIG } from "./config.ts";
import type { Ticker } from "./feeds/ticker.ts";

export type ReferenceOptions = {
  maxAgeMs: number;
  minSources: number;
  disagreementThresholdBps: number;
  maxQuoteSpreadBps: number;
  includeUsd: boolean;
};

export type Reference = {
  mid: number | null;
  disagreementBps: number | null;
  unreliable: boolean;
};

/** Pass tickers for one asset. At most the most recent qualifying ticker per exchange contributes. */
export function computeReference(
  tickers: readonly (Ticker | null)[],
  nowMs: number,
  options: Partial<ReferenceOptions> = {},
): Reference {
  const { maxAgeMs, minSources, disagreementThresholdBps, includeUsd } = { ...REFERENCE_CONFIG, ...options };
  // A missing limit means the default. Anything that is not zero or more would switch the check off unnoticed.
  const maxQuoteSpreadBps = options.maxQuoteSpreadBps ?? REFERENCE_CONFIG.maxQuoteSpreadBps;
  if (!(maxQuoteSpreadBps >= 0)) throw new RangeError("maxQuoteSpreadBps must be zero or more.");
  const bySource = new Map<Ticker["source"], Ticker>();
  for (const ticker of tickers) {
    if (!ticker || (!includeUsd && ticker.quote === "USD")) continue;
    const age = nowMs - ticker.fetchedAtMs;
    if (age < 0 || age > maxAgeMs) continue;
    const previous = bySource.get(ticker.source);
    if (!previous || ticker.fetchedAtMs > previous.fetchedAtMs) bySource.set(ticker.source, ticker);
  }

  // A quote with a wide bid-ask spread says little about the price, so that exchange does not count.
  // The last term allows for rounding when subtracting two prices at the limit.
  const tooWide = ({ bid, ask, mid }: Ticker) =>
    ask - bid > mid * (maxQuoteSpreadBps / 10_000) + Number.EPSILON * ask;
  const mids = Array.from(bySource.values()).filter(ticker => !tooWide(ticker))
    .map(({ mid }) => mid).sort((a, b) => a - b);
  if (mids.length < Math.max(2, minSources)) return { mid: null, disagreementBps: null, unreliable: false };
  const center = Math.floor(mids.length / 2);
  const mid = mids.length % 2 ? mids[center] : mids[center - 1] / 2 + mids[center] / 2;
  const max = mids[mids.length - 1];
  const spread = max - mids[0];
  const disagreementBps = spread / mid * 10_000;
  // Allow for rounding when subtracting two prices at the threshold.
  const thresholdSpread = mid * (disagreementThresholdBps / 10_000);
  return { mid, disagreementBps, unreliable: spread > thresholdSpread + Number.EPSILON * max };
}
