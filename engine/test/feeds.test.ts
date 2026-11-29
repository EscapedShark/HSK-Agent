import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { EXCHANGE_SOURCES, FEED_CONFIG, REFERENCE_CONFIG } from "../src/config.ts";
import type { Exchange } from "../src/config.ts";
import { createFeedClient, parseTicker } from "../src/feeds/index.ts";
import type { Ticker } from "../src/feeds/index.ts";
import { computeReference } from "../src/reference.ts";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/cex_tickers.json", import.meta.url), "utf8")) as {
  recordedAtUnix: number;
  sources: Record<string, { url: string; rawBody: string; expected: Pick<Ticker, "bid" | "ask" | "mid"> }>;
};
const recordedAtMs = fixtures.recordedAtUnix * 1000;

test("all configured ticker parsers match the recorded bid, ask and mid", () => {
  assert.equal(EXCHANGE_SOURCES.length, Object.keys(fixtures.sources).length);
  for (const config of EXCHANGE_SOURCES) {
    const key = `${config.source}_${config.symbol}`;
    const fixture = fixtures.sources[key];
    assert.ok(fixture, key);
    assert.equal(config.url, fixture.url, key);
    const ticker = parseTicker(config, JSON.parse(fixture.rawBody), recordedAtMs);
    assert.deepEqual(ticker, {
      source: config.source,
      symbol: config.symbol,
      quote: config.source === "coinbase" ? "USD" : "USDT",
      ...fixture.expected,
      fetchedAtMs: recordedAtMs,
    }, key);
  }
});

test("ticker parsers reject invalid prices, crossed markets and mismatched symbols", () => {
  const config = EXCHANGE_SOURCES.find(({ source }) => source === "binance")!;
  const data = { symbol: config.symbol, bidPrice: "100", askPrice: "101" };
  assert.throws(() => parseTicker(config, { ...data, bidPrice: "0" }, recordedAtMs), /Invalid bid or ask price/);
  assert.throws(() => parseTicker(config, { ...data, askPrice: "99" }, recordedAtMs), /bid exceeds ask/);
  assert.throws(() => parseTicker(config, { ...data, symbol: "OTHER" }, recordedAtMs), /Expected ticker/);
});

test("feed polling isolates failures and applies backoff per endpoint, retaining its last ticker", async () => {
  const gateEth = EXCHANGE_SOURCES.find(({ asset, source }) => asset === "WETH" && source === "gate")!;
  const fixturesByUrl = new Map(Object.values(fixtures.sources).map(({ url, rawBody }) => [url, rawBody]));
  let nowMs = recordedAtMs;
  let rejectGateEth = false;
  let gateEthRequests = 0;
  const fetcher: typeof fetch = async (input, options) => {
    assert.equal(new Headers(options?.headers).get("User-Agent"), FEED_CONFIG.userAgent);
    assert.ok(options?.signal instanceof AbortSignal);
    const url = String(input);
    if (url === gateEth.url) {
      gateEthRequests++;
      if (rejectGateEth) return new Response(null, { status: 503 });
    }
    assert.ok(fixturesByUrl.has(url), url);
    return new Response(fixturesByUrl.get(url));
  };
  const client = createFeedClient({ fetcher, now: () => nowMs });
  async function pollGateEth() {
    const samples = await client.poll();
    assert.equal(samples.length, EXCHANGE_SOURCES.length);
    for (const sample of samples) {
      if (sample.config !== gateEth) {
        assert.equal(sample.status, "ok");
        assert.equal(sample.ticker?.fetchedAtMs, nowMs);
      }
    }
    return samples.find(({ config }) => config === gateEth)!;
  }

  const first = await pollGateEth();
  assert.equal(first.status, "ok");
  assert.equal(first.ticker?.fetchedAtMs, recordedAtMs);

  rejectGateEth = true;
  nowMs += FEED_CONFIG.retryBaseMs;
  const failure = await pollGateEth();
  assert.equal(failure.status, "error");
  assert.equal(failure.error, "HTTP 503");
  assert.deepEqual(failure.ticker, first.ticker);

  nowMs += FEED_CONFIG.retryBaseMs - 1;
  const cooldown = await pollGateEth();
  assert.equal(cooldown.status, "backoff");
  assert.equal(cooldown.error, "HTTP 503");
  assert.deepEqual(cooldown.ticker, first.ticker);
  assert.equal(gateEthRequests, 2);

  nowMs++;
  assert.equal((await pollGateEth()).status, "error");
  nowMs += FEED_CONFIG.retryBaseMs;
  assert.equal((await pollGateEth()).status, "backoff");

  rejectGateEth = false;
  nowMs += FEED_CONFIG.retryBaseMs;
  const recovered = await pollGateEth();
  assert.equal(recovered.status, "ok");
  assert.equal(recovered.ticker?.fetchedAtMs, nowMs);
  assert.equal(gateEthRequests, 4);

  rejectGateEth = true;
  nowMs += FEED_CONFIG.retryBaseMs;
  assert.equal((await pollGateEth()).status, "error");
  rejectGateEth = false;
  nowMs += FEED_CONFIG.retryBaseMs;
  assert.equal((await pollGateEth()).status, "ok");
});

test("feed poll accepts an abort signal and joins overlapping calls", async () => {
  let requests = 0;
  const client = createFeedClient({
    fetcher: async () => {
      requests++;
      throw new Error("Unexpected request");
    },
  });
  const controller = new AbortController();
  controller.abort();
  const first = client.poll(controller.signal);
  assert.equal(client.poll(controller.signal), first);
  const samples = await first;
  assert.ok(samples.every(({ status, error }) => status === "error" && error === "Request cancelled"));
  assert.equal(requests, 0);
});

function point(source: Exchange, mid: number, fetchedAtMs = recordedAtMs): Ticker {
  return { source, symbol: "ETHUSDT", quote: "USDT", bid: mid, ask: mid, mid, fetchedAtMs };
}

function book(source: Exchange, bid: number, ask: number, fetchedAtMs = recordedAtMs): Ticker {
  return { source, symbol: "HSKUSDT", quote: "USDT", bid, ask, mid: bid / 2 + ask / 2, fetchedAtMs };
}

test("reference uses the median of fresh distinct sources with an inclusive cutoff", () => {
  const freshCutoff = recordedAtMs - REFERENCE_CONFIG.maxAgeMs;
  const sources = [
    point("gate", 103),
    point("binance", 101, freshCutoff),
    point("hashkey", 102),
    point("mexc", 999, freshCutoff - 1),
    point("kucoin", 999, recordedAtMs + 1),
    point("hashkey", 999, recordedAtMs - 1),
  ];
  assert.equal(computeReference(sources, recordedAtMs).mid, 102);
  assert.equal(computeReference(sources.slice(0, 2), recordedAtMs).mid, 102);
  assert.deepEqual(computeReference([sources[2], sources[3], sources[5], null], recordedAtMs), {
    mid: null,
    disagreementBps: null,
    unreliable: false,
  });
});

test("reference excludes Coinbase USD by default and flags above-threshold disagreement", () => {
  const usd = { ...point("coinbase", 104), quote: "USD" as const, symbol: "ETH-USD" };
  const usdt = [point("binance", 99.8), point("gate", 100.2)];
  assert.equal(computeReference([usdt[0], usd], recordedAtMs).mid, null);
  const base = computeReference([...usdt, usd], recordedAtMs);
  assert.equal(base.mid, 100);
  assert.ok(Math.abs(base.disagreementBps! - 40) < 1e-9);
  assert.equal(base.unreliable, false);
  const withUsd = computeReference([...usdt, usd], recordedAtMs, { includeUsd: true });
  assert.equal(withUsd.mid, 100.2);
  assert.ok(Math.abs(withUsd.disagreementBps! - (104 - 99.8) / 100.2 * 10_000) < 1e-9);
  assert.equal(withUsd.unreliable, true);
});

test("an exchange with a wide bid-ask spread does not count towards the reference", () => {
  // Three narrow books within 25 bps of each other and one book 3.5% wide that sits below them.
  const narrow = [book("gate", 100.125, 100.375), book("kucoin", 100.25, 100.5), book("hashkey", 100.375, 100.625)];
  const wide = book("mexc", 97.5, 101);
  const reference = computeReference([...narrow, wide], recordedAtMs);
  assert.equal(reference.mid, 100.375);
  assert.ok(Math.abs(reference.disagreementBps! - 0.25 / 100.375 * 10_000) < 1e-9);
  assert.equal(reference.unreliable, false);
  // Counting every quote, the wide book moves the median and blocks the asset.
  const everyQuote = computeReference([...narrow, wide], recordedAtMs, { maxQuoteSpreadBps: Infinity });
  assert.equal(everyQuote.mid, 100.3125);
  assert.ok(Math.abs(everyQuote.disagreementBps! - 1.25 / 100.3125 * 10_000) < 1e-9);
  assert.equal(everyQuote.unreliable, true);
  // It does not count towards the minimum number of sources either.
  assert.deepEqual(computeReference([narrow[0], wide], recordedAtMs), { mid: null, disagreementBps: null, unreliable: false });
});

test("a spread at the limit still counts, and an invalid limit is refused", () => {
  const steady = book("gate", 0.08, 0.08);
  // 0.07761 to 0.07839 is exactly 100 bps of its 0.078 mid, although the subtraction rounds a little above it.
  const atLimit = computeReference([steady, book("kucoin", 0.07761, 0.07839)], recordedAtMs);
  assert.ok(Math.abs(atLimit.mid! - 0.079) < 1e-12);
  assert.equal(atLimit.unreliable, true);
  assert.equal(computeReference([steady, book("kucoin", 0.0776, 0.0784)], recordedAtMs).mid, null);
  // The limit is a setting: a wider one lets that quote back in, zero admits only quotes with no spread.
  assert.ok(computeReference([steady, book("kucoin", 0.0776, 0.0784)], recordedAtMs, { maxQuoteSpreadBps: 150 }).mid !== null);
  assert.equal(computeReference([steady, book("kucoin", 0.07761, 0.07839)], recordedAtMs, { maxQuoteSpreadBps: 0 }).mid, null);
  assert.equal(computeReference([steady, book("kucoin", 0.08, 0.08)], recordedAtMs, { maxQuoteSpreadBps: 0 }).mid, 0.08);
  // A missing limit is the default one. One that is not a number of zero or more would switch the check off.
  assert.equal(computeReference([steady, book("kucoin", 0.0776, 0.0784)], recordedAtMs, { maxQuoteSpreadBps: undefined }).mid, null);
  for (const maxQuoteSpreadBps of [Number.NaN, -1, -Infinity]) {
    assert.throws(() => computeReference([steady], recordedAtMs, { maxQuoteSpreadBps }), RangeError);
  }
});

test("the spread limit applies to each exchange's most recent quote", () => {
  const others = [book("gate", 100, 100), book("kucoin", 100.25, 100.25)];
  const earlier = recordedAtMs - 5_000;
  // A narrow quote from an earlier poll does not stand in for the exchange once its latest quote is wide.
  const widened = computeReference([...others, book("mexc", 100.5, 100.5, earlier), book("mexc", 97.5, 101)], recordedAtMs);
  assert.equal(widened.mid, 100.125);
  // Once the latest quote is narrow again, the exchange counts.
  const narrowed = computeReference([...others, book("mexc", 97.5, 101, earlier), book("mexc", 100.5, 100.5)], recordedAtMs);
  assert.equal(narrowed.mid, 100.25);
  assert.ok(Math.abs(narrowed.disagreementBps! - 0.5 / 100.25 * 10_000) < 1e-9);
  assert.equal(narrowed.unreliable, true);
});
