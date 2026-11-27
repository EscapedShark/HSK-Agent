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
import { createReviewDeps, createReviewRoutes } from '../../src/api/review.ts';
import { RequestError } from '../../src/api/request.ts';
import { applyAutoGapSettings } from '../../src/api/runner.ts';
import { compareAutoGap } from '../../src/autogap/backtest.ts';
import { AUTO_GAP_DEFAULTS } from '../../src/autogap/config.ts';
import { ENGINE_DIR } from '../../src/config.ts';
import { createRunner } from '../../src/runner/engine.ts';
import { openStateStore } from '../../src/store/index.ts';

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
    withState: work => work(),
    applyLocked: async (asset, changes) => { applied.push([asset, changes]); },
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
    const deltaTotalUsdt = asset === 'WETH' ? -0.5067 : -0.5;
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
  const individual = proposed.map(({ asset }) => [asset, { cooldownMs: 180_000 }]);
  assert.deepEqual(checked, [...individual, ...individual.slice(1)]);
  const [blocked, boundary, unavailable] = review.proposals;
  assert.deepEqual(blocked.backtest, { currentTotalUsdt: 0, proposedTotalUsdt: -0.5067, deltaTotalUsdt: -0.5067,
    currentSells: 12, proposedSells: 11, days: 15.5 });
  assert.equal(blocked.replayBlockedAutopilot, true);
  assert.equal(unavailable.backtest, null);
  assert.deepEqual([blocked, boundary, unavailable].map(item => [item.replayGate, item.status]), [
    ['failed', 'pending'], ['passed', 'auto_applied'], ['unavailable', 'auto_applied'],
  ]);
  assert.deepEqual(applied, individual.slice(1));
  const restarted = createReviewer({ dir, createCompleter: () => null });
  assert.deepEqual((await restarted.latest()).review?.proposals[0], blocked);
  await reviewer.decide(review.id, 0, 'apply');
  assert.deepEqual(applied.at(-1), checked[0]);
});

test('enabled-only proposals show their replay, invalid proposals are dropped and empty history is unavailable', async () => {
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
  assert.deepEqual(checked, ['WETH', 'WBTC']);
  assert.deepEqual(review?.proposals.map(item => [item.asset, item.replayGate, item.backtest]), [
    ['WETH', 'unavailable', null], ['WBTC', 'unavailable', null],
  ]);
  assert.deepEqual(applied, []);
});

function comparison(deltaTotalUsdt = 0) {
  return { current: { totalPnlUsdt: 5, sells: 2 }, proposed: { totalPnlUsdt: 5 + deltaTotalUsdt, sells: 1 },
    deltaTotalUsdt, period: { from: '2026-11-01', to: '2026-11-16', samples: 100 } };
}

test('a queued user disable is preserved and the autopilot gates against the committed settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const store = await openStateStore({ dir: join(dir, 'state') });
  const runner = { ...createRunner({ store }), mode: 'shadow' as const };
  await applyAutoGapSettings(runner, 'WETH', { enabled: true }, Date.now);
  const queued = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const lock = runner.withState(() => release.promise);
  const disable = applyAutoGapSettings(runner, 'WETH', { enabled: false, entryEdgeBps: 90 }, Date.now);
  const deps = createReviewDeps({ runner, now: Date.now, readMarket: () => ({}), readHistory: () => [] });
  const replayed: boolean[] = [];
  const { completer } = fakeCompleter([output([{ asset: 'WETH', changes: { clipUsdt: 30 }, reason: text('smaller clip') }])]);
  const reviewer = createReviewer({ dir, createCompleter: () => completer });
  reviewer.attach({ ...deps,
    withState: work => { queued.resolve(); return runner.withState(work); },
    backtest: async () => { replayed.push(store.state.autoGap.WETH.config.enabled); return comparison(); },
  });
  await reviewer.setAutopilot(true);
  const run = reviewer.run();
  await queued.promise;
  release.resolve();
  await Promise.all([lock, disable]);
  assert.equal((await run)?.proposals[0].status, 'auto_applied');
  assert.deepEqual(replayed, [true, false]);
  const { enabled, entryEdgeBps, clipUsdt } = store.state.autoGap.WETH.config;
  assert.deepEqual({ enabled, entryEdgeBps, clipUsdt }, { enabled: false, entryEdgeBps: 90, clipUsdt: 30 });
});

test('disabling autopilot between assets leaves every later proposal pending', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const { completer } = fakeCompleter([output(['WETH', 'WHSK', 'WBTC'].map(asset => ({
    asset, reason: text('smaller clip'), changes: { clipUsdt: 30 },
  })))]);
  const reviewer = createReviewer({ dir, createCompleter: () => completer });
  const applied: string[] = [];
  reviewer.attach(fakeDeps({ applyLocked: async asset => {
    applied.push(asset);
    await reviewer.setAutopilot(false);
  } }).deps);
  await reviewer.setAutopilot(true);
  assert.deepEqual((await reviewer.run())?.proposals.map(p => p.status), ['auto_applied', 'pending', 'pending']);
  assert.deepEqual(applied, ['WETH']);
});

test('switching autopilot off during the locked combination replay leaves the proposal pending', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const { completer } = fakeCompleter([output([{ asset: 'WETH', reason: text('tune'), changes: { clipUsdt: 30 } }])]);
  const reviewer = createReviewer({ dir, createCompleter: () => completer });
  let replays = 0;
  const { deps, applied } = fakeDeps({ backtest: async () => {
    if (++replays === 2) await reviewer.setAutopilot(false);
    return comparison();
  } });
  reviewer.attach(deps);
  await reviewer.setAutopilot(true);
  assert.equal((await reviewer.run())?.proposals[0].status, 'pending');
  assert.deepEqual(applied, []);
});

test('same-asset proposals that pass individually stay pending when their combined replay fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const { completer } = fakeCompleter([output([
    { asset: 'WETH', reason: text('cooldown'), changes: { cooldownMinutes: 30 } },
    { asset: 'WETH', reason: text('clip'), changes: { clipUsdt: 30 } },
  ])]);
  const reviewer = createReviewer({ dir, createCompleter: () => completer });
  const config = { ...AUTO_GAP_DEFAULTS, enabled: true };
  const { deps, applied } = fakeDeps({ backtest: (asset, changes) =>
    compareAutoGap(asset, config, { ...config, ...changes }, join(ENGINE_DIR, '..', 'research', 'data')) });
  reviewer.attach(deps);
  await reviewer.setAutopilot(true);
  const review = await reviewer.run();
  assert.ok(review);
  assert.deepEqual(review.proposals.map(p => p.backtest?.deltaTotalUsdt.toFixed(2)), ['-0.33', '2.26']);
  for (const proposal of review.proposals) {
    assert.equal(proposal.replayGate, 'passed');
    assert.equal(proposal.combinedReplayDeltaUsdt?.toFixed(2), '-1.13');
    assert.equal(proposal.replayBlockedAutopilot, true);
    assert.equal(proposal.status, 'pending');
  }
  assert.deepEqual(applied, []);
  const restarted = createReviewer({ dir, createCompleter: () => null });
  assert.deepEqual((await restarted.latest()).review?.proposals, review.proposals);
});

test('passing individual replays cannot authorize a combination whose replay is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const { completer } = fakeCompleter([output([
    { asset: 'WETH', reason: text('cooldown'), changes: { cooldownMinutes: 30 } },
    { asset: 'WETH', reason: text('clip'), changes: { clipUsdt: 30 } },
  ])]);
  const { deps, applied } = fakeDeps({ backtest: async (_, changes) => {
    if (changes.cooldownMs && changes.clipUsdt) throw new Error('replay unavailable');
    return comparison();
  } });
  const reviewer = createReviewer({ dir, createCompleter: () => completer });
  reviewer.attach(deps);
  await reviewer.setAutopilot(true);
  const proposals = (await reviewer.run())!.proposals;
  assert.equal(proposals.length, 2);
  assert.ok(proposals.every(p => p.replayGate === 'passed' && p.status === 'pending' &&
    p.replayBlockedAutopilot && p.combinedReplayDeltaUsdt === null));
  assert.deepEqual(applied, []);
});

test('a pure disable keeps its loss-making replay visible and can auto-apply', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunchi-review-'));
  const { completer } = fakeCompleter([output([{ asset: 'WETH', reason: text('off'), changes: { enabled: false } }])]);
  const reviewer = createReviewer({ dir, createCompleter: () => completer });
  const { deps, applied } = fakeDeps({ backtest: async () => comparison(-5) });
  reviewer.attach(deps);
  await reviewer.setAutopilot(true);
  const proposal = (await reviewer.run())!.proposals[0];
  assert.deepEqual([proposal.replayGate, proposal.backtest?.deltaTotalUsdt, proposal.status], ['failed', -5, 'auto_applied']);
  assert.equal(proposal.replayBlockedAutopilot, undefined);
  assert.deepEqual(applied, [['WETH', { enabled: false }]]);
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
