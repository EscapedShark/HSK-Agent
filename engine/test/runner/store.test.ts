import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { hashDecision } from '../../src/exec/shadow.ts';
import { createDcaPlan, createSmartOrder } from '../../src/orders/decide.ts';
import type { Decision } from '../../src/orders/types.ts';
import {
  buildScoreboard, CONTRACT_EVIDENCE, openStateStore, SHADOW_EVIDENCE, stringifyJson,
} from '../../src/store/index.ts';
import type { RecordedDecision, RecordedFill } from '../../src/store/index.ts';

const start = Date.parse('2026-11-26T00:00:00Z');
const order = createSmartOrder({
  id: 'smart', asset: 'WETH', side: 'buy', createdAtMs: start, amountInRaw: 100_000_000n,
});
const plan = createDcaPlan({ id: 'plan', asset: 'WBTC', nextRunMs: start, usdtPerPeriodRaw: 50_000_000n });
const fill: RecordedFill = {
  orderId: order.id, asset: order.asset, side: 'buy', strategy: 'user',
  timestampMs: start, block: '0x200', amountInRaw: 100_000_000n, amountOutRaw: 1_010_000_000_000_000_000n,
  effectivePrice: 100 / 1.01, refPriceAtDecision: 100, edgeBps: 100, reasonHash: '0x1234',
  quote: {
    amountInRaw: 100_000_000n, amountOutRaw: 1_010_000_000_000_000_000n,
    details: {
      amountInRaw: '100000000', amountOutRaw: '1010000000000000000',
      sqrtPriceX96After: '1234', initializedTicksCrossed: '0', gasEstimate: '45490', effectivePrice: 100 / 1.01,
    },
  },
  simulated: true, evidence: SHADOW_EVIDENCE, sources: [], usdtOracle: null,
  oracle: { feed: 'ETH/USD', block: '0x1ff', priceUsd: 101, answerRaw: '10100', decimals: '2', updatedAt: '0', ageSeconds: '17' },
};

function decision(timestampMs: number, reasonText: string, action: 'wait' | 'trade' = 'wait'): RecordedDecision {
  const result: Decision = {
    action, reasonCode: action === 'trade' ? 'EDGE_ACCEPTED' : 'EDGE_BELOW_THRESHOLD', reasonText,
    amountInRaw: action === 'trade' ? fill.amountInRaw : 0n,
    minAmountOutRaw: action === 'trade' ? fill.amountOutRaw : 0n,
    expectedOutRaw: action === 'trade' ? fill.amountOutRaw : 0n,
    thresholdBps: 50, edgeBps: action === 'trade' ? 100 : 20,
  };
  return { orderId: order.id, asset: order.asset, strategy: 'user', block: '0x200',
    timestampMs, decision: result, reasonHash: hashDecision(result) };
}

async function stateDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hsk-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('store atomically replaces state and reloads bigint amounts and monitoring evidence', async (t) => {
  const dir = await stateDir(t);
  const store = await openStateStore({ dir, nowMs: start });
  const asset = 'WETH';
  const autoGap = store.state.autoGap[asset];
  await store.commit({
    ...store.state,
    orders: { smart: { ...order, filledInRaw: fill.amountInRaw, filledOutRaw: fill.amountOutRaw, fills: [fill] } },
    plans: { plan },
    reports: { smart: { arrivalReference: 100, immediateQuote: { amountInRaw: 100_000_000n, amountOutRaw: 1n } } },
    autoGap: { ...store.state.autoGap, [asset]: {
      config: { ...autoGap.config, enabled: true },
      state: { ...autoGap.state, inventoryRaw: 5n, costBasisUsdtRaw: 6n },
    } },
  }, { fill, decisions: [decision(start, '成交', 'trade')] });
  const previous = await readFile(join(dir, 'orders.json'), 'utf8');
  assert.equal(JSON.parse(previous).orders.smart.filledOutRaw, '1010000000000000000');
  await store.commit({ ...store.state, risk: { ...store.state.risk, killSwitch: true } });
  assert.notEqual(await readFile(join(dir, 'orders.json'), 'utf8'), previous);
  assert.deepEqual((await readdir(dir)).sort(), ['autogap.json', 'decisions.jsonl', 'fills.jsonl', 'orders.json']);

  const loaded = await openStateStore({ dir, nowMs: start + 60_000 });
  assert.deepEqual(loaded.state, store.state);
  assert.deepEqual(loaded.fills, [fill]);
});

test('store keeps one wait per order per minute across reloads and retains the latest decision', async (t) => {
  const dir = await stateDir(t);
  let store = await openStateStore({ dir, nowMs: start });
  const initialWait = decision(start, 'first');
  const trade = decision(start + 10_000, 'trade', 'trade');
  await store.commit(store.state, { decisions: [initialWait, trade] });
  store = await openStateStore({ dir, nowMs: start + 15_000 });
  const secondWait = decision(start + 20_000, 'latest');
  await store.commit(store.state, { decisions: [secondWait] });
  assert.deepEqual(store.state.lastDecisions.smart, secondWait);
  const nextMinute = decision(start + 60_000, 'new minute');
  await store.commit(store.state, { decisions: [nextMinute] });
  assert.equal(await readFile(join(dir, 'decisions.jsonl'), 'utf8'),
    [initialWait, trade, nextMinute].map((record) => `${stringifyJson(record)}\n`).join(''));
});

test('store completes an interrupted decision append without duplicating a published fill', async (t) => {
  const dir = await stateDir(t);
  const store = await openStateStore({ dir, nowMs: start });
  const trade = decision(start, '成交', 'trade');
  const fillLine = `${stringifyJson(fill)}\n`;
  const decisionLine = `${stringifyJson(trade)}\n`;
  const { autoGap, ...orders } = store.state;
  await writeFile(join(dir, 'pending.json'), JSON.stringify({
    orders: `${stringifyJson({ ...orders, lastDecisions: { smart: trade } })}\n`,
    autoGap: `${stringifyJson(autoGap)}\n`,
    fills: { offset: 0, data: fillLine }, decisions: { offset: 0, data: decisionLine },
  }));
  await writeFile(join(dir, 'fills.jsonl'), fillLine);
  const partial = Buffer.from(decisionLine);
  // Crash after only the first UTF-8 byte of a character was appended.
  await appendFile(join(dir, 'decisions.jsonl'), partial.subarray(0, partial.indexOf(Buffer.from('成')) + 1));

  const recovered = await openStateStore({ dir, nowMs: start });
  assert.deepEqual(recovered.fills, [fill]);
  assert.deepEqual(recovered.state.lastDecisions.smart, trade);
  assert.equal(await readFile(join(dir, 'decisions.jsonl'), 'utf8'), decisionLine);
  assert.equal(await readFile(join(dir, 'fills.jsonl'), 'utf8'), fillLine);
  assert.ok(!(await readdir(dir)).includes('pending.json'));
});

test('scoreboard totals use contemporaneous reference and weighted trade notionals', () => {
  const sell: RecordedFill = {
    ...fill, side: 'sell', amountInRaw: 2_000_000_000_000_000_000n, amountOutRaw: 198_000_000n,
    effectivePrice: 99, edgeBps: -100, simulated: false, evidence: CONTRACT_EVIDENCE, txHash: '0x42',
  };
  const scoreboard = buildScoreboard([fill, sell]);
  assert.equal(scoreboard.headlineMetric, 'edge vs exchange reference');
  assert.equal(scoreboard.fills[0]!.edgeUsdt, 1);
  assert.deepEqual(scoreboard.fills[0]!.oracle, fill.oracle);
  assert.equal(scoreboard.fills[1]!.edgeUsdt, -2);
  assert.equal(scoreboard.totals.edgeUsdt, -1);
  assert.equal(scoreboard.totals.comparisonNotionalUsdt, 300);
  assert.ok(Math.abs(scoreboard.totals.edgeBps! - (-100 / 3)) < 1e-12);
  assert.equal(scoreboard.simulated.edgeBps, 100);
  assert.equal(scoreboard.live.edgeBps, -100);
  assert.equal(buildScoreboard([]).totals.edgeBps, null);
});
