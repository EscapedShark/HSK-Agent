import assert from "node:assert/strict";
import { test } from "node:test";
import { toFunctionSelector } from "viem";
import { decodeWords } from "../../src/chain/abi.ts";
import { poolMidPrice } from "../../src/chain/pools.ts";
import { QUOTER_V2 } from "../../src/config.ts";
import {
  VENUES, VENUE_SELECTORS, WHSK, decodeDodoQuery, decodeQuoterOutput, decodeReserves, decodeSolidlyAmountOut,
  readSellLegs, readVenueQuotes, toRaw, v2AmountOut, whskForUsdt,
} from "../../src/radar/venues.ts";
import type { VenueId } from "../../src/radar/venues.ts";
import { fixture, fixtureBlock, fixtureRpc, recordedCalls, recordedResult, words } from "./fixture.ts";

const address = (id: VenueId) => VENUES.find((venue) => venue.id === id)!.address.toLowerCase();
const DODO = address("dodo");
const WOOF = address("woof");
const HYPERINDEX = address("hyperindex");
const HSKSWAP = address("hskswap");
const QUOTER = QUOTER_V2.toLowerCase();
const word = (data: string, index: number) => BigInt(`0x${data.slice(10 + 64 * index, 74 + 64 * index)}`);
const addressArg = (data: string, index: number) => `0x${data.slice(34 + 64 * index, 74 + 64 * index)}`;

test("venue selectors match their Solidity signatures", () => {
  const signatures: Record<keyof typeof VENUE_SELECTORS, string> = {
    slot0: "slot0()",
    quoteExactInputSingle: "quoteExactInputSingle((address,address,uint256,uint24,uint160))",
    token0: "token0()",
    token1: "token1()",
    balanceOf: "balanceOf(address)",
    getReserves: "getReserves()",
    stable: "stable()",
    getAmountOut: "getAmountOut(uint256,address)",
    baseToken: "_BASE_TOKEN_()",
    quoteToken: "_QUOTE_TOKEN_()",
    getMidPrice: "getMidPrice()",
    getVaultReserve: "getVaultReserve()",
    getUserFeeRate: "getUserFeeRate(address)",
    querySellBase: "querySellBase(address,uint256)",
    querySellQuote: "querySellQuote(address,uint256)",
  };
  for (const [name, signature] of Object.entries(signatures)) {
    assert.equal(VENUE_SELECTORS[name as keyof typeof VENUE_SELECTORS], toFunctionSelector(signature), signature);
  }
});

test("V2 quotes use the 997/1000 constant-product formula, the largest output the HyperIndex K check accepts", () => {
  assert.equal(v2AmountOut(1_000n, 10_000n, 10_000n), 906n);
  assert.equal(v2AmountOut(500n, 1_000n, 3_000n, 0), 1_000n);
  let seed = 7n;
  const next = () => (seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n));
  for (let index = 0; index < 200; index++) {
    const reserveIn = next() % 10n ** 24n + 1n;
    const reserveOut = next() % 10n ** 12n + 1n;
    const amountIn = next() % 10n ** 22n + 1n;
    const amountOut = v2AmountOut(amountIn, reserveIn, reserveOut);
    assert.equal(amountOut, amountIn * 997n * reserveOut / (reserveIn * 1000n + amountIn * 997n));
    // HyperindexV2Pair.swap: (1000·balanceIn - 3·amountIn) · 1000·balanceOut >= reserveIn · reserveOut · 1000².
    const passes = (out: bigint) =>
      ((reserveIn + amountIn) * 1000n - amountIn * 3n) * ((reserveOut - out) * 1000n) >= reserveIn * reserveOut * 1_000_000n;
    assert.ok(passes(amountOut));
    assert.ok(!passes(amountOut + 1n));
  }
  assert.throws(() => v2AmountOut(0n, 1n, 1n), RangeError);
  assert.throws(() => v2AmountOut(1n, 0n, 1n), RangeError);
  assert.throws(() => v2AmountOut(1n, 1n, 1n, 10_000), RangeError);
});

test("decimal scaling floors exactly and sizes sells at the reference price", () => {
  assert.equal(toRaw(0.08, 18), 80_000_000_000_000_000n);
  assert.equal(toRaw(1.23456789, 6), 1_234_567n);
  assert.equal(toRaw(1.234e-7, 18), 123_400_000_000n);
  assert.equal(toRaw(1.5e21, 6), 1_500_000_000_000_000_000_000_000_000n);
  assert.throws(() => toRaw(-1, 6), RangeError);
  assert.throws(() => toRaw(Number.NaN, 6), RangeError);
  assert.equal(whskForUsdt(20_000_000n, 0.08), 250n * 10n ** 18n);
  assert.equal(whskForUsdt(1n, 3), 333_333_333_333n);
  assert.throws(() => whskForUsdt(1n, 0), RangeError);
});

test("DODO, Solidly and QuoterV2 results recorded on mainnet decode to consistent amounts", () => {
  // DODO: (receiveAmount, mtFee) with receive = gross - lpFee - mtFee and mtFee = gross · mtRate.
  const [lpRate, mtRate] = decodeWords(recordedCalls(DODO, VENUE_SELECTORS.getUserFeeRate)[0].result, 2);
  assert.equal(lpRate, 2_400_000_000_000_000n);
  assert.equal(mtRate, 600_000_000_000_000n);
  const dodoQueries = [...recordedCalls(DODO, VENUE_SELECTORS.querySellBase), ...recordedCalls(DODO, VENUE_SELECTORS.querySellQuote)];
  assert.ok(dodoQueries.length >= 6);
  for (const call of dodoQueries) {
    const { amountOut, mtFee } = decodeDodoQuery(call.result);
    const expected = Number(mtRate) / (1e18 - Number(lpRate) - Number(mtRate));
    assert.ok(Math.abs(Number(mtFee) / Number(amountOut) / expected - 1) < 1e-3, `${call.data.slice(0, 10)} mtFee ratio`);
  }
  assert.deepEqual(decodeDodoQuery(words(78_819n, 47n)), { amountOut: 78_819n, mtFee: 47n });

  // Solidly volatile pair: getAmountOut = x·y=k on the input after the factory fee of 20 bps.
  const { reserve0, reserve1 } = decodeReserves(recordedResult(WOOF, VENUE_SELECTORS.getReserves));
  const woofQuotes = recordedCalls(WOOF, VENUE_SELECTORS.getAmountOut);
  assert.ok(woofQuotes.length >= 6);
  for (const call of woofQuotes) {
    const amountIn = word(call.data, 0);
    const [reserveIn, reserveOut] = addressArg(call.data, 1) === WHSK.address.toLowerCase() ? [reserve0, reserve1] : [reserve1, reserve0];
    const afterFee = amountIn - amountIn * 20n / 10_000n;
    assert.equal(decodeSolidlyAmountOut(call.result), afterFee * reserveOut / (reserveIn + afterFee));
  }

  // QuoterV2: buys (USDT = token1 in) raise sqrtPrice, sells (WHSK = token0 in) lower it.
  const sqrtPriceX96 = decodeWords(recordedResult(HSKSWAP, VENUE_SELECTORS.slot0), 7)[0];
  const quotes = recordedCalls(QUOTER, VENUE_SELECTORS.quoteExactInputSingle);
  assert.ok(quotes.length >= 6);
  for (const call of quotes) {
    const output = decodeQuoterOutput(call.result);
    const buy = addressArg(call.data, 0) !== WHSK.address.toLowerCase();
    assert.ok(buy ? output.sqrtPriceX96After > sqrtPriceX96 : output.sqrtPriceX96After < sqrtPriceX96);
    assert.equal(output.initializedTicksCrossed, 0n);
    assert.ok(output.gasEstimate > 50_000n && output.gasEstimate < 300_000n);
    assert.ok(output.amountOut > 0n);
  }
  assert.deepEqual(decodeQuoterOutput(words(1n, 2n, 3n, 4n)),
    { amountOut: 1n, sqrtPriceX96After: 2n, initializedTicksCrossed: 3n, gasEstimate: 4n });
  assert.throws(() => decodeQuoterOutput(words(1n, 1n << 160n, 0n, 0n)), RangeError);
  assert.throws(() => decodeQuoterOutput("0x"), TypeError);
  assert.throws(() => decodeDodoQuery(words(1n)), TypeError);
  assert.equal(decodeSolidlyAmountOut(words(80_176n)), 80_176n);
});

test("all four venues are read in one pinned batch and verified by token address", async () => {
  const { rpc, seen } = fixtureRpc();
  const snapshot = await readVenueQuotes(rpc, { referencePrice: fixture.prices.WHSK });
  assert.equal(seen.posts, 2, "eth_blockNumber, then one batch");
  assert.equal(seen.calls.length, 35);
  assert.ok(seen.calls.every(({ params: [, block] }) => block === fixture.blockNumber));
  assert.equal(snapshot.block, fixtureBlock);
  assert.deepEqual(snapshot.sizesUsdt, [20, 50, 100]);
  assert.equal(snapshot.sizingSource, "reference");
  assert.deepEqual(snapshot.venues.map(({ id }) => id), ["hskswap", "dodo", "woof", "hyperindex"]);
  for (const venue of snapshot.venues) {
    assert.equal(venue.verified, true, venue.id);
    assert.deepEqual(venue.errors, [], venue.id);
    assert.deepEqual(venue.quotes.map(({ sell }) => sell?.amountInRaw),
      ["250000000000000000000", "625000000000000000000", "1250000000000000000000"]);
    assert.deepEqual(venue.quotes.map(({ buy }) => buy?.amountInRaw), ["20000000", "50000000", "100000000"]);
    for (const { buy, sell } of venue.quotes) {
      assert.ok(buy!.price! > venue.mid!, `${venue.id} buys above mid`);
      assert.ok(sell!.price! < venue.mid!, `${venue.id} sells below mid`);
    }
  }
  const [hskswap, dodo, woof, hyperindex] = snapshot.venues;
  const sqrtPriceX96 = decodeWords(recordedResult(HSKSWAP, VENUE_SELECTORS.slot0), 7)[0];
  assert.equal(hskswap.mid, poolMidPrice(sqrtPriceX96, 18));
  assert.equal(dodo.mid, Number(decodeWords(recordedResult(DODO, VENUE_SELECTORS.getMidPrice), 1)[0]) / 1e6);
  assert.equal(dodo.feeBps, 30);
  const woofReserves = decodeReserves(recordedResult(WOOF, VENUE_SELECTORS.getReserves));
  assert.equal(woof.mid, Number(woofReserves.reserve1) / 1e6 / (Number(woofReserves.reserve0) / 1e18));

  // HyperIndex is quoted locally from its reserves.
  const { reserve0, reserve1 } = decodeReserves(recordedResult(HYPERINDEX, VENUE_SELECTORS.getReserves));
  assert.equal(hyperindex.reserves?.whskRaw, reserve0.toString());
  assert.equal(hyperindex.quotes[0].buy?.amountOutRaw, (20_000_000n * 997n * reserve0 / (reserve1 * 1000n + 20_000_000n * 997n)).toString());
  const sellIn = 250n * 10n ** 18n;
  assert.equal(hyperindex.quotes[0].sell?.amountOutRaw, (sellIn * 997n * reserve1 / (reserve0 * 1000n + sellIn * 997n)).toString());
  assert.equal(seen.calls.filter(({ params: [{ to }] }) => to.toLowerCase() === HYPERINDEX).length, 3, "state reads only");
  assert.ok(hskswap.depthUsd! > 100_000 && dodo.depthUsd! < 10_000 && woof.depthUsd! < 1_000);
  assert.doesNotThrow(() => JSON.stringify(snapshot));
});

test("a venue whose tokens do not match is excluded without touching the others", async () => {
  const usdtWord = recordedResult(DODO, VENUE_SELECTORS.quoteToken);
  const { rpc } = fixtureRpc({ override: (to, data) => to === DODO && data === VENUE_SELECTORS.baseToken ? usdtWord : undefined });
  const snapshot = await readVenueQuotes(rpc, { referencePrice: fixture.prices.WHSK });
  const dodo = snapshot.venues.find(({ id }) => id === "dodo")!;
  assert.equal(dodo.verified, false);
  assert.equal(dodo.errors.length, 1);
  assert.match(dodo.errors[0], /base\/quote tokens: expected WHSK\/USDT/);
  assert.equal(dodo.mid, null);
  assert.ok(dodo.quotes.every(({ buy, sell, buyError }) => buy === null && sell === null && buyError === "venue not verified"));
  for (const venue of snapshot.venues.filter(({ id }) => id !== "dodo")) {
    assert.equal(venue.verified, true);
    assert.deepEqual(venue.errors, []);
  }
});

test("a reverting quote fails only its own size and side", async () => {
  const { rpc } = fixtureRpc({
    override: (to, data) => to === WOOF && data.startsWith(VENUE_SELECTORS.getAmountOut) && word(data, 0) === 50_000_000n
      ? { error: "execution reverted" }
      : undefined,
  });
  const snapshot = await readVenueQuotes(rpc, { referencePrice: fixture.prices.WHSK });
  const woof = snapshot.venues.find(({ id }) => id === "woof")!;
  assert.equal(woof.verified, true);
  assert.deepEqual(woof.errors, ["buy 50 USDT: RPC 3: execution reverted"]);
  assert.equal(woof.quotes[1].buy, null);
  assert.equal(woof.quotes[1].buyError, "RPC 3: execution reverted");
  assert.ok(woof.quotes[1].sell && woof.quotes[0].buy && woof.quotes[2].buy);
});

test("without a reference price the sells are sized at the HSKSwap mid of the same block", async () => {
  const { rpc, seen } = fixtureRpc({
    // Sells sized at the mid were not recorded; answer them with a recognisable amount.
    override: (to, data) => {
      if (to === QUOTER && addressArg(data, 0) === WHSK.address.toLowerCase()) return words(7n, 1n, 0n, 1n);
      if (to === DODO && data.startsWith(VENUE_SELECTORS.querySellBase)) return words(7n, 0n);
      if (to === WOOF && data.startsWith(VENUE_SELECTORS.getAmountOut) && addressArg(data, 1) === WHSK.address.toLowerCase()) return words(7n);
      return undefined;
    },
  });
  const snapshot = await readVenueQuotes(rpc, { referencePrice: null, sizesUsdt: [20] });
  assert.equal(seen.posts, 3, "block number, slot0 for sizing, then the batch");
  assert.equal(snapshot.sizingSource, "hskswap-mid");
  assert.equal(snapshot.referencePrice, null);
  const mid = snapshot.venues[0].mid!;
  assert.equal(snapshot.sizingPrice, mid);
  const expectedSell = whskForUsdt(20_000_000n, mid).toString();
  for (const venue of snapshot.venues) {
    assert.deepEqual(venue.errors, [], venue.id);
    assert.equal(venue.quotes[0].sell?.amountInRaw, expectedSell);
  }
});

test("exact second legs are quoted in one batch at the snapshot block", async () => {
  const { rpc, seen } = fixtureRpc();
  const snapshot = await readVenueQuotes(rpc, { referencePrice: fixture.prices.WHSK });
  const bought = snapshot.venues[1].quotes[0].buy!.amountOutRaw;
  seen.posts = 0;
  const legs = await readSellLegs(rpc, snapshot, [
    { venue: "hskswap", whskInRaw: bought },
    { venue: "woof", whskInRaw: bought },
    { venue: "hyperindex", whskInRaw: bought },
    { venue: "dodo", whskInRaw: "0" },
  ]);
  assert.equal(seen.posts, 1);
  assert.ok(legs.slice(0, 3).every(({ usdtOutRaw, error }) => error === null && BigInt(usdtOutRaw!) > 0n));
  const { reserve0, reserve1 } = decodeReserves(recordedResult(HYPERINDEX, VENUE_SELECTORS.getReserves));
  assert.equal(legs[2].usdtOutRaw, v2AmountOut(BigInt(bought), reserve0, reserve1).toString());
  assert.deepEqual(legs[3], { venue: "dodo", whskInRaw: "0", usdtOutRaw: null, error: "sell amount must be positive" });
});
