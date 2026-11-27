import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchCexPage } from "../../scripts/backfill-history.ts";

test("exchange pages bound both ends, preserve decimal closes and resume a truncated response", async () => {
  for (const [file, symbol, limit] of [
    ["ETH_binance.csv", "ETHUSDT", 1000], ["BTC_binance.csv", "BTCUSDT", 1000], ["HSK_mexc.csv", "HSKUSDT", 500],
  ] as const) {
    const result = await fetchCexPage(file, 300, 900_000, async raw => {
      const url = new URL(raw);
      assert.equal(url.hostname, file === "HSK_mexc.csv" ? "api.mexc.com" : "data-api.binance.vision");
      assert.equal(url.searchParams.get("symbol"), symbol);
      assert.equal(url.searchParams.get("startTime"), "300000");
      assert.equal(url.searchParams.get("endTime"), String((300 + limit * 300) * 1000 - 1));
      assert.equal(url.searchParams.get("limit"), String(limit));
      return [[600000, 0, 0, 0, "12.34567890123456789"], [300000, 0, 0, 0, "12.27"]];
    });
    assert.deepEqual(result.rows, ["300,12.27", "600,12.34567890123456789"]);
    assert.equal(result.next, 900);
    assert.deepEqual(result.segments, [{ from: 300, to: 900, interval: "5m" }]);
  }
});

test("Gate retention rejection at 5m falls back to finalized hourly bars in ascending order", async () => {
  const calls: string[] = [];
  const result = await fetchCexPage("HSK_gate.csv", 3600, 12_600, async raw => {
    const url = new URL(raw);
    const interval = url.searchParams.get("interval")!;
    calls.push(interval);
    assert.equal(url.hostname, "api.gateio.ws");
    assert.equal(url.searchParams.get("currency_pair"), "HSK_USDT");
    assert.equal(url.searchParams.get("from"), "3600");
    if (interval === "5m") {
      assert.equal(url.searchParams.get("to"), "12599");
      throw Object.assign(new Error("Candlestick too long ago. Maximum 10000 points are allowed backwards now"), { status: 400 });
    }
    assert.equal(url.searchParams.get("to"), "10799");
    return [["7200", "0", "0.32"], ["3600", "0", "0.31"]];
  });
  assert.deepEqual(calls, ["5m", "1h"]);
  assert.deepEqual(result, {
    next: 10_800, rows: ["3600,0.31", "7200,0.32"],
    segments: [{ from: 3600, to: 10_800, interval: "1h" }], deferred: true,
  });
  const resumed = await fetchCexPage("HSK_gate.csv", result.next, 14_400, async raw =>
    new URL(raw).searchParams.get("interval") === "1h" ? [["10800", "0", "0.33"]] : []);
  assert.deepEqual(resumed.rows, ["10800,0.33"]);
  assert.equal(resumed.next, 14_400);
  assert.equal(resumed.deferred, false);
});

test("Gate preserves all 5m opens while labeling supplemental hourly closes in sparse periods", async () => {
  const result = await fetchCexPage("HSK_gate.csv", 0, 4 * 3600 + 300, async raw => {
    const interval = new URL(raw).searchParams.get("interval");
    if (interval === "1h") return [[0, 0, "1"], [3600, 0, "2"], [7200, 0, "20"], [10800, 0, "4"]];
    return [[14400, 0, "5"], [7200, 0, "3.01"], [3900, 0, "2.01"], [3900, 0, "2.01"]];
  });
  assert.deepEqual(result.rows, ["0,1", "3600,2", "3900,2.01", "7200,3.01", "10800,4", "14400,5"]);
  assert.deepEqual(result.segments, [
    { from: 0, to: 3900, interval: "1h" },
    { from: 3900, to: 10800, interval: "5m" },
    { from: 10800, to: 14400, interval: "1h" },
    { from: 14400, to: 14700, interval: "5m" },
  ]);
  assert.equal(result.deferred, false);
});

test("transport failures, unexpected provider payloads and ignored bounds cannot complete a range", async () => {
  const unavailable = Object.assign(new Error("unavailable"), { status: 503 });
  const invalid = Object.assign(new Error("invalid currency pair"), { status: 400 });
  for (const error of [unavailable, invalid]) {
    await assert.rejects(fetchCexPage("HSK_gate.csv", 0, 3600, async () => { throw error; }), error);
  }
  await assert.rejects(fetchCexPage("HSK_mexc.csv", 0, 3600, async () => ({ msg: "unavailable" })), /candlesticks/);
  await assert.rejects(fetchCexPage("ETH_binance.csv", 0, 3600, async () => [[99_000_000, 0, 0, 0, "18"]]), /outside/);
  await assert.rejects(fetchCexPage("BTC_binance.csv", 0, 3600, async () => [[0, 0, 0, 0, "0"]]), /Invalid/);
  const empty = await fetchCexPage("HSK_mexc.csv", 0, 3600, async () => []);
  assert.equal(empty.next, 3600);
  assert.deepEqual(empty.rows, []);
});

test("extending a sparse final Gate hour produces the same chronological rows as a single run", async () => {
  const candles = async (raw: string) => {
    const url = new URL(raw);
    const hourly = url.searchParams.get("interval") === "1h";
    const rows = hourly ? [[0, 0, "1.0"], [3600, 0, "1.1"]] : [[3900, 0, "1.2"]];
    const from = Number(url.searchParams.get("from"));
    const to = Number(url.searchParams.get("to"));
    return rows.filter(row => from <= Number(row[0]) && Number(row[0]) <= to);
  };
  const partial = await fetchCexPage("HSK_gate.csv", 0, 4500, candles);
  assert.equal(partial.deferred, true);
  assert.equal(partial.next, 3600);
  assert.deepEqual(partial.rows, ["0,1.0"]);
  const suffix = await fetchCexPage("HSK_gate.csv", partial.next, 7200, candles);
  const full = await fetchCexPage("HSK_gate.csv", 0, 7200, candles);
  assert.deepEqual([...partial.rows, ...suffix.rows], full.rows);
  assert.deepEqual(full.rows, ["0,1.0", "3600,1.1", "3900,1.2"]);
});
