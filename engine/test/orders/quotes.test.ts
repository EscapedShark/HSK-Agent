import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { RpcClient } from "../../src/chain/rpc.ts";
import type { BlockTag, RpcCall, RpcTransport } from "../../src/chain/rpc.ts";
import { ASSETS, QUOTER_V2 } from "../../src/config.ts";
import type { Asset } from "../../src/config.ts";
import { createLiveQuoteProvider, createReplayQuoteProvider, replayQuote } from "../../src/orders/quotes.ts";
import type { ReplayPoolState } from "../../src/orders/quotes.ts";

type FixtureAmounts = { amountInRaw: string; amountOutRaw: string };
type FixturePool = {
  sqrtPriceX96: string;
  liquidity: string;
  quoteBuy100Usdt: FixtureAmounts;
  quoteSellApprox100Usdt: FixtureAmounts;
};

const fixture = JSON.parse(readFileSync(new URL("../fixtures/chain_block_30646775.json", import.meta.url), "utf8")) as {
  blockNumber: number;
  calls: { to: string; data: string; block: BlockTag; result: string }[];
  expected: Record<Asset, FixturePool>;
};

test("one-tick buy and sell output match all six recorded QuoterV2 quotes within 1e-6", async () => {
  const states: Partial<Record<Asset, ReplayPoolState>> = {};
  for (const asset of ASSETS) {
    const state = fixture.expected[asset];
    states[asset] = { sqrtPriceX96: BigInt(state.sqrtPriceX96), liquidity: BigInt(state.liquidity) };
  }
  const quotes = createReplayQuoteProvider(states);
  for (const asset of ASSETS) {
    const { quoteBuy100Usdt: buy, quoteSellApprox100Usdt: sell } = fixture.expected[asset];
    const results = await Promise.all([
      quotes.quoteBuy(asset, BigInt(buy.amountInRaw)),
      quotes.quoteSell(asset, BigInt(sell.amountInRaw)),
    ]);
    for (const [i, expected] of [buy, sell].entries()) {
      const relativeError = Math.abs(Number(results[i]) / Number(expected.amountOutRaw) - 1);
      assert.ok(relativeError <= 1e-6, `${asset} ${i === 0 ? "buy" : "sell"} relative error ${relativeError}`);
    }
    const defaults = createReplayQuoteProvider({ [asset]: { sqrtPriceX96: states[asset]!.sqrtPriceX96 } });
    assert.equal(await defaults.quoteBuy(asset, BigInt(buy.amountInRaw)), results[0]);
  }
});

test("live provider pins exact-input calls to the requested block and surfaces quote failures", async () => {
  const block: BlockTag = `0x${fixture.blockNumber.toString(16)}`;
  const recorded = new Map(fixture.calls.map(({ to, data, result }) => [`${to.toLowerCase()} ${data}`, result]));
  const calls: RpcCall[] = [];
  type Request = RpcCall & { id: number };
  const transport: RpcTransport = async (_url, init) => {
    const payload = JSON.parse(String(init.body)) as Request | Request[];
    function reply(call: Request) {
      calls.push(call);
      assert.equal(call.method, "eth_call");
      const [{ to, data }, tag] = call.params;
      assert.equal(to.toLowerCase(), QUOTER_V2.toLowerCase());
      assert.equal(tag, block);
      const result = recorded.get(`${to.toLowerCase()} ${data}`);
      return result === undefined
        ? { id: call.id, jsonrpc: "2.0", error: { code: -32000, message: "unrecorded quote" } }
        : { id: call.id, jsonrpc: "2.0", result };
    }
    return Response.json(Array.isArray(payload) ? payload.map(reply) : reply(payload));
  };

  const quotes = createLiveQuoteProvider(new RpcClient({ transport, retries: 0 }), block);
  for (const asset of ASSETS) {
    const { quoteBuy100Usdt: buy, quoteSellApprox100Usdt: sell } = fixture.expected[asset];
    assert.equal(await quotes.quoteBuy(asset, BigInt(buy.amountInRaw)), BigInt(buy.amountOutRaw));
    assert.equal(await quotes.quoteSell(asset, BigInt(sell.amountInRaw)), BigInt(sell.amountOutRaw));
  }
  await assert.rejects(quotes.quoteBuy("WETH", 123n), /unrecorded quote/);
  assert.equal(calls.length, 7);
});

test("invalid replay states are rejected and very small output rounds down", async () => {
  const one = 1n << 96n;
  assert.equal(replayQuote("buy", 1n, one, 1_000_000n), 0n);
  assert.throws(() => replayQuote("sell", 0n, one, 1n), RangeError);
  assert.throws(() => replayQuote("buy", 10n, 0n, 1n), RangeError);
  assert.throws(() => replayQuote("buy", 10n, one, 0n), RangeError);
  await assert.rejects(createReplayQuoteProvider({}).quoteSell("WHSK", 1n), /Missing replay pool state/);
});
