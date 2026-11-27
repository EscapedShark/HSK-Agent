import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUTO_GAP_DEFAULTS } from '../../src/autogap/config.ts';
import { applyAutoGapFill, createAutoGapState, decideAutoGap } from '../../src/autogap/decide.ts';
import type { AutoGapConfig, AutoGapContext, AutoGapFill, AutoGapState } from '../../src/autogap/types.ts';
import { usdtToRaw } from '../../src/orders/amounts.ts';
import type { QuoteProvider } from '../../src/orders/quotes.ts';
import type { Snapshot } from '../../src/orders/types.ts';

const TOKEN_SCALE = 10n ** 18n;
const CONFIG = { ...AUTO_GAP_DEFAULTS, enabled: true };
const CONTEXT: AutoGapContext = {
  enginePaused: false, contractPaused: false, risk: { allowed: true, reasons: [] },
  operatorGasOk: true, userOrderActive: {},
};
const SNAPSHOT: Snapshot = {
  asset: 'WETH', timestampMs: 0, block: '0x2', poolMid: 1, refMid: 1,
  referenceReliable: true, prevPoolMid: 1,
};
const NOW_MS = 120_000;

function quotesAt(reference = 1, buyMultiplier = 10_100n, sellMultiplier = 10_100n): QuoteProvider {
  const refRaw = usdtToRaw(reference);
  return {
    async quoteBuy(_asset, input) { return input * TOKEN_SCALE * buyMultiplier / (refRaw * 10_000n); },
    async quoteSell(_asset, input) { return input * refRaw * sellMultiplier / (TOKEN_SCALE * 10_000n); },
  };
}

function buyFill(tokens: bigint, costUsdt: number, timestampMs = 0): AutoGapFill {
  return {
    orderId: 'autogap:WETH', side: 'buy', reasonCode: 'ENTRY_EDGE_ACCEPTED',
    amountInRaw: usdtToRaw(costUsdt), amountOutRaw: tokens * TOKEN_SCALE,
    timestampMs, block: '0x1', effectivePrice: costUsdt / Number(tokens),
    refPriceAtDecision: 1, edgeBps: 100,
  };
}

function held(tokens = 70n, costUsdt = 70): AutoGapState {
  return applyAutoGapFill(createAutoGapState(), buyFill(tokens, costUsdt));
}

function decide({
  state = createAutoGapState(), config, context, snapshot, nowMs = NOW_MS, quotes = quotesAt(),
}: {
  state?: AutoGapState;
  config?: Partial<AutoGapConfig>;
  context?: Partial<AutoGapContext>;
  snapshot?: Partial<Snapshot>;
  nowMs?: number;
  quotes?: QuoteProvider;
} = {}) {
  return decideAutoGap('WETH', state, { ...CONFIG, ...config }, { ...SNAPSHOT, ...snapshot },
    quotes, { ...CONTEXT, ...context }, nowMs);
}

test('pre-trade gates reject before requesting a quote', async (t) => {
  const cases = [
    ['AUTO_GAP_DISABLED', { config: { enabled: false } }],
    ['SNAPSHOT_ASSET_MISMATCH', { snapshot: { asset: 'WBTC' } }],
    ['REFERENCE_MISSING', { snapshot: { refMid: null } }],
    ['REFERENCE_MISSING', { snapshot: { refMid: Number.NaN } }],
    ['REFERENCE_UNRELIABLE', { snapshot: { referenceReliable: false } }],
    ['POOL_MISSING', { snapshot: { poolMid: 0 } }],
    ['POOL_JUMP', { snapshot: { poolMid: 1.0301 } }],
    ['POOL_JUMP', { snapshot: { poolMid: 0.9699 } }],
    ['ENGINE_PAUSED', { context: { enginePaused: true } }],
    ['CONTRACT_PAUSED', { context: { contractPaused: true } }],
    ['RISK_BLOCKED', { context: { risk: { allowed: false, reasons: ['daily_loss_limit'] } } }],
    ['GAS_LOW', { context: { operatorGasOk: false } }],
    ['FILL_COOLDOWN', { context: { lastFillAtMs: NOW_MS - 9_999 } }],
    ['BLOCK_MISSING', { snapshot: { block: null } }],
    ['SAME_BLOCK', { context: { lastFillBlock: SNAPSHOT.block! } }],
    ['DAILY_LIMIT_REACHED', { context: { dailyRemainingUsdt: 0 } }],
    ['DAILY_LIMIT_REACHED', { context: { dailySwapsRemaining: 0 } }],
  ] satisfies [string, NonNullable<Parameters<typeof decide>[0]>][];
  let quoteCalls = 0;
  const quotes: QuoteProvider = {
    async quoteBuy() { quoteCalls++; return 0n; },
    async quoteSell() { quoteCalls++; return 0n; },
  };
  for (const [reasonCode, inputs] of cases) {
    await t.test(reasonCode, async () => {
      const decision = await decide({ ...inputs, quotes });
      assert.equal(decision.action, 'wait');
      assert.equal(decision.reasonCode, reasonCode);
      assert.equal(decision.amountInRaw, 0n);
      assert.equal(decision.minAmountOutRaw, 0n);
      assert.equal(decision.expectedOutRaw, 0n);
      assert.ok(decision.reasonText.length > 0);
    });
  }
  assert.equal(quoteCalls, 0);
  const atBoundary = await decide({
    snapshot: { poolMid: 1.03 }, context: { lastFillAtMs: NOW_MS - 10_000 },
  });
  assert.equal(atBoundary.action, 'buy');
});

test('clips respect contract input and daily USDT limits', async () => {
  const buy = await decide({ context: { contractCapUsdt: 45, contractCapInRaw: usdtToRaw(35), dailyRemainingUsdt: 25 } });
  assert.equal(buy.action, 'buy');
  assert.equal(buy.amountInRaw, usdtToRaw(20));

  const sell = await decide({ state: held(), context: { dailyRemainingUsdt: 30 } });
  assert.equal(sell.action, 'sell');
  assert.equal(sell.amountInRaw, 20n * TOKEN_SCALE);
  assert.ok(sell.expectedOutRaw <= usdtToRaw(30));

  const unavailable = await decide({ context: { contractCapUsdt: 0 } });
  assert.equal(unavailable.reasonCode, 'CLIP_UNAVAILABLE');
  const uncapped = await decide({ context: { contractCapUsdt: Infinity } });
  assert.equal(uncapped.amountInRaw, usdtToRaw(50));
});

test('a user order for the asset blocks entries and urgent exits', async () => {
  const context = { userOrderActive: { WETH: true } };
  const entryBlocked = await decide({ context });
  assert.equal(entryBlocked.reasonCode, 'USER_ORDER_ACTIVE');
  assert.equal(entryBlocked.action, 'wait');
  const stopBlocked = await decide({ state: held(), context, snapshot: { refMid: 0.96 }, quotes: quotesAt(0.96) });
  assert.equal(stopBlocked.reasonCode, 'USER_ORDER_ACTIVE');
  assert.equal(stopBlocked.action, 'wait');
  assert.equal((await decide({ context: { userOrderActive: { WBTC: true } } })).action, 'buy');
});

test('per-asset cooldown follows fills and the explicit decision clock', async () => {
  const state = held();
  const during = await decide({ state, nowMs: CONFIG.cooldownMs - 1 });
  assert.equal(during.reasonCode, 'FILL_COOLDOWN');
  const atBoundary = await decide({ state, nowMs: CONFIG.cooldownMs });
  assert.equal(atBoundary.action, 'sell');
  const sameBlock = await decide({ state, snapshot: { block: '0x1' } });
  assert.equal(sameBlock.reasonCode, 'SAME_BLOCK');
});

test('a stop at the inclusive trigger beats both hold exits and take profit', async () => {
  const state = held();
  const nowMs = CONFIG.hardUnwindMs + 1;
  const snapshot = { refMid: 0.97 };
  const rich = await decide({ state, nowMs, snapshot, quotes: quotesAt(0.97) });
  assert.equal(rich.action, 'sell');
  assert.equal(rich.reasonCode, 'STOP_EDGE_ACCEPTED');
  assert.equal(rich.thresholdBps, -100);

  const exact = await decide({ state, nowMs, snapshot, quotes: quotesAt(0.97, 10_100n, 9_900n) });
  assert.equal(exact.action, 'sell');
  assert.equal(exact.reasonCode, 'STOP_EDGE_ACCEPTED');
  assert.equal(exact.amountInRaw, 50n * TOKEN_SCALE);
  assert.equal(exact.expectedOutRaw, usdtToRaw(48.015));
  assert.equal(exact.minAmountOutRaw, exact.expectedOutRaw);

  let buyCalls = 0;
  const blocked = await decide({
    state, snapshot,
    quotes: { ...quotesAt(0.97, 10_100n, 9_899n), async quoteBuy() { buyCalls++; return TOKEN_SCALE; } },
  });
  assert.equal(blocked.action, 'wait');
  assert.equal(blocked.reasonCode, 'EDGE_BELOW_THRESHOLD');
  assert.equal(blocked.thresholdBps, -100);
  assert.equal(buyCalls, 0);
});

test('hold-time exits use the first sample past each deadline and outrank take profit', async () => {
  const state = held();
  for (const [nowMs, reasonCode, threshold] of [
    [CONFIG.maxHoldMs, 'TAKE_PROFIT_EDGE_ACCEPTED', 80],
    [CONFIG.maxHoldMs + 1, 'SOFT_UNWIND_EDGE_ACCEPTED', -30],
    [CONFIG.hardUnwindMs, 'SOFT_UNWIND_EDGE_ACCEPTED', -30],
    [CONFIG.hardUnwindMs + 1, 'HARD_UNWIND_EDGE_ACCEPTED', -100],
  ] as const) {
    const decision = await decide({ state, nowMs });
    assert.equal(decision.action, 'sell');
    assert.equal(decision.reasonCode, reasonCode);
    assert.equal(decision.thresholdBps, threshold);
  }

  const discounted = quotesAt(1, 10_100n, 9_950n);
  const softWaiting = await decide({ state, nowMs: CONFIG.maxHoldMs + 1, quotes: discounted });
  assert.equal(softWaiting.action, 'wait');
  assert.equal(softWaiting.thresholdBps, -30);
  const hardSell = await decide({ state, nowMs: CONFIG.hardUnwindMs + 1, quotes: discounted });
  assert.equal(hardSell.action, 'sell');
  assert.equal(hardSell.reasonCode, 'HARD_UNWIND_EDGE_ACCEPTED');
  const softSell = await decide({ state, nowMs: CONFIG.maxHoldMs + 1, quotes: quotesAt(1, 10_100n, 9_970n) });
  assert.equal(softSell.action, 'sell');
  assert.equal(softSell.reasonCode, 'SOFT_UNWIND_EDGE_ACCEPTED');
});

test('take profit precedes a qualifying entry, and a weaker exit can yield to entry', async () => {
  const state = held(40n, 40);
  const takeProfit = await decide({ state, quotes: quotesAt(1, 10_100n, 10_080n) });
  assert.equal(takeProfit.action, 'sell');
  assert.equal(takeProfit.reasonCode, 'TAKE_PROFIT_EDGE_ACCEPTED');
  assert.equal(takeProfit.amountInRaw, state.inventoryRaw);
  assert.equal(takeProfit.minAmountOutRaw, usdtToRaw(40.32));

  const entry = await decide({ state, quotes: quotesAt(1, 10_100n, 10_079n) });
  assert.equal(entry.action, 'buy');
  assert.equal(entry.reasonCode, 'ENTRY_EDGE_ACCEPTED');
});

test('entry tries the exact configured ladder in descending order and accepts raw threshold equality', async () => {
  const calls: bigint[] = [];
  const decision = await decide({
    quotes: {
      ...quotesAt(),
      async quoteBuy(_asset, input) {
        calls.push(input);
        return input * 10n ** 12n * (input === usdtToRaw(20) ? 10_080n : 10_079n) / 10_000n;
      },
    },
  });
  assert.deepEqual(calls, [usdtToRaw(50), usdtToRaw(30), usdtToRaw(20)]);
  assert.equal(decision.action, 'buy');
  assert.equal(decision.amountInRaw, usdtToRaw(20));
  assert.equal(decision.expectedOutRaw, 20_160n * 10n ** 15n);
  assert.equal(decision.minAmountOutRaw, decision.expectedOutRaw);
  assert.ok(Math.abs(decision.edgeBps! - 80) < 1e-9);
  const below = await decide({ quotes: quotesAt(1, 10_079n) });
  assert.equal(below.action, 'wait');
  assert.equal(below.reasonCode, 'EDGE_BELOW_THRESHOLD');
});

test('inventory cap measures quoted tokens at the reference and budget measures outstanding cost', async () => {
  const cheapOnly = quotesAt(1, 10_100n, 9_900n);
  const inventoryCapped = await decide({
    state: held(50n, 50), quotes: cheapOnly,
  });
  assert.equal(inventoryCapped.action, 'buy');
  assert.equal(inventoryCapped.amountInRaw, usdtToRaw(30));
  assert.equal(inventoryCapped.expectedOutRaw, 30_300n * 10n ** 15n);

  const exactInventory = await decide({ config: { maxInventoryUsdt: 50.5 }, quotes: cheapOnly });
  assert.equal(exactInventory.amountInRaw, usdtToRaw(50));
  const noInventoryHeadroom = await decide({ state: held(100n, 80), quotes: cheapOnly });
  assert.equal(noInventoryHeadroom.action, 'wait');
  assert.equal(noInventoryHeadroom.reasonCode, 'INVENTORY_CAP_REACHED');

  const remainingBudget = await decide({
    state: held(75n, 65), config: { maxInventoryUsdt: 200 }, quotes: cheapOnly,
  });
  assert.equal(remainingBudget.action, 'buy');
  assert.equal(remainingBudget.amountInRaw, usdtToRaw(30));
  const noBudgetHeadroom = await decide({
    state: held(100n, 100), config: { maxInventoryUsdt: 200 }, quotes: cheapOnly,
  });
  assert.equal(noBudgetHeadroom.action, 'wait');
  assert.equal(noBudgetHeadroom.reasonCode, 'BUDGET_CAP_REACHED');
});

test('a sell can choose a smaller eligible clip and can clear an owned subminimum remainder', async () => {
  const state = held();
  const sale = await decide({
    state,
    quotes: {
      ...quotesAt(),
      async quoteSell(_asset, input) {
        assert.ok(input <= state.inventoryRaw);
        return input * (input > 30n * TOKEN_SCALE ? 10_079n : 10_100n) / (10n ** 12n * 10_000n);
      },
    },
  });
  assert.equal(sale.action, 'sell');
  assert.equal(sale.amountInRaw, 30n * TOKEN_SCALE);
  const dust = held(3n, 3);
  const clear = await decide({ state: dust });
  assert.equal(clear.action, 'sell');
  assert.equal(clear.amountInRaw, dust.inventoryRaw);
  let sells = 0;
  const empty = await decide({
    quotes: { ...quotesAt(1, 9_000n), async quoteSell() { sells++; return usdtToRaw(100); } },
  });
  assert.equal(empty.action, 'wait');
  assert.equal(sells, 0);
});

test('minimum output uses the stronger of the raw threshold and the 10 bps quote haircut', async () => {
  const buffered = await decide({ quotes: quotesAt(1, 10_200n) });
  assert.equal(buffered.action, 'buy');
  assert.equal(buffered.minAmountOutRaw, buffered.expectedOutRaw * 9_990n / 10_000n);
  assert.ok(buffered.minAmountOutRaw < buffered.expectedOutRaw);
  const threshold = await decide({ quotes: quotesAt(1, 10_081n) });
  assert.equal(threshold.minAmountOutRaw, 50_400n * 10n ** 15n);
  assert.ok(threshold.minAmountOutRaw < threshold.expectedOutRaw);
});

test('quote failures are represented as waits or skipped in favor of a usable smaller clip', async () => {
  const base = quotesAt();
  const partial = await decide({
    quotes: {
      ...base, async quoteBuy(asset, input) {
        if (input === usdtToRaw(50)) throw new Error('quote unavailable');
        return base.quoteBuy(asset, input);
      },
    },
  });
  assert.equal(partial.amountInRaw, usdtToRaw(30));
  const noQuote = await decide({ quotes: { ...base, async quoteBuy() { return 0n; } } });
  assert.equal(noQuote.reasonCode, 'QUOTE_UNAVAILABLE');
  assert.equal(noQuote.edgeBps, null);
});

test('fills use weighted average cost across partial sells and reset the clock when flat', () => {
  const empty = createAutoGapState();
  const first = applyAutoGapFill(empty, buyFill(20n, 35, 10));
  const second = applyAutoGapFill(first, buyFill(10n, 25, 20));
  const firstSell: AutoGapFill = {
    ...buyFill(1n, 1), side: 'sell', reasonCode: 'TAKE_PROFIT_EDGE_ACCEPTED',
    amountInRaw: 9n * TOKEN_SCALE, amountOutRaw: usdtToRaw(20), timestampMs: 30,
  };
  const partial = applyAutoGapFill(second, firstSell);
  assert.equal(partial.inventoryRaw, 21n * TOKEN_SCALE);
  assert.equal(partial.costBasisUsdtRaw, usdtToRaw(42));
  assert.equal(partial.realizedPnlUsdt, 2);
  assert.equal(partial.openedAtMs, 10);
  assert.equal(partial.lastFillMs, 30);
  assert.equal(partial.fills.length, 3);
  assert.equal(second.inventoryRaw, 30n * TOKEN_SCALE);
  assert.equal(second.costBasisUsdtRaw, usdtToRaw(60));
  assert.equal(first.fills.length, 1);
  assert.deepEqual(empty.fills, []);
  assert.throws(() => applyAutoGapFill(empty, firstSell), RangeError);
  assert.throws(() => applyAutoGapFill(partial, { ...firstSell, amountInRaw: partial.inventoryRaw + 1n }), RangeError);

  const flat = applyAutoGapFill(partial, {
    ...firstSell, amountInRaw: partial.inventoryRaw, amountOutRaw: usdtToRaw(39), timestampMs: 40,
  });
  assert.equal(flat.inventoryRaw, 0n);
  assert.equal(flat.costBasisUsdtRaw, 0n);
  assert.equal(flat.realizedPnlUsdt, -1);
  assert.equal(flat.openedAtMs, null);
  assert.equal(flat.lastFillMs, 40);
  const newLot = applyAutoGapFill(flat, buyFill(10n, 11, 50));
  assert.equal(newLot.openedAtMs, 50);
  assert.equal(newLot.realizedPnlUsdt, -1);
});

test('partial fill basis rounds in raw USDT and full liquidation releases the remainder', () => {
  const position = held(3n, 1);
  const sell: AutoGapFill = {
    ...buyFill(1n, 1), side: 'sell', reasonCode: 'TAKE_PROFIT_EDGE_ACCEPTED',
    amountInRaw: TOKEN_SCALE, amountOutRaw: usdtToRaw(0.4), timestampMs: 10,
  };
  const partial = applyAutoGapFill(position, sell);
  assert.equal(partial.costBasisUsdtRaw, 666_667n);
  assert.ok(Math.abs(partial.realizedPnlUsdt - 0.066667) < 1e-12);
  const flat = applyAutoGapFill(partial, {
    ...sell, amountInRaw: partial.inventoryRaw, amountOutRaw: usdtToRaw(0.8), timestampMs: 20,
  });
  assert.equal(flat.costBasisUsdtRaw, 0n);
  assert.ok(Math.abs(flat.realizedPnlUsdt - 0.2) < 1e-12);
});

test('applying a fill twice is idempotent by transaction hash and rejects invalid receipts', () => {
  const fill = { ...buyFill(5n, 5, 20), txHash: '0xAB' };
  const state = applyAutoGapFill(createAutoGapState(), fill);
  assert.equal(applyAutoGapFill(state, { ...fill, txHash: '0xab' }), state);
  assert.throws(() => applyAutoGapFill(state, { ...fill, amountInRaw: 1n }), RangeError);
  assert.throws(() => applyAutoGapFill(state, buyFill(5n, 5, 19)), RangeError);
  const invalidSide = { ...fill, side: 'unknown' } as unknown as AutoGapFill;
  assert.throws(() => applyAutoGapFill(state, invalidSide), RangeError);
});
