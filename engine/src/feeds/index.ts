import { EXCHANGE_SOURCES, FEED_CONFIG } from "../config.ts";
import type { Exchange, ExchangeSourceConfig } from "../config.ts";
import { parseBinance } from "./binance.ts";
import { parseCoinbase } from "./coinbase.ts";
import { parseGate } from "./gate.ts";
import { parseHashKey } from "./hashkey.ts";
import { parseKuCoin } from "./kucoin.ts";
import { parseMexc } from "./mexc.ts";
import type { Ticker, TickerParser } from "./ticker.ts";

export type { Ticker } from "./ticker.ts";

export type FeedSample = {
  config: ExchangeSourceConfig;
  ticker: Ticker | null;
  status: "ok" | "error" | "backoff";
  error: string | null;
};

type SourceState = {
  config: ExchangeSourceConfig;
  ticker: Ticker | null;
  error: string | null;
  retryDelayMs: number;
  nextAttemptAtMs: number;
};

const parsers: Record<Exchange, TickerParser> = {
  binance: parseBinance,
  coinbase: parseCoinbase,
  gate: parseGate,
  hashkey: parseHashKey,
  kucoin: parseKuCoin,
  mexc: parseMexc,
};

export function parseTicker(config: ExchangeSourceConfig, body: unknown, fetchedAtMs: number): Ticker {
  return parsers[config.source](body, config, fetchedAtMs);
}

type FeedClientOptions = { fetcher?: typeof fetch; now?: () => number };

export function createFeedClient({ fetcher = fetch, now = Date.now }: FeedClientOptions = {}) {
  const states: SourceState[] = EXCHANGE_SOURCES.map((config) => ({
    config,
    ticker: null,
    error: null,
    retryDelayMs: FEED_CONFIG.retryBaseMs,
    nextAttemptAtMs: 0,
  }));

  async function pollSource(state: SourceState, signal?: AbortSignal): Promise<FeedSample> {
    const { config } = state;
    if (now() < state.nextAttemptAtMs) {
      return { config, ticker: state.ticker, status: "backoff", error: state.error };
    }

    const timeout = AbortSignal.timeout(FEED_CONFIG.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      requestSignal.throwIfAborted();
      const response = await fetcher(config.url, {
        headers: { "User-Agent": FEED_CONFIG.userAgent },
        signal: requestSignal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body: unknown = await response.json();
      requestSignal.throwIfAborted();
      const ticker = parseTicker(config, body, now());
      state.ticker = ticker;
      state.error = null;
      state.retryDelayMs = FEED_CONFIG.retryBaseMs;
      state.nextAttemptAtMs = 0;
      return { config, ticker, status: "ok", error: null };
    } catch (error) {
      if (signal?.aborted) {
        return { config, ticker: state.ticker, status: "error", error: "Request cancelled" };
      }
      const message = timeout.aborted ? `Timed out after ${FEED_CONFIG.timeoutMs} ms` : errorMessage(error);
      state.error = message;
      state.nextAttemptAtMs = now() + state.retryDelayMs;
      state.retryDelayMs = Math.min(FEED_CONFIG.retryMaxMs, state.retryDelayMs * 2);
      return { config, ticker: state.ticker, status: "error", error: message };
    }
  }

  let inFlight: Promise<FeedSample[]> | undefined;
  return {
    poll(signal?: AbortSignal): Promise<FeedSample[]> {
      inFlight ??= Promise.all(states.map((state) => pollSource(state, signal))).finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
  };
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause instanceof Error && 'code' in cause &&
      typeof cause.code === 'string' && /^[A-Z0-9_]+$/.test(cause.code)) {
    return `${error.message} (${cause.code})`;
  }
  return error.message;
}
