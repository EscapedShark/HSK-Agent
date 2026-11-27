import { getLanguage, onLanguageChange, t } from './i18n.js';
import { changeLines, element, formatSetting, replayLine } from './settings.js';

const byId = id => document.getElementById(id);
const REFRESH_MS = 20_000;
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', dateStyle: 'short', timeStyle: 'short' });
const LANGUAGE_FIELD = { en: 'en', 'zh-CN': 'zh', ko: 'ko' };

/** Picks the review text in the dashboard language; every text carries en, zh and ko. */
function localized(text) {
  if (!text || typeof text !== 'object') return '';
  return text[LANGUAGE_FIELD[getLanguage()] ?? 'en'] || text.en || '';
}

function range(key, [min, max]) {
  return `${formatSetting(key, min)}–${formatSetting(key, max)}`;
}

export function setupReviewPanel({ getJson, notice, refreshExecution }) {
  const panel = byId('review');
  const state = byId('review-state');
  const body = byId('review-body');
  const runButton = byId('review-run');
  const autopilot = byId('review-autopilot');
  const autopilotHelp = byId('review-autopilot-help');
  const feedback = byId('review-feedback');
  let data = null;
  let busy = false;

  function post(path, payload = {}) {
    return getJson(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-HSK-Local': '1' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(180_000),
    });
  }

  function renderProposal(review, proposal, index) {
    const card = element('article', '', 'execution-card review-proposal');
    card.append(element('h4', `${proposal.asset} · ${localized(proposal.reason)}`));
    const lines = element('ul', '', 'proposal-lines');
    lines.append(...changeLines(proposal.changes, null).map(line => element('li', line)));
    card.append(lines);
    card.append(element('p', replayLine(proposal.backtest), 'proposal-replay'));
    if (proposal.replayBlockedAutopilot) {
      const reason = proposal.combinedReplayDeltaUsdt === null ? t('replay.combinedUnavailable') : Number.isFinite(proposal.combinedReplayDeltaUsdt)
        ? t('replay.combinedBlocked', { delta: proposal.combinedReplayDeltaUsdt.toFixed(4) }) : t('replay.blocked');
      card.append(element('p', reason, 'review-status review-status-failed'));
    }
    if (proposal.status === 'pending') {
      const actions = element('div', '', 'button-row');
      const apply = element('button', t('review.apply'), 'button button-primary');
      const dismiss = element('button', t('review.dismiss'), 'button');
      for (const [button, action] of [[apply, 'apply'], [dismiss, 'dismiss']]) {
        button.type = 'button';
        button.disabled = busy;
        button.addEventListener('click', () => void decide(review.id, index, action));
      }
      actions.append(apply, dismiss);
      card.append(actions);
    } else {
      const label = t(`review.status.${proposal.status}`);
      card.append(element('p', proposal.error ? `${label} · ${proposal.error}` : label, `review-status review-status-${proposal.status}`));
    }
    return card;
  }

  function render() {
    const status = data?.status;
    const review = data?.review;
    runButton.disabled = busy || !status?.attached;
    autopilot.disabled = busy || !status;
    if (status) {
      autopilot.checked = Boolean(status.autopilot?.enabled);
      const bounds = status.autopilot?.bounds;
      autopilotHelp.textContent = bounds ? t('review.autopilotHelp', {
        entry: range('entryEdgeBps', bounds.entryEdgeBps), takeProfit: range('takeProfitEdgeBps', bounds.takeProfitEdgeBps),
        clip: range('clipUsdt', bounds.clipUsdt), inventory: range('maxInventoryUsdt', bounds.maxInventoryUsdt),
        cooldown: range('cooldownMs', bounds.cooldownMs), stopLoss: range('stopLossBps', bounds.stopLossBps),
      }) : '';
    }
    if (!status) {
      state.textContent = t('review.unavailable');
      body.replaceChildren();
      return;
    }
    const failure = status.lastFailure;
    const failureText = !failure ? '' : failure.error === 'no_api_key' ? t('review.noKey')
      : t('review.failed', { error: failure.error });
    if (!review) {
      state.textContent = failureText || (busy ? t('review.running') : t('review.none'));
      body.replaceChildren();
      return;
    }
    state.textContent = [
      busy || status.running ? t('review.running') : '',
      t('review.meta', { time: clock.format(review.timestampMs), trigger: t(`review.trigger.${review.trigger}`)
        + (review.triggerDetail ? ` (${review.triggerDetail})` : ''), model: review.model }),
      failureText,
    ].filter(Boolean).join(' · ');

    const risk = element('span', t(`review.risk.${review.riskLevel}`), `review-risk review-risk-${review.riskLevel}`);
    const headline = element('p', localized(review.headline), 'review-headline');
    headline.prepend(risk, ' ');
    const sections = [headline];
    if (review.observations.length) {
      sections.push(element('h4', t('review.observations')));
      const list = element('ul', '', 'review-observations');
      list.append(...review.observations.map(item => element('li', localized(item))));
      sections.push(list);
    }
    sections.push(element('h4', t('review.proposals')));
    sections.push(...(review.proposals.length ? review.proposals.map((proposal, index) => renderProposal(review, proposal, index))
      : [element('p', t('review.noProposals'), 'muted')]));
    sections.push(element('p', `${review.evidence} · ${t('review.inputHash', { hash: review.inputHash.slice(0, 12) })}`, 'muted review-hash'));
    body.replaceChildren(...sections);
  }

  async function refresh() {
    try {
      data = await getJson('/api/agent/reviews/latest');
    } catch (error) {
      data = error.status === 503 ? null : data;
    }
    render();
  }

  async function decide(id, index, action) {
    if (busy) return;
    busy = true;
    render();
    try {
      data = await post(`/api/agent/reviews/${id}/proposals/${index}/${action}`);
      if (action === 'apply') void refreshExecution();
      notice(feedback, '');
    } catch (error) {
      notice(feedback, () => t('review.applyFailed', { error: error.message }), 'warning');
    } finally {
      busy = false;
      render();
    }
  }

  runButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    render();
    try {
      data = await post('/api/agent/reviews/run');
      notice(feedback, '');
    } catch (error) {
      notice(feedback, () => t('review.failed', { error: error.message }), 'warning');
    } finally {
      busy = false;
      render();
      void refreshExecution();
    }
  });

  autopilot.addEventListener('change', async () => {
    const wanted = autopilot.checked;
    busy = true;
    render();
    try {
      const status = await post('/api/agent/autopilot', { enabled: wanted });
      data = { ...(data ?? {}), status };
      notice(feedback, '');
    } catch (error) {
      autopilot.checked = !wanted;
      notice(feedback, () => t('review.applyFailed', { error: error.message }), 'warning');
    } finally {
      busy = false;
      render();
    }
  });

  onLanguageChange(render);
  panel.hidden = false;
  void refresh();
  window.setInterval(() => { if (!busy) void refresh(); }, REFRESH_MS);
  return refresh;
}
