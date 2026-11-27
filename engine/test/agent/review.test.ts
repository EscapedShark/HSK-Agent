import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AUTOPILOT_BOUNDS, createReviewer, validateProposal, withinAutopilot,
} from '../../src/agent/review.ts';
import type { Completer, Probe, ReviewDeps } from '../../src/agent/review.ts';
import { createReviewRoutes } from '../../src/api/review.ts';
import { RequestError } from '../../src/api/request.ts';

const CURRENT = {
  enabled: true, entryEdgeBps: 80, takeProfitEdgeBps: 80, clipUsdt: 50, maxInventoryUsdt: 100,
  cooldownMs: 60_000, stopLossBps: 300,
};
const text = (en: string) => ({ en, zh: `中文 ${en}`, ko: `한국어 ${en}` });
const nulls = { enabled: null, entryEdgeBps: null, takeProfitEdgeBps: null, clipUsdt: null, maxInventoryUsdt: null,
  cooldownMinutes: null, stopLossBps: null };

function output(proposals: object[] = []) {
  return { riskLevel: 'watch', headline: text('WBTC is waiting to sell.'), observations: [text('Gap is -312 bps.')], proposals };
}

function fakeDeps(overrides: Partial<ReviewDeps> = {}) {
  const applied: unknown[] = [];
  let probe: Probe = { nowMs: 0, fillCount: 0, assets: {} };
  const deps: ReviewDeps = {
    probe: () => probe,
    snapshot: async () => ({ evidence: 'mainnet live, read-only', assets: { WBTC: { gapBps: -312 } } }),
    settings: () => ({ ...CURRENT }),
    apply: async (asset, changes) => { applied.push([asset, changes]); return {}; },
    ...overrides,
  };
  return { deps, applied, setProbe: (next: Probe) => { probe = next; } };
}

function fakeCompleter(responses: unknown[]) {
  const calls: { messages: unknown[]; name: string }[] = [];
  const completer: Completer = {
    model: 'fake-model',
    async completeJson(messages, name) {
      calls.push({ messages: [...messages], name });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { completer, calls };
}

test('proposals convert to engine units and drop no-ops, out-of-range values and clips above the cap', () => {
  assert.deepEqual(validateProposal({ asset: 'WBTC', reason: text('stuck'), changes: {
    ...nulls, takeProfitEdgeBps: 0, cooldownMinutes: 30, entryEdgeBps: 80,
  } }, CURRENT), { asset: 'WBTC', reason: text('stuck'), changes: { takeProfitEdgeBps: 0, cooldownMs: 1_800_000 } });
  assert.equal(validateProposal({ asset: 'WBTC', reason: text('x'), changes: { ...nulls, entryEdgeBps: 80 } }, CURRENT), null);
  assert.equal(validateProposal({ asset: 'WBTC', reason: text('x'), changes: { ...nulls, entryEdgeBps: 5000 } }, CURRENT), null);
  assert.equal(validateProposal({ asset: 'WBTC', reason: text('x'), changes: { ...nulls, stopLossBps: 150.5 } }, CURRENT), null);
  assert.equal(validateProposal({ asset: 'WBTC', reason: text('x'), changes: { ...nulls, clipUsdt: 60, maxInventoryUsdt: 40 } }, CURRENT), null);
  assert.equal(validateProposal({ asset: 'DOGE', reason: text('x'), changes: { ...nulls, enabled: false } }, CURRENT), null);
  assert.equal(validateProposal({ asset: 'WBTC', reason: { en: '' }, changes: { ...nulls, enabled: false } }, CURRENT), null);
  // Missing languages fall back to English.
  assert.deepEqual(validateProposal({ asset: 'WETH', reason: { en: 'off' }, changes: { ...nulls, enabled: false } }, CURRENT)?.reason,
    { en: 'off', zh: 'off', ko: 'off' });
});

test('the autopilot may switch assets off and tune within bounds, but never switch them on', () => {
  assert.equal(withinAutopilot({ enabled: false }), true);
  assert.equal(withinAutopilot({ enabled: true }), false);
  assert.equal(withinAutopilot({ entryEdgeBps: AUTOPILOT_BOUNDS.entryEdgeBps[1] }), true);
  assert.equal(withinAutopilot({ entryEdgeBps: AUTOPILOT_BOUNDS.entryEdgeBps[1] + 1 }), false);
  assert.equal(withinAutopilot({ clipUsdt: 30, cooldownMs: 30 * 60_000 }), true);
  assert.equal(withinAutopilot({ stopLossBps: 900 }), false);
});

test('a review records its input hash, persists, supersedes older suggestions and survives a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const { deps, applied } = fakeDeps();
  const proposal = { asset: 'WBTC', reason: text('Pool is 3.1% below the exchange.'), changes: { ...nulls, takeProfitEdgeBps: 0 } };
  const { completer, calls } = fakeCompleter([output([proposal]), output([proposal])]);
  let clock = 1_000;
  const reviewer = createReviewer({ dir, now: () => clock, createCompleter: () => completer });
  reviewer.attach(deps);

  const first = await reviewer.run('manual');
  assert.ok(first);
  assert.equal(first.model, 'fake-model');
  assert.equal(first.evidence, 'mainnet live, read-only');
  assert.equal(first.proposals[0].status, 'pending');
  assert.equal(first.proposals[0].withinAutopilot, true);
  const input = String((calls[0].messages[1] as { content: string }).content);
  assert.equal(first.inputHash, createHash('sha256').update(input).digest('hex'));
  assert.match(input, /"previousReview":null/);

  clock = 2_000;
  const second = await reviewer.run('manual');
  assert.match(String((calls[1].messages[1] as { content: string }).content), /"previousReview":\{/);
  assert.equal((await reviewer.list()).reviews[1].proposals[0].status, 'superseded');

  await reviewer.decide(second!.id, 0, 'apply');
  assert.deepEqual(applied, [['WBTC', { takeProfitEdgeBps: 0 }]]);
  await assert.rejects(reviewer.decide(second!.id, 0, 'dismiss'), /not pending/);

  const restarted = createReviewer({ dir, now: () => clock, createCompleter: () => null });
  const { reviews } = await restarted.list();
  assert.deepEqual(reviews.map(review => review.proposals[0].status), ['applied', 'superseded']);
  const lines = (await readFile(join(dir, 'reviews.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).type);
  assert.deepEqual(lines, ['review', 'decision', 'review', 'decision']);
});

test('with the autopilot on, only proposals inside the bounds are applied automatically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const { deps, applied } = fakeDeps();
  const { completer } = fakeCompleter([output([
    { asset: 'WBTC', reason: text('tighten'), changes: { ...nulls, entryEdgeBps: 120 } },
    { asset: 'WETH', reason: text('wider stop'), changes: { ...nulls, stopLossBps: 900 } },
  ])]);
  const reviewer = createReviewer({ dir, createCompleter: () => completer });
  reviewer.attach(deps);
  await reviewer.setAutopilot(true);
  const review = await reviewer.run('manual');
  assert.deepEqual(review?.proposals.map(item => item.status), ['auto_applied', 'pending']);
  assert.deepEqual(applied, [['WBTC', { entryEdgeBps: 120 }]]);
  assert.equal(JSON.parse(await readFile(join(dir, 'autopilot.json'), 'utf8')).enabled, true);
});

test('reviews persist pre-gas comparisons and only block autopilot below the replay threshold', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const checked: unknown[] = [];
  const { deps, applied } = fakeDeps({ backtest: async (asset, changes) => {
    checked.push([asset, changes]);
    if (asset === 'WHSK') throw new Error('data unavailable');
    const deltaTotalUsdt = asset === 'WETH' ? -0.51 : -0.5;
    return {
      current: { totalPnlUsdt: 0, sells: 12 }, proposed: { totalPnlUsdt: deltaTotalUsdt, sells: 11 }, deltaTotalUsdt,
      period: { from: '2026-11-01T01:00:00Z', to: '2026-11-16T13:00:00Z', samples: 300 },
    };
  } });
  const proposed = ['WETH', 'WBTC', 'WHSK'].map(asset => ({ asset, reason: text('adjust cooldown'),
    changes: { ...nulls, cooldownMinutes: 3 } }));
  const { completer } = fakeCompleter([output(proposed)]);
  const reviewer = createReviewer({ dir, createCompleter: () => completer });
  reviewer.attach(deps);
  await reviewer.setAutopilot(true);
  const review = await reviewer.run('manual');
  assert.ok(review);
  assert.deepEqual(checked, proposed.map(({ asset }) => [asset, { cooldownMs: 180_000 }]));
  const [blocked, boundary, unavailable] = review.proposals;
  assert.deepEqual(blocked.backtest, { currentTotalUsdt: 0, proposedTotalUsdt: -0.51, deltaTotalUsdt: -0.51,
    currentSells: 12, proposedSells: 11, days: 15.5 });
  assert.equal(blocked.replayBlockedAutopilot, true);
  assert.equal(unavailable.backtest, null);
  assert.deepEqual([blocked, boundary, unavailable].map(item => [item.replayGate, item.status]), [
    ['failed', 'pending'], ['passed', 'auto_applied'], ['unavailable', 'auto_applied'],
  ]);
  assert.deepEqual(applied, checked.slice(1));
  const restarted = createReviewer({ dir, createCompleter: () => null });
  assert.deepEqual((await restarted.latest()).review?.proposals[0], blocked);
  await reviewer.decide(review.id, 0, 'apply');
  assert.deepEqual(applied.at(-1), checked[0]);
});

test('enabled-only and invalid proposals do not run a replay, and empty history is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const checked: string[] = [];
  const { deps, applied } = fakeDeps({ backtest: async asset => {
    checked.push(asset);
    return { current: { totalPnlUsdt: 0, sells: 0 }, proposed: { totalPnlUsdt: 0, sells: 0 }, deltaTotalUsdt: 0,
      period: { from: null, to: null, samples: 0 } };
  } });
  const { completer } = fakeCompleter([output([
    { asset: 'WETH', reason: text('disable'), changes: { ...nulls, enabled: false } },
    { asset: 'WHSK', reason: text('invalid'), changes: { ...nulls, entryEdgeBps: 9000 } },
    { asset: 'WBTC', reason: text('adjust'), changes: { ...nulls, entryEdgeBps: 100 } },
  ])]);
  const reviewer = createReviewer({ dir, createCompleter: () => completer });
  reviewer.attach(deps);
  const review = await reviewer.run();
  assert.deepEqual(checked, ['WBTC']);
  assert.deepEqual(review?.proposals.map(item => [item.asset, item.replayGate, item.backtest]), [
    ['WETH', 'unavailable', null], ['WBTC', 'unavailable', null],
  ]);
  assert.deepEqual(applied, []);
});

test('missing keys, provider errors and invalid output are reported without a review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const { deps } = fakeDeps();
  const noKey = createReviewer({ dir, createCompleter: () => null });
  noKey.attach(deps);
  assert.equal(await noKey.run('manual'), null);
  assert.equal((await noKey.latest()).status.lastFailure?.error, 'no_api_key');

  const { completer } = fakeCompleter([{ riskLevel: 'normal', headline: { en: '' } }]);
  const invalid = createReviewer({ dir, createCompleter: () => completer });
  invalid.attach(deps);
  assert.equal(await invalid.run('manual'), null);
  assert.equal((await invalid.latest()).status.lastFailure?.error, 'invalid_output');
  assert.equal((await invalid.latest()).review, null);
});

test('reviews start after the first delay, respect spacing and fire on price moves and the schedule', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  let clock = 0;
  const responses: unknown[] = Array.from({ length: 5 }, () => output());
  const { completer, calls } = fakeCompleter(responses);
  const { deps, setProbe } = fakeDeps();
  const reviewer = createReviewer({ dir, now: () => clock, createCompleter: () => completer,
    firstDelayMs: 60_000, minSpacingMs: 600_000, intervalMs: 3_600_000 });
  reviewer.attach(deps);
  await reviewer.list();
  const tick = async (t: number, refMid = 100) => {
    clock = t;
    setProbe({ nowMs: t, fillCount: 0, assets: { WETH: { refMid, gapBps: 10, openedAtMs: null } } });
    reviewer.afterTick();
    await reviewer.idle();
  };
  await tick(30_000);
  assert.equal(calls.length, 0);
  await tick(61_000);
  assert.equal(calls.length, 1);
  assert.equal((await reviewer.latest()).review?.trigger, 'startup');
  // Prices sampled once a minute; a 2% move within the hour triggers once spacing allows.
  for (let minute = 2; minute <= 50; minute++) await tick(minute * 60_000, 100);
  await tick(51 * 60_000, 102);
  assert.equal(calls.length, 2);
  assert.equal((await reviewer.latest()).review?.trigger, 'price_move');
  await tick(52 * 60_000, 102);
  assert.equal(calls.length, 2);
  await tick((51 + 61) * 60_000, 102);
  assert.equal(calls.length, 3);
  assert.equal((await reviewer.latest()).review?.trigger, 'schedule');
});

test('review routes need a running reviewer and validate the autopilot body and proposal paths', async () => {
  const none = createReviewRoutes(undefined);
  await assert.rejects(none('/api/agent/reviews/latest')!.run({}), (error: RequestError) => error.status === 503);
  const calls: unknown[] = [];
  const reviewer = {
    list: async () => ({ list: true }), latest: async () => ({ latest: true }),
    run: async (trigger: string) => { calls.push(['run', trigger]); return null; },
    decide: async (...args: unknown[]) => { calls.push(['decide', ...args]); return {}; },
    setAutopilot: async (on: boolean) => { calls.push(['autopilot', on]); return { autopilot: on }; },
  } as unknown as Parameters<typeof createReviewRoutes>[0];
  const find = createReviewRoutes(reviewer);
  assert.equal(find('/api/agent/reviews')?.method, 'GET');
  assert.deepEqual(await find('/api/agent/reviews/run')!.run({}), { latest: true });
  await assert.rejects(find('/api/agent/autopilot')!.run({ enabled: 'yes' }), (error: RequestError) => error.status === 400);
  assert.deepEqual(await find('/api/agent/autopilot')!.run({ enabled: true }), { autopilot: true });
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  assert.deepEqual(await find(`/api/agent/reviews/${id}/proposals/1/dismiss`)!.run({}), { latest: true });
  assert.equal(find(`/api/agent/reviews/${id}/proposals/1/delete`), undefined);
  assert.equal(find('/api/agent/reviews/not-an-id/proposals/1/apply'), undefined);
  assert.deepEqual(calls, [['run', 'manual'], ['autopilot', true], ['decide', id, 1, 'dismiss']]);
});
