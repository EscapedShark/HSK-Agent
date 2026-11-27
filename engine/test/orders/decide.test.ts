import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assetAmountAtPrice, usdtToRaw } from '../../src/orders/amounts.ts';
import {
  advanceDcaPlan, applyDecision, applyFill, candidateSizes, createDcaPlan, createSmartOrder,
  createStopOrder, dcaDue, decide, thresholdBps,
} from '../../src/orders/decide.ts';
import type { QuoteProvider } from '../../src/orders/quotes.ts';
import type { DecisionContext, Fill, ReasonCode, SmartOrder, Snapshot } from '../../src/orders/types.ts';

const HOUR_MS = 3_600_000;
const SNAPSHOT: Snapshot = {
  asset: 'WETH', timestampMs: 20_000, block: '0x123', poolMid: 1, refMid: 1, referenceReliable: true, prevPoolMid: 1,
};
const CTX: DecisionContext = { enginePaused: false, contractPaused: false, risk: { allowed: true, reasons: [] }, operatorGasOk: true };
const ORDER = createSmartOrder({ id: 'buy-1', asset: 'WETH', side: 'buy', amountInRaw: usdtToRaw(100), createdAtMs: 0 });
const WETH_PER_USDT_RAW = 10n ** 12n;

function fixedQuotes(buyFactorBps = 10_060n, sellFactorBps = 10_060n): QuoteProvider {
  return {
    async quoteBuy(_asset, input) { return input * WETH_PER_USDT_RAW * buyFactorBps / 10_000n; },
    async quoteSell(_asset, input) { return input * sellFactorBps / (WETH_PER_USDT_RAW * 10_000n); },
  };
}

function fill(order: SmartOrder, size: number, out: bigint, extra: Partial<Fill> = {}): Fill {
  return { orderId: order.id, timestampMs: 30_000, block: '0x121', amountInRaw: usdtToRaw(size), amountOutRaw: out,
    effectivePrice: 1, refPriceAtDecision: 1, edgeBps: 50, ...extra };
}

test('default urgency schedule interpolates only in the final quarter', () => {
  assert.equal(ORDER.deadlineMs, 24 * HOUR_MS);
  assert.equal(thresholdBps(ORDER, 0), 50);
  assert.equal(thresholdBps(ORDER, 18 * HOUR_MS), 50);
  assert.equal(thresholdBps(ORDER, 19.5 * HOUR_MS), 30);
  assert.equal(thresholdBps(ORDER, 21 * HOUR_MS), 10);
  assert.equal(thresholdBps(ORDER, 24 * HOUR_MS), -30);
  assert.equal(thresholdBps(ORDER, 25 * HOUR_MS), -30);
  const noRamp = createSmartOrder({ ...ORDER, urgencyStartFraction: 1 });
  assert.equal(thresholdBps(noRamp, noRamp.deadlineMs - 1), 50);
  assert.equal(thresholdBps(noRamp, noRamp.deadlineMs), -30);
  assert.throws(() => createSmartOrder({ ...ORDER, worstEdgeBps: 60 }), RangeError);
});

test('candidate ladder respects all limits, removes duplicates and skips subminimum tails', () => {
  assert.deepEqual(candidateSizes(ORDER), [100, 60, 35, 20]);
  assert.deepEqual(candidateSizes(ORDER, { contractCapUsdt: 60 }), [60, 36, 21, 20]);
  assert.deepEqual(candidateSizes(ORDER, { contractCapUsdt: 20 }), [20]);
  assert.deepEqual(candidateSizes({ ...ORDER, filledInRaw: usdtToRaw(81) }), []);
  assert.deepEqual(candidateSizes(ORDER, { contractCapUsdt: 80, dailyRemainingUsdt: 51.5 }), [51.5, 30.9, 20]);
  const amountInRaw = assetAmountAtPrice('WETH', usdtToRaw(100), 2);
  const sell = createSmartOrder({ ...ORDER, side: 'sell', amountInRaw });
  assert.deepEqual(candidateSizes(sell, { poolMid: 2 }), [100, 60, 35, 20]);
  assert.deepEqual(candidateSizes(sell, { poolMid: 2, contractCapInRaw: amountInRaw * 2n / 5n }), [40, 24, 20]);
  assert.deepEqual(candidateSizes(sell), []);
});

test('decide selects the largest passing candidate and admits exact threshold equality', async () => {
  const calls: bigint[] = [];
  const quotes: QuoteProvider = {
    ...fixedQuotes(),
    async quoteBuy(_asset, amount) {
      calls.push(amount);
      return amount * WETH_PER_USDT_RAW * (amount === usdtToRaw(100) ? 10_049n : 10_050n) / 10_000n;
    },
  };
  const decision = await decide(ORDER, SNAPSHOT, quotes, CTX);
  assert.equal(decision.action, 'trade');
  assert.equal(decision.reasonCode, 'EDGE_ACCEPTED');
  assert.equal(decision.amountInRaw, usdtToRaw(60));
  assert.ok(Math.abs(decision.edgeBps! - 50) < 1e-9);
  assert.equal(decision.thresholdBps, 50);
  assert.equal(decision.minAmountOutRaw, decision.expectedOutRaw);
  assert.deepEqual(calls, [usdtToRaw(100), usdtToRaw(60)]);
});

test('minimum out takes the larger integer floor for both buy and sell', async () => {
  const quoteBuffered = await decide(ORDER, SNAPSHOT, fixedQuotes(10_200n), CTX);
  assert.equal(quoteBuffered.expectedOutRaw, 102n * 10n ** 18n);
  assert.equal(quoteBuffered.minAmountOutRaw, quoteBuffered.expectedOutRaw * 9_990n / 10_000n);
  assert.ok(quoteBuffered.minAmountOutRaw < quoteBuffered.expectedOutRaw);
  const thresholdWins = await decide(ORDER, SNAPSHOT, fixedQuotes(), CTX);
  assert.equal(thresholdWins.minAmountOutRaw, 100_500n * 10n ** 15n);
  assert.ok(thresholdWins.minAmountOutRaw < thresholdWins.expectedOutRaw);

  const sell = createSmartOrder({ ...ORDER, side: 'sell', amountInRaw: 50n * 10n ** 18n });
  const sellDecision = await decide(sell, { ...SNAPSHOT, refMid: 2, prevPoolMid: 2, poolMid: 2 }, fixedQuotes(0n, 20_120n), CTX);
  assert.equal(sellDecision.action, 'trade');
  assert.equal(sellDecision.expectedOutRaw, usdtToRaw(100.6));
  assert.equal(sellDecision.minAmountOutRaw, usdtToRaw(100.5));
});

test('pre-trade gates return stable reason codes without quoting', async (t) => {
  const cases: [ReasonCode, Partial<Snapshot>, Partial<DecisionContext>][] = [
    ['SNAPSHOT_ASSET_MISMATCH', { asset: 'WBTC' }, {}],
    ['REFERENCE_MISSING', { refMid: null }, {}],
    ['REFERENCE_UNRELIABLE', { referenceReliable: false }, {}],
    ['POOL_MISSING', { poolMid: null }, {}],
    ['POOL_JUMP', { poolMid: 1.0301 }, {}],
    ['POOL_JUMP', { poolMid: 0.9699 }, {}],
    ['ENGINE_PAUSED', {}, { enginePaused: true }],
    ['CONTRACT_PAUSED', {}, { contractPaused: true }],
    ['RISK_BLOCKED', {}, { risk: { allowed: false, reasons: ['daily loss'] } }],
    ['GAS_LOW', {}, { operatorGasOk: false }],
    ['FILL_COOLDOWN', {}, { lastFillAtMs: 10_001 }],
    ['BLOCK_MISSING', { block: null }, {}],
    ['SAME_BLOCK', {}, { lastFillBlock: SNAPSHOT.block! }],
    ['DAILY_LIMIT_REACHED', {}, { dailyRemainingUsdt: 0 }],
    ['DAILY_LIMIT_REACHED', {}, { dailySwapsRemaining: 0 }],
    ['CLIP_UNAVAILABLE', {}, { contractCapUsdt: 19.9 }],
  ];
  let quoteCalls = 0;
  const quotes: QuoteProvider = {
    async quoteBuy() { quoteCalls++; return 0n; },
    async quoteSell() { quoteCalls++; return 0n; },
  };
  for (const [code, sample, context] of cases) {
    await t.test(code, async () => {
      const result = await decide(ORDER, { ...SNAPSHOT, ...sample }, quotes, { ...CTX, ...context });
      assert.equal(result.action, 'wait');
      assert.equal(result.reasonCode, code);
      assert.equal(result.amountInRaw, 0n);
      assert.equal(result.expectedOutRaw, 0n);
      assert.ok(result.reasonText.length > 0);
    });
  }
  assert.equal(quoteCalls, 0);
  const boundary = await decide(ORDER, { ...SNAPSHOT, poolMid: 1.03 }, fixedQuotes(), { ...CTX, lastFillAtMs: 10_000 });
  assert.equal(boundary.action, 'trade');
});

test('daily sell allowance is checked against quoted proceeds and can choose a smaller tier', async () => {
  const sell = createSmartOrder({ ...ORDER, side: 'sell', amountInRaw: 100n * 10n ** 18n });
  const result = await decide(sell, SNAPSHOT, fixedQuotes(), { ...CTX, dailyRemainingUsdt: 80 });
  assert.equal(result.action, 'trade');
  assert.equal(result.amountInRaw, 48n * 10n ** 18n);
  assert.ok(result.expectedOutRaw <= usdtToRaw(80));
  const tooLittle = await decide(sell, SNAPSHOT, fixedQuotes(), { ...CTX, dailyRemainingUsdt: 20 });
  assert.equal(tooLittle.reasonCode, 'DAILY_LIMIT_REACHED');
});

test('unavailable and below-threshold quotes are distinguished', async () => {
  const quotes: QuoteProvider = { async quoteBuy() { throw new Error('quote timed out'); }, async quoteSell() { return 0n; } };
  const unavailable = await decide(ORDER, SNAPSHOT, quotes, CTX);
  assert.equal(unavailable.action, 'wait');
  assert.equal(unavailable.reasonCode, 'QUOTE_UNAVAILABLE');
  assert.equal(unavailable.edgeBps, null);
  const low = await decide(ORDER, SNAPSHOT, fixedQuotes(10_010n), CTX);
  assert.equal(low.action, 'wait');
  assert.equal(low.reasonCode, 'EDGE_BELOW_THRESHOLD');
  assert.ok(Math.abs(low.edgeBps! - 10) < 1e-9);
});

test('stop triggers on a reliable exchange price despite send gates and remains latched', async () => {
  const stop = createStopOrder({ ...ORDER, amountInRaw: 100n * 10n ** 18n, triggerRefPrice: 0.99 });
  const waiting = await decide(stop, SNAPSHOT, fixedQuotes(), CTX);
  assert.equal(waiting.reasonCode, 'STOP_NOT_TRIGGERED');
  const atTrigger = { ...SNAPSHOT, refMid: 0.99 };
  const unreliable = await decide(stop, { ...atTrigger, referenceReliable: false }, fixedQuotes(), CTX);
  assert.equal(unreliable.reasonCode, 'REFERENCE_UNRELIABLE');

  const trigger = await decide(stop, atTrigger, fixedQuotes(), { ...CTX, enginePaused: true });
  assert.equal(trigger.action, 'trigger');
  assert.equal(trigger.reasonCode, 'STOP_TRIGGERED');
  assert.match(trigger.reasonText, /pool.*lag/i);
  const urgent = applyDecision(stop, trigger);
  assert.equal(stop.triggeredAtMs, undefined);
  assert.equal(urgent.triggeredAtMs, SNAPSHOT.timestampMs);
  const sell = await decide(urgent, SNAPSHOT, fixedQuotes(0n, 9_900n), CTX);
  assert.equal(sell.action, 'trade');
  assert.equal(sell.reasonCode, 'STOP_EDGE_ACCEPTED');
  assert.equal(sell.thresholdBps, -100);
  assert.match(sell.reasonText, /pool.*lag/i);
  const badSell = await decide(urgent, SNAPSHOT, fixedQuotes(0n, 9_899n), CTX);
  assert.equal(badSell.reasonCode, 'EDGE_BELOW_THRESHOLD');
  const windowExpired = await decide(urgent, { ...SNAPSHOT, timestampMs: SNAPSHOT.timestampMs + 15 * 60_000 }, fixedQuotes(), CTX);
  assert.equal(windowExpired.action, 'expire');
  assert.equal(windowExpired.reasonCode, 'STOP_WINDOW_EXPIRED');
  assert.equal(applyDecision(urgent, windowExpired).status, 'expired');
});

test('deadline expires normally or allows a single gated attempt at the worst edge', async () => {
  const atDeadline = { ...SNAPSHOT, timestampMs: ORDER.deadlineMs };
  const expiry = await decide(ORDER, atDeadline, fixedQuotes(), CTX);
  assert.equal(expiry.action, 'expire');
  assert.equal(expiry.reasonCode, 'DEADLINE_EXPIRED');
  const force = createSmartOrder({ ...ORDER, forceCompleteAtDeadline: true, clipMaxUsdt: 60 });
  const terminal = { ...atDeadline, timestampMs: atDeadline.timestampMs + 25_000 };
  const blocked = await decide(force, terminal, fixedQuotes(9_980n), { ...CTX, operatorGasOk: false });
  assert.equal(blocked.action, 'expire');
  assert.equal(blocked.reasonCode, 'GAS_LOW');
  const noPrice = await decide(force, terminal, fixedQuotes(9_969n), CTX);
  assert.equal(noPrice.action, 'expire');
  assert.equal(noPrice.reasonCode, 'EDGE_BELOW_THRESHOLD');
  const attempt = await decide(force, terminal, fixedQuotes(9_970n), CTX);
  assert.equal(attempt.action, 'trade');
  assert.equal(attempt.reasonCode, 'DEADLINE_EDGE_ACCEPTED');
  assert.equal(attempt.thresholdBps, -30);
  assert.equal(attempt.amountInRaw, usdtToRaw(60));
  const spent = applyDecision(force, attempt);
  assert.equal(spent.deadlineAttemptedAtMs, terminal.timestampMs);
  const repeat = await decide(spent, { ...terminal, timestampMs: terminal.timestampMs + 60_000 }, fixedQuotes(), CTX);
  assert.equal(repeat.action, 'expire');
  assert.equal(repeat.reasonCode, 'DEADLINE_ATTEMPT_USED');
  assert.equal(applyFill(spent, fill(spent, 60, attempt.expectedOutRaw, { timestampMs: terminal.timestampMs })).status, 'expired');
});

test('applyFill accounts in raw units, protects against duplicate sends and completes immutably', async () => {
  const first = fill(ORDER, 60, 42n, { txHash: '0xabc' });
  const partial = applyFill(ORDER, first);
  assert.equal(partial.filledInRaw, usdtToRaw(60));
  assert.equal(partial.filledOutRaw, 42n);
  assert.equal(partial.status, 'active');
  assert.deepEqual(partial.fills, [first]);
  assert.deepEqual(ORDER.fills, []);
  assert.equal(ORDER.filledInRaw, 0n);
  assert.equal(applyFill(partial, { ...first, txHash: '0xABC' }), partial);
  assert.throws(() => applyFill(partial, { ...first, amountOutRaw: 43n }), RangeError);
  assert.throws(() => applyFill(partial, fill(ORDER, 41, 1n)), RangeError);
  assert.throws(() => applyFill(partial, { ...first, orderId: 'another-order' }), RangeError);
  const cooldown = await decide(partial, { ...SNAPSHOT, timestampMs: 35_000 }, fixedQuotes(), CTX);
  assert.equal(cooldown.reasonCode, 'FILL_COOLDOWN');
  const sameBlock = await decide(partial, { ...SNAPSHOT, timestampMs: 41_000, block: first.block! }, fixedQuotes(), CTX);
  assert.equal(sameBlock.reasonCode, 'SAME_BLOCK');

  const complete = applyFill(partial, fill(ORDER, 40, 28n, { timestampMs: 41_000 }));
  assert.equal(complete.status, 'completed');
  assert.equal(complete.filledInRaw, ORDER.amountInRaw);
  assert.equal(complete.filledOutRaw, 70n);
  assert.equal(complete.fills.length, 2);
  assert.equal((await decide(complete, SNAPSHOT, fixedQuotes(), CTX)).reasonCode, 'ORDER_INACTIVE');
  assert.equal((await decide({ ...complete, status: 'active' }, SNAPSHOT, fixedQuotes(), CTX)).reasonCode, 'ORDER_FILLED');
  const future = createSmartOrder({ ...ORDER, createdAtMs: SNAPSHOT.timestampMs + 1 });
  assert.equal((await decide(future, SNAPSHOT, fixedQuotes(), CTX)).reasonCode, 'ORDER_NOT_STARTED');
});

test('a late receipt preserves the newest fill gates and the settled status for a partial order', async () => {
  const recentFill = fill(ORDER, 35, 100n, { timestampMs: 80_000, block: '0x456' });
  const lateFill = fill(ORDER, 20, 60n, { timestampMs: 30_000, block: '0x400' });
  const withRecent = applyFill(ORDER, recentFill);
  const withLate = applyFill(withRecent, lateFill);
  assert.deepEqual(withLate.fills, [lateFill, recentFill]);
  const decision = await decide(withLate, { ...SNAPSHOT, timestampMs: 95_000, block: recentFill.block! }, fixedQuotes(), CTX);
  assert.equal(decision.reasonCode, 'SAME_BLOCK');
  const terminal = applyFill({ ...withRecent, status: 'expired' }, lateFill);
  assert.equal(terminal.filledInRaw, usdtToRaw(55));
  assert.equal(terminal.status, 'expired');
});

test('DCA spawns one deterministic buy and advances the cadence without a backlog', () => {
  const plan = createDcaPlan({ id: 'daily', asset: 'WBTC', usdtPerPeriodRaw: usdtToRaw(75), nextRunMs: HOUR_MS,
    childDefaults: { targetEdgeBps: 75 } });
  assert.equal(plan.periodMs, 24 * HOUR_MS);
  assert.equal(plan.windowMs, 20 * HOUR_MS);
  assert.equal(dcaDue(plan, HOUR_MS - 1), null);
  assert.equal(advanceDcaPlan(plan, HOUR_MS - 1), plan);
  const now = 50 * HOUR_MS;
  const child = dcaDue(plan, now)!;
  assert.equal(child.id, `daily:${HOUR_MS}`);
  assert.equal(child.side, 'buy');
  assert.equal(child.asset, 'WBTC');
  assert.equal(child.amountInRaw, usdtToRaw(75));
  assert.equal(child.targetEdgeBps, 75);
  assert.equal(child.worstEdgeBps, -30);
  assert.equal(child.deadlineMs, now + 20 * HOUR_MS);
  const advanced = advanceDcaPlan(plan, now);
  assert.equal(advanced.nextRunMs, 73 * HOUR_MS);
  assert.equal(plan.nextRunMs, HOUR_MS);
  assert.equal(dcaDue(advanced, now), null);
});

test('take-profit and buy-the-dip wait for the exchange price, then run a fresh smart window', async () => {
  const amountInRaw = assetAmountAtPrice('WETH', usdtToRaw(100), 1);
  const takeProfit = createSmartOrder({ id: 'tp-1', asset: 'WETH', side: 'sell', amountInRaw, createdAtMs: 0,
    trigger: { kind: 'take_profit', direction: 'above', refPrice: 1.2, windowMs: 6 * HOUR_MS, expiresAtMs: 48 * HOUR_MS } });
  assert.equal(takeProfit.deadlineMs, 48 * HOUR_MS);
  const below = await decide(takeProfit, { ...SNAPSHOT, refMid: 1.1 }, fixedQuotes(), CTX);
  assert.equal(below.reasonCode, 'TRIGGER_NOT_REACHED');
  assert.equal(below.action, 'wait');

  const reached = await decide(takeProfit, { ...SNAPSHOT, timestampMs: 10 * HOUR_MS, refMid: 1.25 }, fixedQuotes(), CTX);
  assert.equal(reached.action, 'trigger');
  assert.equal(reached.reasonCode, 'CONDITION_TRIGGERED');
  const armed = applyDecision(takeProfit, reached);
  assert.equal(armed.triggeredAtMs, 10 * HOUR_MS);
  assert.equal(armed.deadlineMs, 16 * HOUR_MS);
  // The urgency ramp starts from the trigger, not from when the order was placed.
  assert.equal(thresholdBps(armed, 10 * HOUR_MS + 1), armed.targetEdgeBps);
  const next = await decide(armed, { ...SNAPSHOT, timestampMs: 10 * HOUR_MS + 20_000, refMid: 1.25, poolMid: 1.25 }, fixedQuotes(), CTX);
  assert.notEqual(next.reasonCode, 'TRIGGER_NOT_REACHED');

  const expired = await decide(takeProfit, { ...SNAPSHOT, timestampMs: 48 * HOUR_MS, refMid: 1.1 }, fixedQuotes(), CTX);
  assert.deepEqual([expired.action, expired.reasonCode], ['expire', 'TRIGGER_EXPIRED']);

  const dip = createSmartOrder({ id: 'dip-1', asset: 'WETH', side: 'buy', amountInRaw: usdtToRaw(50), createdAtMs: 0,
    trigger: { kind: 'buy_dip', direction: 'below', refPrice: 0.9, windowMs: HOUR_MS, expiresAtMs: HOUR_MS * 24 } });
  assert.equal((await decide(dip, { ...SNAPSHOT, refMid: 0.95 }, fixedQuotes(), CTX)).reasonCode, 'TRIGGER_NOT_REACHED');
  assert.equal((await decide(dip, { ...SNAPSHOT, refMid: 0.9 }, fixedQuotes(), CTX)).action, 'trigger');
  assert.throws(() => createSmartOrder({ ...dip, side: 'sell', trigger: dip.trigger }), RangeError);
});

test('a trailing stop raises its trigger with each new peak and fires on the pullback', async () => {
  const amountInRaw = assetAmountAtPrice('WETH', usdtToRaw(100), 1);
  let stop = createStopOrder({ id: 'trail-1', asset: 'WETH', amountInRaw, createdAtMs: 0, triggerRefPrice: 1,
    peakRefPrice: 1, trailingBps: 500 });
  assert.equal(stop.triggerRefPrice, 0.95);
  const higher = await decide(stop, { ...SNAPSHOT, refMid: 1.2 }, fixedQuotes(), CTX);
  assert.deepEqual([higher.action, higher.reasonCode, higher.peakRefPrice], ['wait', 'STOP_NOT_TRIGGERED', 1.2]);
  stop = applyDecision(stop, higher);
  assert.equal(stop.peakRefPrice, 1.2);
  assert.ok(Math.abs(stop.triggerRefPrice - 1.14) < 1e-12);
  // A lower price never lowers the trigger.
  const dipBack = await decide(stop, { ...SNAPSHOT, refMid: 1.15 }, fixedQuotes(), CTX);
  assert.equal(dipBack.peakRefPrice, undefined);
  assert.equal(applyDecision(stop, dipBack), stop);
  const fired = await decide(stop, { ...SNAPSHOT, refMid: 1.13 }, fixedQuotes(), CTX);
  assert.deepEqual([fired.action, fired.reasonCode], ['trigger', 'STOP_TRIGGERED']);
  assert.throws(() => createStopOrder({ id: 'x', asset: 'WETH', amountInRaw, createdAtMs: 0, triggerRefPrice: 1,
    peakRefPrice: 1, trailingBps: 10 }), RangeError);
});
