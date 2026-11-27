import { formatBps, formatNumber } from './lib.js';
import { onLanguageChange, t } from './i18n.js';

const byId = id => document.getElementById(id);
const kindNames = {
  __proto__: null,
  smart: () => t('order.kind.smart'), stop: () => t('order.kind.stop'), dca: () => t('order.kind.dca'),
};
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
  DEADLINE_EXPIRED: () => t('order.reason.deadlineExpired'),
  DEADLINE_ATTEMPT_USED: () => t('order.reason.deadlineAttemptUsed'),
  DEADLINE_EDGE_ACCEPTED: () => t('order.reason.deadlineEdgeAccepted'),
  CLIP_UNAVAILABLE: () => t('order.reason.clipUnavailable'),
  QUOTE_UNAVAILABLE: () => t('order.reason.quoteUnavailable'),
  EDGE_BELOW_THRESHOLD: () => t('order.reason.edgeBelowThreshold'),
  EDGE_ACCEPTED: () => t('order.reason.edgeAccepted'),
  ASSET_ALREADY_EXECUTED: () => t('order.reason.assetAlreadyExecuted'),
};
const settingNames = ['entryEdgeBps', 'takeProfitEdgeBps', 'clipUsdt', 'maxInventoryUsdt'];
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
  const confirmButton = byId('confirm-order');
  const discardButton = byId('discard-draft');
  const orderFeedback = byId('order-feedback');
  const modeBanner = byId('execution-mode');
  const scoreTable = byId('scoreboard-scroll');
  const scoreBody = byId('scoreboard-fills');
  const scoreEmpty = byId('scoreboard-empty');
  const scoreTotal = byId('scoreboard-total');
  let ordersReady = false;
  let orderBusy = false;
  let draft = null;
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
    const isStop = kind === 'stop';
    const isDca = kind === 'dca';
    if (isStop) side.value = 'sell';
    if (isDca) side.value = 'buy';
    side.disabled = kind !== 'smart';
    byId('order-stop-field').hidden = !isStop;
    orderField('triggerRefPrice').disabled = !isStop;
    byId('order-deadline-field').hidden = isStop;
    orderField('deadlineHours').disabled = isStop;
    orderField('deadlineHours').max = isDca ? '24' : '168';
    renderOrderLabels();
  }

  function renderOrderLabels() {
    setText(byId('order-amount-label'), orderField('kind').value === 'dca' ? t('order.periodAmount') : t('order.amount'));
    setText(byId('order-premium-label'), orderField('side').value === 'buy' ? t('order.maxPremium') : t('order.maxDiscount'));
  }

  function updateOrderControls() {
    const expired = draft && draft.expiresAtMs <= Date.now();
    orderFields.disabled = !ordersReady || orderBusy || Boolean(draft && !expired);
    confirmButton.disabled = !ordersReady || orderBusy || Boolean(expired);
    discardButton.disabled = !ordersReady || orderBusy;
    for (const button of orderList.querySelectorAll('button')) button.disabled = !ordersReady || orderBusy;
    if (draft) setText(byId('draft-expiry'), expired
      ? t('order.draftExpired') : t('order.confirmBy', { time: clock.format(draft.expiresAtMs) }));
  }

  function showDraft(next) {
    draft = next;
    byId('order-draft').hidden = !draft;
    if (draft) {
      const { kind, side, asset, amountUsdt, deadlineHours, targetEdgeBps, worstEdgeBps, triggerRefPrice, estimateWait } = draft;
      const timing = kind === 'stop' ? t('order.stopTiming', { price: formatNumber(triggerRefPrice) })
        : kind === 'dca' ? t('order.dcaTiming', { hours: formatNumber(deadlineHours) })
          : t('order.deadlineHours', { hours: formatNumber(deadlineHours) });
      const edges = kind === 'stop' ? t('order.minEdge', { edge: formatBps(worstEdgeBps) })
        : t('order.targetAndMinEdge', { target: formatBps(targetEdgeBps), min: formatBps(worstEdgeBps) });
      setText(byId('draft-description'), `${kindNames[kind]?.()} · ${sideName(side)} ${asset} · ${formatNumber(amountUsdt)} USDT · ${timing} · ${edges}`);
      const wait = estimateWait.medianWaitMs;
      setText(byId('draft-wait'), wait === null ? '—' : wait === 0 ? t('order.immediately') : ageLabel(wait / 1_000));
      setText(byId('draft-probability'), percentage(estimateWait.probability));
      const origin = { monitor: t('order.samples.monitor'), research: t('order.samples.research') }[estimateWait.source];
      setText(byId('draft-estimate-source'), origin
        ? t('order.sampleCount', { origin, count: estimateWait.sampleCount }) : t('order.insufficientSamples'));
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
    const label = `${kindNames[order.kind]?.()} · ${sideName(order.side)} ${order.asset} · ${amount}`;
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
    orderField('deadlineHours').value = kind === 'dca' ? '20' : '24';
    orderField('maxPremium').value = kind === 'stop' ? '1.00' : '0.30';
    syncOrderFields();
  });
  orderField('side').addEventListener('change', syncOrderFields);
  orderForm.addEventListener('submit', event => {
    event.preventDefault();
    const value = name => orderField(name).value;
    const kind = value('kind');
    const input = {
      kind, asset: value('asset'), side: value('side'), amountUsdt: Number(value('amountUsdt')),
      worstEdgeBps: -Math.round(Number(value('maxPremium')) * 100),
      ...(kind === 'stop' ? { triggerRefPrice: Number(value('triggerRefPrice')) }
        : { deadlineHours: Number(value('deadlineHours')) }),
    };
    void editOrder(async () => {
      showDraft(await post('/api/orders/draft', input));
      notice(orderFeedback, '');
    }).then(() => { if (draft) confirmButton.focus(); });
  });
  confirmButton.addEventListener('click', () => {
    if (!draft) return;
    void editOrder(async () => {
      await post(`/api/orders/${encodeURIComponent(draft.id)}/confirm`, { confirm: true });
      showDraft(null);
      notice(orderFeedback, () => t('order.confirmed'), 'positive');
    });
  });
  discardButton.addEventListener('click', () => {
    if (!draft) return;
    void editOrder(async () => {
      await post(`/api/orders/${encodeURIComponent(draft.id)}/cancel`, {}).catch(error => {
        if (error.status !== 404 && error.status !== 410) throw error;
      });
      showDraft(null);
      notice(orderFeedback, () => t('order.draftCancelled'), 'positive');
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
      void editAutoGap(asset, { enabled: card.config.enabled, ...values }, true);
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
        if (!card.dirty && !card.busy) {
          for (const name of settingNames) card.settings[name].value = card.config[name];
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
    const [risk, orders, autoGap, score] = await Promise.allSettled(
      ['/api/risk', '/api/orders', '/api/autogap', '/api/scoreboard'].map(path => getJson(path)),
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
    showDraft(draft);
    shownOrders = '';
    renderOrders();
    for (const [asset, card] of Object.entries(autoCards)) {
      card.fields.enabled.setAttribute('aria-label', t('autoGap.toggleLabel', { asset }));
      renderAutoStatus(card);
    }
    renderScore();
    for (const { localize } of shownFills) localize();
  });
  return refresh;
}
