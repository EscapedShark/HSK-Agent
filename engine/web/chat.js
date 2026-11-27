import { formatBps, formatNumber } from './lib.js';
import { onLanguageChange, t } from './i18n.js';

const byId = id => document.getElementById(id);
const kindNames = {
  __proto__: null,
  smart: () => t('order.kind.smart'), stop: () => t('order.kind.stop'), dca: () => t('order.kind.dca'),
};
const phrase = /^[\p{L}\p{M}]+(?:[\s\u200b,，、;；]+[\p{L}\p{M}]+){11,23}[.!。]?$/u;
const ordinaryProse = /\b(?:i|we|he|she|they|the|a|an|and|of|to|is|are|what|how|please|would|could|should)\b/i;

export function looksLikeWalletSecret(text, words = new Set()) {
  if (/(?<![\da-f])(?:0x)?[\da-f]{64}(?![\da-f])/i.test(text)) return true;
  const labeled = text.match(/(?:seed[ _-]*phrase|recovery[ _-]*(?:phrase|words)|mnemonic|助记词|恢复短语)\s*[:=：]\s*(.+)/is);
  if (labeled && phrase.test(labeled[1].trim().replace(/^["'“‘`]|["'”’`]$/g, ''))) return true;
  if (text.split(/\r?\n/).some(line => {
    const candidate = line.trim().replace(/^["'“‘`]|["'”’`]$/g, '');
    return phrase.test(candidate) && !ordinaryProse.test(candidate);
  })) return true;

  let count = 0;
  let end = 0;
  for (const match of text.matchAll(/[a-z\d_]+/gi)) {
    if (!/^[\s\u200b,，、;；]+$/u.test(text.slice(end, match.index))) count = 0;
    count = words.has(match[0].toLowerCase()) ? count + 1 : 0;
    if (count >= 12) return true;
    end = match.index + match[0].length;
  }
  return false;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function setupChatPanel({ getJson, notice, refreshExecution }) {
  const form = byId('chat-form');
  const input = byId('chat-message');
  const send = byId('chat-send');
  const warning = byId('chat-warning');
  const list = byId('chat-messages');
  const status = byId('chat-status');
  const sessionId = crypto.randomUUID();
  const renderDraftTexts = [];
  let sending = false;
  let words = new Set();
  const wordlist = fetch('/bip39-english.txt', { signal: AbortSignal.timeout(4_500) }).then(async response => {
    if (response.ok) words = new Set((await response.text()).match(/^[a-z]+$/gm));
  }).catch(() => {});

  function post(path, body, timeout) {
    return getJson(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-HSK-Local': '1' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  }

  function showWarning(found) {
    warning.hidden = !found;
    input.setAttribute('aria-invalid', String(found));
    send.disabled = sending || found;
  }

  function appendMessage(label, text, who) {
    const row = element('li', '', 'chat-message');
    row.dataset.who = who;
    row.append(element('p', label, 'chat-speaker'), element('p', text, 'chat-copy'));
    list.append(row);
    list.scrollTop = list.scrollHeight;
    return row;
  }

  function appendDraft(row, draft) {
    if (!draft || typeof draft.id !== 'string' || !kindNames[draft.kind] || !['buy', 'sell'].includes(draft.side)
      || typeof draft.asset !== 'string' || !Number.isFinite(draft.amountUsdt)) return;
    const card = element('article', '', 'execution-card draft-card');
    const heading = element('h3', '');
    const description = element('p', '');
    card.append(heading, description);
    const details = [];
    if (Number.isFinite(draft.deadlineHours)) details.push(() => t('order.deadlineHours', { hours: formatNumber(draft.deadlineHours) }));
    if (Number.isFinite(draft.triggerRefPrice)) details.push(() => t('chat.triggerPrice', { price: formatNumber(draft.triggerRefPrice, 8) }));
    if (Number.isFinite(draft.periodHours)) details.push(() => t('chat.periodHours', { hours: formatNumber(draft.periodHours) }));
    if (Number.isFinite(draft.worstEdgeBps)) details.push(() => t('order.minEdge', { edge: formatBps(draft.worstEdgeBps) }));
    const detailsText = details.length ? element('p', '', 'muted') : null;
    if (detailsText) card.append(detailsText);
    const confirm = element('button', '', 'button button-primary');
    confirm.type = 'button';
    const renderText = () => {
      const action = draft.side === 'buy' ? t('order.side.buy') : t('order.side.sell');
      heading.textContent = t('chat.draftedOrder');
      description.textContent = `${kindNames[draft.kind]()} · ${action} ${draft.asset} · ${formatNumber(draft.amountUsdt, 8)} USDT`;
      if (detailsText) detailsText.textContent = details.map(detail => detail()).join(' · ');
      confirm.textContent = t('common.confirm');
    };
    renderText();
    renderDraftTexts.push(renderText);
    const feedback = element('p', '', 'execution-feedback');
    feedback.setAttribute('role', 'status');
    feedback.hidden = true;
    const expire = () => {
      confirm.disabled = true;
      notice(feedback, () => t('chat.draftExpired'), 'warning');
    };
    let expiryTimer;
    if (Number.isFinite(draft.expiresAtMs)) {
      if (draft.expiresAtMs <= Date.now()) expire();
      else expiryTimer = setTimeout(expire, draft.expiresAtMs - Date.now());
    }
    confirm.addEventListener('click', async () => {
      if (confirm.disabled) return;
      confirm.disabled = true;
      clearTimeout(expiryTimer);
      notice(feedback, () => t('chat.confirming'));
      try {
        await post(`/api/orders/${encodeURIComponent(draft.id)}/confirm`, { confirm: true }, 15_000);
        notice(feedback, () => t('chat.confirmed'), 'positive');
        void refreshExecution();
      } catch (error) {
        if (error.status === 404 || error.status === 410 || draft.expiresAtMs <= Date.now()) expire();
        else {
          confirm.disabled = false;
          notice(feedback, () => t('chat.confirmFailed'), 'warning');
        }
      }
    });
    card.append(confirm, feedback);
    row.append(card);
  }

  input.addEventListener('paste', event => {
    const pasted = event.clipboardData?.getData('text') ?? '';
    if (looksLikeWalletSecret(pasted, words)) {
      event.preventDefault();
      showWarning(true);
    }
  });
  input.addEventListener('input', () => showWarning(looksLikeWalletSecret(input.value, words)));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const message = input.value.trim();
    if (sending || !message || !warning.hidden) return;
    sending = true;
    send.disabled = true;
    input.readOnly = true;
    let blocked = false;
    try {
      await wordlist;
      blocked = looksLikeWalletSecret(message, words);
      if (blocked) return;
      appendMessage(t('chat.you'), message, 'user');
      input.value = '';
      notice(status, () => t('chat.replying'));
      const { reply, artifacts } = await post('/api/agent/chat', { sessionId, message }, 240_000);
      const row = appendMessage('AI', reply, 'agent');
      for (const artifact of artifacts) if (artifact.kind === 'order_draft') appendDraft(row, artifact.data);
      list.scrollTop = list.scrollHeight;
      notice(status, '');
    } catch (error) {
      notice(status, error.status === 503 && error.guidance ? error.guidance : () => t('chat.unavailable'), 'warning');
    } finally {
      sending = false;
      input.readOnly = false;
      showWarning(blocked);
      input.focus();
    }
  });

  onLanguageChange(() => {
    for (const speaker of list.querySelectorAll('[data-who="user"] .chat-speaker')) speaker.textContent = t('chat.you');
    for (const renderText of renderDraftTexts) renderText();
  });
}
