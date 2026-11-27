import { formatBps, formatNumber } from './lib.js';
import { onLanguageChange, t } from './i18n.js';

const byId = id => document.getElementById(id);
const kindNames = {
  __proto__: null,
  smart: () => t('order.kind.smart'), stop: () => t('order.kind.stop'), dca: () => t('order.kind.dca'),
  take_profit: () => t('order.kind.take_profit'), buy_dip: () => t('order.kind.buy_dip'),
  trailing_stop: () => t('order.kind.trailing_stop'),
};
const SELL_ONLY = ['stop', 'take_profit', 'trailing_stop'];
const BUY_ONLY = ['dca', 'buy_dip'];
const statusNames = {
  __proto__: null,
  active: () => t('order.status.active'), completed: () => t('order.status.completed'),
  expired: () => t('order.status.expired'), cancelled: () => t('order.status.cancelled'),
};
const reasonNames = {
  __proto__: null,
  ORDER_INACTIVE: () => t('order.reason.inactive'),
  ORDER_NOT_STARTED: () => t('order.reason.notStarted'),
  ORDER_FILLED: () => t('order.reason.filled'),
  SNAPSHOT_ASSET_MISMATCH: () => t('order.reason.assetMismatch'),
  REFERENCE_MISSING: () => t('order.reason.referenceMissing'),
  REFERENCE_UNRELIABLE: () => t('order.reason.referenceUnreliable'),
  POOL_MISSING: () => t('order.reason.poolMissing'),
  POOL_JUMP: () => t('order.reason.poolJump'),
  BLOCK_MISSING: () => t('order.reason.blockMissing'),
  ENGINE_PAUSED: () => t('order.reason.enginePaused'),
  CONTRACT_PAUSED: () => t('order.reason.contractPaused'),
  RISK_BLOCKED: () => t('order.reason.riskBlocked'),
  GAS_LOW: () => t('order.reason.gasLow'),
  FILL_COOLDOWN: () => t('order.reason.fillCooldown'),
  SAME_BLOCK: () => t('order.reason.sameBlock'),
  DAILY_LIMIT_REACHED: () => t('order.reason.dailyLimit'),
  STOP_NOT_TRIGGERED: () => t('order.reason.stopNotTriggered'),
  STOP_TRIGGERED: () => t('order.reason.stopTriggered'),
  STOP_WINDOW_EXPIRED: () => t('order.reason.stopWindowExpired'),
  STOP_EDGE_ACCEPTED: () => t('order.reason.stopEdgeAccepted'),
  TRIGGER_NOT_REACHED: () => t('order.reason.triggerNotReached'),
  CONDITION_TRIGGERED: () => t('order.reason.conditionTriggered'),
  TRIGGER_EXPIRED: () => t('order.reason.triggerExpired'),
  DEADLINE_EXPIRED: () => t('order.reason.deadlineExpired'),
  DEADLINE_ATTEMPT_USED: () => t('order.reason.deadlineAttemptUsed'),
  DEADLINE_EDGE_ACCEPTED: () => t('order.reason.deadlineEdgeAccepted'),
  CLIP_UNAVAILABLE: () => t('order.reason.clipUnavailable'),
  QUOTE_UNAVAILABLE: () => t('order.reason.quoteUnavailable'),
  EDGE_BELOW_THRESHOLD: () => t('order.reason.edgeBelowThreshold'),
  EDGE_ACCEPTED: () => t('order.reason.edgeAccepted'),
  ASSET_ALREADY_EXECUTED: () => t('order.reason.assetAlreadyExecuted'),
};
const settingNames = ['entryEdgeBps', 'takeProfitEdgeBps', 'clipUsdt', 'maxInventoryUsdt', 'stopLossBps', 'cooldownMinutes'];

// The form shows the cooldown in minutes; the engine stores milliseconds.
function settingValue(config, name) {
  return name === 'cooldownMinutes' ? config.cooldownMs / 60_000 : config[name];
}

function settingsBody(values) {
  const { cooldownMinutes, ...rest } = values;
  return { ...rest, cooldownMs: Math.round(cooldownMinutes * 60_000) };
}

/** Why auto-gap is waiting, in the decision rules' own terms (see status in GET /api/autogap). */
function autoGapReason(model) {
  const status = model?.status;
  if (!status) return '';
  const parts = [];
  const exit = status.exit;
  if (exit) {
    const rule = t(`autogap.exit.${exit.rule}`);
    parts.push(t(exit.met ? 'autogap.reason.sellReady' : 'autogap.reason.sellWaiting', {
      rule, required: formatBps(exit.requiredSellEdgeBps), current: formatBps(exit.currentSellEdgeBps),
    }));
    if (Number.isFinite(exit.hoursUntilSoftUnwind) && exit.hoursUntilSoftUnwind > 0) {
      parts.push(t('autogap.reason.relaxIn', { hours: formatNumber(exit.hoursUntilSoftUnwind, 1),
        edge: formatBps(model.config.unwindEdgeBps) }));
    } else if (Number.isFinite(exit.hoursUntilHardUnwind) && exit.hoursUntilHardUnwind > 0) {
      parts.push(t('autogap.reason.hardIn', { hours: formatNumber(exit.hoursUntilHardUnwind, 1) }));
    }
    if (Number.isFinite(exit.ifSoldNowUsdt)) {
      const sign = exit.ifSoldNowUsdt > 0 ? '+' : '';
      parts.push(t('autogap.reason.ifSoldNow', { amount: `${sign}${formatNumber(exit.ifSoldNowUsdt, 2)} USDT` }));
    }
  }
  const block = status.entry?.blockedBy;
  if (block) {
    parts.push(t(`autogap.block.${block}`, {
      required: formatBps(status.entry.requiredBuyEdgeBps), current: formatBps(status.entry.currentBuyEdgeBps),
    }));
  }
  return parts.join(' · ');
}
const decimals = { WHSK: 18, WETH: 18, WBTC: 8 };
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', dateStyle: 'short', timeStyle: 'medium' });

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function sideName(side) {
  return side === 'buy' ? t('order.side.buy') : t('order.side.sell');
}

function percentage(fraction) {
  return Number.isFinite(fraction) ? `${formatNumber(100 * fraction, 1)}%` : '—';
}

function withUnit(value, unit, digits) {
  return Number.isFinite(value) ? `${formatNumber(value, digits)} ${unit}` : '—';
}

function withTone(node, value) {
  node.dataset.tone = value > 0 ? 'positive' : value < 0 ? 'negative' : '';
  return node;
}

export function setupExecutionPanels({ assets, getJson, ageLabel, notice, explorerUrl }) {
  const orderForm = byId('order-form');
  const orderFields = orderForm.querySelector('fieldset');
  const orderField = name => orderForm.elements.namedItem(name);
  const orderList = byId('order-list');
  const pendingList = byId('pending-drafts');
  const orderFeedback = byId('order-feedback');
  const modeBanner = byId('execution-mode');
  const scoreTable = byId('scoreboard-scroll');
  const scoreBody = byId('scoreboard-fills');
  const scoreEmpty = byId('scoreboard-empty');
  const scoreTotal = byId('scoreboard-total');
  let ordersReady = false;
  let orderBusy = false;
  let localDraftId = null;
  let pendingDrafts = [];
  let pendingMessage = 'order.reading';
  let shownDrafts = '';
  let shownOrders = '';
  let shownFills = [];
  let mutationVersion = 0;
  let renderMode = () => {};
  let renderOrders = () => {};
  let renderScore = () => {};

  function post(path, body) {
    return getJson(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-HSK-Local': '1' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(path === '/api/orders/draft' ? 60_000 : 15_000),
    });
  }

  function syncOrderFields() {
    const kind = orderField('kind').value;
    const side = orderField('side');
    const stopLike = kind === 'stop' || kind === 'trailing_stop';
    const needsTrigger = kind === 'stop' || kind === 'take_profit' || kind === 'buy_dip';
    if (SELL_ONLY.includes(kind)) side.value = 'sell';
    if (BUY_ONLY.includes(kind)) side.value = 'buy';
    side.disabled = kind !== 'smart';
    byId('order-stop-field').hidden = !needsTrigger;
    orderField('triggerRefPrice').disabled = !needsTrigger;
    byId('order-trailing-field').hidden = kind !== 'trailing_stop';
    orderField('trailingPct').disabled = kind !== 'trailing_stop';
    byId('order-deadline-field').hidden = stopLike;
    orderField('deadlineHours').disabled = stopLike;
    orderField('deadlineHours').max = kind === 'dca' ? '24' : '168';
    renderOrderLabels();
  }

  function renderOrderLabels() {
    const kind = orderField('kind').value;
    setText(byId('order-amount-label'), kind === 'dca' ? t('order.periodAmount') : t('order.amount'));
    setText(byId('order-premium-label'), orderField('side').value === 'buy' ? t('order.maxPremium') : t('order.maxDiscount'));
    setText(byId('order-trigger-label'), kind === 'take_profit' ? t('order.takeProfitTrigger')
      : kind === 'buy_dip' ? t('order.dipTrigger') : t('order.stopTrigger'));
    setText(byId('order-deadline-label'), kind === 'take_profit' || kind === 'buy_dip' ? t('order.windowAfterTrigger') : t('order.deadline'));
  }

  function updateOrderControls() {
    const now = Date.now();
    orderFields.disabled = !ordersReady || orderBusy || pendingDrafts.some(item => item.id === localDraftId && item.expiresAtMs > now);
    for (const button of pendingList.querySelectorAll('button')) {
      button.disabled = !ordersReady || orderBusy || Number(button.dataset.expires) <= now;
    }
    for (const button of orderList.querySelectorAll('button')) button.disabled = !ordersReady || orderBusy;
  }

  function renderDraft(draft) {
    const { kind, side, asset, amountUsdt, deadlineHours, targetEdgeBps, worstEdgeBps, triggerRefPrice, estimateWait } = draft;
    const timing = kind === 'stop' ? t('order.stopTiming', { price: formatNumber(triggerRefPrice) })
      : kind === 'trailing_stop' ? t('order.trailingTiming', { pct: formatNumber(draft.trailingBps / 100, 2),
        price: formatNumber(draft.initialStopPrice) })
      : kind === 'take_profit' || kind === 'buy_dip' ? t('order.conditionTiming', { price: formatNumber(triggerRefPrice),
        hours: formatNumber(deadlineHours) })
      : kind === 'dca' ? t('order.dcaTiming', { hours: formatNumber(deadlineHours) })
        : t('order.deadlineHours', { hours: formatNumber(deadlineHours) });
    const edges = kind === 'stop' || kind === 'trailing_stop' ? t('order.minEdge', { edge: formatBps(worstEdgeBps) })
      : t('order.targetAndMinEdge', { target: formatBps(targetEdgeBps), min: formatBps(worstEdgeBps) });
    const card = element('article', undefined, 'execution-card draft-card');
    const heading = element('div', undefined, 'card-heading');
    heading.append(element('strong', `${kindNames[kind]?.()} · ${sideName(side)} ${asset} · ${formatNumber(amountUsdt)} USDT`));
    if (draft.source) heading.append(element('span', t(`order.source.${draft.source}`), 'muted'));
    card.append(heading, element('p', `${timing} · ${edges}`));
    const wait = estimateWait.medianWaitMs;
    const waitLabel = wait === null ? '—' : wait === 0 ? t('order.immediately') : ageLabel(wait / 1_000);
    card.append(element('p', `${t('order.expectedWait')} · ${waitLabel} / ${t('order.probability')} · ${percentage(estimateWait.probability)}`));
    const origin = { monitor: t('order.samples.monitor'), research: t('order.samples.research') }[estimateWait.source];
    card.append(element('p', origin ? t('order.sampleCount', { origin, count: estimateWait.sampleCount }) : t('order.insufficientSamples'), 'muted'),
      element('p', t('order.confirmBy', { time: clock.format(draft.expiresAtMs) }), 'muted'));
    const actions = element('div', undefined, 'wallet-actions');
    for (const action of ['confirm', 'discard']) {
      const button = element('button', action === 'confirm' ? t('common.confirm') : t('order.discard'),
        action === 'confirm' ? 'button button-primary' : 'button');
      button.type = 'button';
      button.dataset.draftId = draft.id;
      button.dataset.action = action;
      button.dataset.expires = draft.expiresAtMs;
      actions.append(button);
    }
    card.append(actions);
    return card;
  }

  function showDrafts() {
    const key = JSON.stringify([pendingDrafts.map(item => item.id), pendingMessage]);
    if (key !== shownDrafts) {
      const rows = pendingDrafts.map(renderDraft);
      if (pendingMessage) rows.push(element('p', t(pendingMessage), 'muted'));
      pendingList.replaceChildren(...rows);
      shownDrafts = key;
    }
    updateOrderControls();
  }

  function nextOrderStep(order) {
    const { lastDecision: decision, thresholdBps } = order;
    if (order.status !== 'active') return statusNames[order.status]?.() ?? t('order.status.ended');
    if (order.kind === 'dca') {
      return Number.isFinite(order.nextRunMs)
        ? t('order.nextRun', { time: clock.format(order.nextRunMs) }) : t('order.awaitNextRun');
    }
    let reason = decision ? reasonNames[decision.reasonCode]?.() ?? decision.reasonText : t('order.awaitEvaluation');
    if (decision?.reasonCode === 'STOP_NOT_TRIGGERED' && Number.isFinite(order.triggerRefPrice)) {
      reason += ` ${formatNumber(order.triggerRefPrice)} USDT`;
    }
    if (decision?.reasonCode === 'TRIGGER_NOT_REACHED' && Number.isFinite(order.trigger?.refPrice)) {
      reason += ` ${formatNumber(order.trigger.refPrice)} USDT`;
    }
    const details = [reason];
    if (Number.isFinite(decision?.edgeBps)) details.push(t('order.quotedEdge', { edge: formatBps(decision.edgeBps) }));
    if (Number.isFinite(thresholdBps)) details.push(t('order.currentThreshold', { threshold: formatBps(thresholdBps) }));
    return details.join(' · ');
  }

  function renderOrder(order) {
    const card = element('article', undefined, 'execution-card');
    const heading = element('div', undefined, 'card-heading');
    const buy = order.side === 'buy';
    const rawAmount = order.kind === 'dca' ? order.usdtPerPeriodRaw : order.amountInRaw;
    const amount = withUnit(Number(rawAmount) / 10 ** (buy ? 6 : decimals[order.asset]), buy ? 'USDT' : order.asset, 8);
    const label = `${kindNames[order.type ?? order.kind]?.()} · ${sideName(order.side)} ${order.asset} · ${amount}`;
    heading.append(element('strong', label), element('span', statusNames[order.status]?.() ?? order.status, 'muted order-status'));
    if (order.status === 'active') {
      const cancel = element('button', t('common.cancel'), 'button');
      cancel.type = 'button';
      cancel.dataset.orderId = order.id;
      cancel.setAttribute('aria-label', t('order.cancelLabel', { order: label }));
      heading.append(cancel);
    }
    card.append(heading);
    if (Number.isFinite(order.progress)) {
      const progress = element('progress');
      progress.max = 1;
      progress.value = order.progress;
      progress.setAttribute('aria-label', t('order.progressLabel', { order: label }));
      const row = element('p', undefined, 'order-progress');
      row.append(progress, element('span', percentage(order.progress)));
      card.append(row);
    }
    card.append(element('p', t('order.nextStep', { step: nextOrderStep(order) }), 'muted order-next'));
    return card;
  }

  function showOrders(orders) {
    const key = JSON.stringify(orders.map(order => [order.id, order.status, order.progress, nextOrderStep(order)]));
    if (key !== shownOrders) {
      const focusId = orderList.contains(document.activeElement) ? document.activeElement.dataset.orderId : undefined;
      const rows = orders.map(renderOrder);
      orderList.replaceChildren(...(rows.length ? rows : [element('p', t('order.empty'), 'muted')]));
      shownOrders = key;
      if (focusId) [...orderList.querySelectorAll('button')].find(button => button.dataset.orderId === focusId)?.focus();
    }
    updateOrderControls();
  }

  async function editOrder(action) {
    if (orderBusy || !ordersReady) return;
    orderBusy = true;
    ++mutationVersion;
    updateOrderControls();
    notice(orderFeedback, () => t('order.processing'));
    try {
      await action();
    } catch (error) {
      notice(orderFeedback, () => t('order.failed', { error: error.message }), 'warning');
    } finally {
      orderBusy = false;
      ++mutationVersion;
      updateOrderControls();
      void refresh();
    }
  }

  orderField('kind').addEventListener('change', () => {
    const kind = orderField('kind').value;
    orderField('deadlineHours').value = kind === 'dca' ? '20' : kind === 'take_profit' || kind === 'buy_dip' ? '12' : '24';
    orderField('maxPremium').value = kind === 'stop' || kind === 'trailing_stop' ? '1.00' : '0.30';
    syncOrderFields();
  });
  orderField('side').addEventListener('change', syncOrderFields);
  orderForm.addEventListener('submit', event => {
    event.preventDefault();
    const value = name => orderField(name).value;
    const kind = value('kind');
    const stopLike = kind === 'stop' || kind === 'trailing_stop';
    const input = {
      kind, asset: value('asset'), side: value('side'), amountUsdt: Number(value('amountUsdt')),
      worstEdgeBps: -Math.round(Number(value('maxPremium')) * 100),
      ...(stopLike ? {} : { deadlineHours: Number(value('deadlineHours')) }),
      ...(kind === 'stop' || kind === 'take_profit' || kind === 'buy_dip' ? { triggerRefPrice: Number(value('triggerRefPrice')) } : {}),
      ...(kind === 'trailing_stop' ? { trailingPct: Number(value('trailingPct')) } : {}),
    };
    let createdId;
    void editOrder(async () => {
      const draft = await post('/api/orders/draft', { ...input, source: 'dashboard' });
      createdId = localDraftId = draft.id;
      pendingDrafts = [draft, ...pendingDrafts];
      pendingMessage = '';
      showDrafts();
      notice(orderFeedback, '');
    }).then(() => {
      if (createdId) pendingList.querySelector(`button[data-draft-id="${CSS.escape(createdId)}"][data-action="confirm"]`)?.focus();
    });
  });
  pendingList.addEventListener('click', event => {
    const button = event.target.closest('button[data-draft-id]');
    if (!button || button.disabled) return;
    const id = button.dataset.draftId;
    const confirm = button.dataset.action === 'confirm';
    void editOrder(async () => {
      await post(`/api/orders/${encodeURIComponent(id)}/${confirm ? 'confirm' : 'cancel'}`, confirm ? { confirm: true } : { draftOnly: true });
      pendingDrafts = pendingDrafts.filter(item => item.id !== id);
      pendingMessage = pendingDrafts.length ? '' : 'order.noDrafts';
      showDrafts();
      notice(orderFeedback, () => confirm ? t('order.confirmed') : t('order.draftCancelled'), 'positive');
    });
  });
  orderList.addEventListener('click', event => {
    const button = event.target.closest('button[data-order-id]');
    if (!button) return;
    void editOrder(async () => {
      await post(`/api/orders/${encodeURIComponent(button.dataset.orderId)}/cancel`, {});
      notice(orderFeedback, () => t('order.cancelled'), 'positive');
    });
  });

  const autoCards = Object.fromEntries(assets.map(asset => {
    const template = byId('autogap-template').content.cloneNode(true);
    const fields = Object.fromEntries([...template.querySelectorAll('[data-field]')]
      .map(field => [field.dataset.field, field]));
    const settings = Object.fromEntries(settingNames.map(name => [name, fields.form.elements.namedItem(name)]));
    const card = {
      fields, settings, group: fields.form.querySelector('fieldset'),
      config: null, busy: false, available: null, dirty: false,
    };
    fields.symbol.textContent = asset;
    fields.enabled.setAttribute('aria-label', t('autoGap.toggleLabel', { asset }));
    fields.enabled.addEventListener('change', () => void editAutoGap(asset, { enabled: fields.enabled.checked }));
    fields.form.addEventListener('input', () => { card.dirty = true; });
    fields.form.addEventListener('submit', event => {
      event.preventDefault();
      const values = Object.fromEntries(settingNames.map(name => [name, Number(settings[name].value)]));
      void editAutoGap(asset, { enabled: card.config.enabled, ...settingsBody(values) }, true);
    });
    byId('autogap-cards').append(template);
    return [asset, card];
  }));

  function renderAutoStatus(card) {
    setText(card.fields.status, card.available === null ? t('autoGap.waiting')
      : !card.available ? t('autoGap.unavailable') : card.config.enabled ? t('autoGap.enabled') : t('autoGap.disabled'));
  }

  function updateAutoControls(card) {
    card.group.disabled = !card.available || card.busy;
    card.fields.enabled.disabled = !card.available || card.busy;
    if (card.config) card.fields.enabled.checked = card.config.enabled;
    renderAutoStatus(card);
  }

  function showAutoGap(models) {
    for (const [asset, card] of Object.entries(autoCards)) {
      const model = models?.[asset];
      card.available = Boolean(model);
      if (model) {
        card.config = model.config;
        const { fields } = card;
        const quantity = Number(model.state.inventoryRaw) / 10 ** decimals[asset];
        const mark = Number.isFinite(model.inventoryUsdt) ? ` · ${withUnit(model.inventoryUsdt, 'USDT', 2)}` : '';
        setText(fields.inventory, `${withUnit(quantity, asset, 8)}${mark}`);
        setText(fields.edge, withUnit(model.pnl.edgeCaptureUsdt, 'USDT', 4));
        setText(fields.drift, withUnit(model.pnl.inventoryDriftUsdt, 'USDT', 4));
        withTone(fields.edge, model.pnl.edgeCaptureUsdt);
        withTone(fields.drift, model.pnl.inventoryDriftUsdt);
        card.model = model;
        setText(fields.reason, autoGapReason(model));
        if (!card.dirty && !card.busy) {
          for (const name of settingNames) card.settings[name].value = settingValue(card.config, name);
        }
      }
      updateAutoControls(card);
    }
  }

  async function editAutoGap(asset, input, savesSettings = false) {
    const card = autoCards[asset];
    if (card.busy || !card.available) return;
    card.busy = true;
    ++mutationVersion;
    updateAutoControls(card);
    notice(card.fields.feedback, () => t('autoGap.saving'));
    try {
      await post(`/api/autogap/${asset}`, input);
      card.config = { ...card.config, ...input };
      if (savesSettings) card.dirty = false;
      notice(card.fields.feedback, () => t('autoGap.saved'), 'positive');
    } catch (error) {
      notice(card.fields.feedback, () => t('autoGap.failed', { error: error.message }), 'warning');
    } finally {
      card.busy = false;
      ++mutationVersion;
      updateAutoControls(card);
      void refresh();
    }
  }

  function renderFill(fill) {
    const row = element('tr');
    const side = element('td');
    const oracle = element('td');
    const cells = [
      element('td', `${clock.format(fill.timestampMs)} UTC`),
      element('td', fill.asset),
      side,
      withTone(element('td', formatBps(fill.edgeBps)), fill.edgeBps),
      withTone(element('td', formatNumber(fill.edgeUsdt, 4)), fill.edgeUsdt),
      element('td', withUnit(fill.refPriceAtDecision, 'USDT')),
      oracle,
    ];
    const type = element('td');
    const badge = element('span', undefined, 'fill-badge');
    badge.dataset.live = String(!fill.simulated);
    type.append(badge);
    const localize = () => {
      setText(side, sideName(fill.side));
      setText(oracle, fill.oracle ? `${withUnit(fill.oracle.priceUsd, 'USD')} · ${ageLabel(Number(fill.oracle.ageSeconds))}` : '—');
      // Label real fills by the network they happened on (the executor records it as `evidence`).
      const liveLabel = {
        'mainnet live': t('scoreboard.fill.mainnet'), testnet: t('scoreboard.fill.testnet'), 'anvil fork': t('scoreboard.fill.fork'),
      }[fill.evidence] ?? t('scoreboard.fill.onChain');
      setText(badge, fill.simulated ? t('scoreboard.fill.simulated') : liveLabel);
    };
    localize();
    const tx = element('td', '—');
    if (typeof fill.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(fill.txHash)) {
      const link = element('a', `${fill.txHash.slice(0, 8)}…${fill.txHash.slice(-4)}`);
      link.title = fill.txHash;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      tx.replaceChildren(link);
      void explorerUrl(fill.txHash).then(url => { link.href = url; }).catch(() => {});
    }
    row.append(...cells, type, tx);
    return { row, localize };
  }

  function showScoreboard(score) {
    const { fills, totals } = score;
    setText(scoreTotal, fills.length ? t('scoreboard.totals', {
      edge: formatBps(totals.edgeBps), amount: withUnit(totals.edgeUsdt, 'USDT', 4),
    }) : '');
    setText(scoreEmpty, t('scoreboard.empty'));
    scoreEmpty.hidden = fills.length > 0;
    scoreTable.hidden = fills.length === 0;
    if (shownFills.length !== fills.length) {
      shownFills = fills.slice().sort((a, b) => b.timestampMs - a.timestampMs).map(renderFill);
      scoreBody.replaceChildren(...shownFills.map(({ row }) => row));
    }
  }

  async function refresh() {
    const version = mutationVersion;
    const [risk, orders, autoGap, score, drafts] = await Promise.allSettled(
      ['/api/risk', '/api/orders', '/api/autogap', '/api/scoreboard', '/api/orders/drafts'].map(path => getJson(path)),
    );
    if (version !== mutationVersion) return;
    const unavailable = result => result.reason?.status === 503;
    const riskState = risk.status === 'fulfilled' ? risk.value : null;
    renderMode = () => {
      const shadow = riskState?.mode === 'shadow';
      const mode = shadow ? t('execution.shadowMode')
        : unavailable(risk) ? t('execution.engineNotStarted') : t('execution.modeUnavailable');
      setText(modeBanner, shadow && riskState.paused ? `${mode} · ${t('order.reason.enginePaused')}` : mode);
    };
    renderMode();
    ordersReady = orders.status === 'fulfilled';
    renderOrders = ordersReady ? () => showOrders(orders.value) : () => {
      setText(orderList, unavailable(orders) ? t('order.startShadow') : t('order.unavailable'));
      shownOrders = '';
      updateOrderControls();
    };
    renderOrders();
    if (drafts.status === 'fulfilled') {
      pendingDrafts = drafts.value;
      pendingMessage = pendingDrafts.length ? '' : 'order.noDrafts';
    } else {
      pendingDrafts = pendingDrafts.filter(item => item.expiresAtMs > Date.now());
      pendingMessage = unavailable(drafts) ? 'order.startShadow' : 'order.draftsUnavailable';
    }
    showDrafts();
    showAutoGap(autoGap.status === 'fulfilled' ? autoGap.value : null);
    renderScore = () => {
      if (score.status === 'fulfilled') showScoreboard(score.value);
      else if (shownFills.length > 0) setText(scoreTotal, t('scoreboard.updatesUnavailable'));
      else setText(scoreEmpty, unavailable(score) ? t('scoreboard.startShadow') : t('scoreboard.unavailable'));
    };
    renderScore();
  }

  syncOrderFields();
  onLanguageChange(() => {
    renderMode();
    renderOrderLabels();
    shownDrafts = '';
    showDrafts();
    shownOrders = '';
    renderOrders();
    for (const [asset, card] of Object.entries(autoCards)) {
      card.fields.enabled.setAttribute('aria-label', t('autoGap.toggleLabel', { asset }));
      if (card.model) setText(card.fields.reason, autoGapReason(card.model));
      renderAutoStatus(card);
    }
    renderScore();
    for (const { localize } of shownFills) localize();
  });
  return refresh;
}
