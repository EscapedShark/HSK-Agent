import assert from 'node:assert/strict';
import test from 'node:test';
import { getLanguage, setLanguage, t } from '../../web/i18n.js';
import { replayLine } from '../../web/settings.js';

const comparison = {
  current: { totalPnlUsdt: -1.25, sells: 0 }, proposed: { totalPnlUsdt: 2.75, sells: 3 },
  period: { from: '2026-11-01T00:00:00Z', to: '2026-11-02T12:00:00Z', samples: 200 },
};
const summary = { days: 1.5, currentTotalUsdt: -1.25, proposedTotalUsdt: 2.75, currentSells: 0, proposedSells: 3 };

test('chat comparisons and review summaries show the same signed P&L, duration and sells in every language', context => {
  const original = getLanguage();
  context.after(() => setLanguage(original));
  for (const language of ['en', 'zh-CN', 'ko']) {
    setLanguage(language);
    const expected = t('replay.result', { days: '1.5', current: '-1.25', proposed: '+2.75', sellsBefore: 0, sellsAfter: 3 });
    assert.equal(replayLine(comparison), expected);
    assert.equal(replayLine(summary), expected);
  }
});

test('missing history and invalid periods cannot produce a zero-P&L replay on the dashboard', () => {
  const unavailable = t('replay.unavailable');
  assert.equal(replayLine(null), unavailable);
  assert.equal(replayLine({ ...comparison, period: { ...comparison.period, samples: 0 } }), unavailable);
  assert.equal(replayLine({ ...comparison, period: { ...comparison.period, from: null } }), unavailable);
  assert.equal(replayLine({ ...comparison, period: { ...comparison.period, to: '2026-10-30' } }), unavailable);
});
