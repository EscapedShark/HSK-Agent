import type { ExchangeSourceConfig } from "../config.ts";

export type Ticker = Pick<ExchangeSourceConfig, "source" | "symbol" | "quote"> & {
  bid: number;
  ask: number;
  mid: number;
  fetchedAtMs: number;
};

export type TickerParser = (body: unknown, config: ExchangeSourceConfig, fetchedAtMs: number) => Ticker;

export function tickerObject(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("Expected a ticker object");
  }
  return body as Record<string, unknown>;
}

export function findTicker(body: unknown, symbolField: string, symbol: string): Record<string, unknown> {
  if (!Array.isArray(body)) throw new Error("Expected a ticker array");
  for (const entry of body) {
    const ticker = tickerObject(entry);
    if (ticker[symbolField] === symbol) return ticker;
  }
  throw new Error(`Ticker response is missing ${symbol}`);
}

function readPrice(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") {
    throw new Error("Expected a numeric bid or ask");
  }
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0) throw new Error("Invalid bid or ask price");
  return price;
}

export function makeTicker(
  { source, symbol, quote }: ExchangeSourceConfig,
  rawBid: unknown,
  rawAsk: unknown,
  fetchedAtMs: number,
): Ticker {
  const bid = readPrice(rawBid);
  const ask = readPrice(rawAsk);
  if (ask < bid) throw new Error("Ticker bid exceeds ask");
  return { source, symbol, quote, bid, ask, mid: bid / 2 + ask / 2, fetchedAtMs };
}
