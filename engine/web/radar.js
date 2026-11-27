import { getLanguage, onLanguageChange, t } from './i18n.js';
import { formatBps, formatNumber, formatSigned } from './lib.js';
import { element } from './settings.js';

const byId = id => document.getElementById(id);
const dash = '—';

function time(ms) {
  return new Intl.DateTimeFormat(getLanguage(), {
    dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC',
  }).format(ms);
}

function table(caption, headers, rows) {
  const scroll = element('div', '', 'scoreboard-scroll');
  const node = element('table', '', 'scoreboard');
  node.append(element('caption', caption));
  const head = node.createTHead().insertRow();
  for (const title of headers) {
    const th = element('th', title);
    th.scope = 'col';
    head.append(th);
  }
  const body = node.createTBody();
  for (const values of rows) {
    const tr = body.insertRow();
    for (const value of values) tr.insertCell().textContent = value;
  }
  scroll.append(node);
  return scroll;
}

function autoGapText({ side, autoGap }) {
  if (!autoGap) return dash;
  if (side === 'buy') {
    const block = autoGap.entryBlockedBy;
    if (block === 'edge') return t('radar.waitEdge');
    return block ? t(`autogap.block.${block}`) : t('radar.entryMet');
  }
  if (!autoGap.exitRule) return t('radar.noInventory');
  const rule = t(`autogap.exit.${autoGap.exitRule}`);
  return t(autoGap.exitMet ? 'radar.exitMet' : 'radar.waitExit', { rule });
}

function opportunityTable(items, routeName) {
  const rows = items.map(item => {
    if (item.kind === 'main_pool') {
      return [`HSKSwap · ${item.asset} · ${t(`order.side.${item.side}`)}`, formatNumber(item.sizeUsdt),
        formatBps(item.netEdgeBps), t('radar.executable'), autoGapText(item)];
    }
    if (item.kind === 'cross_dex') {
      return [routeName(item), formatNumber(item.sizeUsdt), formatBps(item.netEdgeBps), t('radar.watchOnly'), dash];
    }
    return [item.poolLabel, dash, dash, t('radar.watch'), dash];
  });
  return table(t('radar.ranked'), [t('radar.opportunity'), t('radar.size'), t('radar.netEdge'),
    t('radar.execution'), t('autogap.title')], rows);
}

function poolTable(caption, pools, includeTime) {
  const headers = [t('radar.pool'), t('radar.depth')];
  if (includeTime) headers.push(t('radar.created'));
  return table(caption, headers, pools.map(pool => {
    const row = [pool.label, formatNumber(pool.depthUsd, 2)];
    if (includeTime) row.push(Number.isFinite(pool.createdAtMs) ? time(pool.createdAtMs) : dash);
    return row;
  }));
}

function crossDexSections(report, routeName) {
  if (!report) return [element('p', t('radar.crossUnavailable'), 'muted')];
  const venues = table(t('radar.venues'), [t('radar.venue'), t('radar.mid'), t('radar.vsMain'), t('radar.vsRef'),
    t('radar.depth'), t('radar.fee')], report.venues.map(venue => [venue.name, formatNumber(venue.mid, 6),
    formatBps(venue.vsMainPoolBps), formatBps(venue.vsReferenceBps), formatNumber(venue.depthUsd, 2), formatNumber(venue.feeBps)]));
  const best = report.best;
  const outcome = best ? t(report.anyProfitable ? 'radar.profitable' : 'radar.unprofitable', {
    route: routeName(best), size: formatNumber(best.sizeUsdt), net: formatSigned(best.netUsdt, 6),
  }) : t('radar.noRoutes');
  const sizes = table(t('radar.routes'), [t('radar.size'), t('radar.route'), t('radar.netProfit'), t('radar.netEdge')],
    report.sizes.map(({ sizeUsdt, best }) => [formatNumber(sizeUsdt), best ? routeName(best) : dash,
      formatSigned(best?.netUsdt, 6), formatBps(best?.netBps)]));
  return [venues, element('p', outcome), sizes, element('p', t('radar.contract'), 'muted')];
}

export function setupRadarPanel({ getJson }) {
  const scanButton = byId('radar-scan');
  const state = byId('radar-state');
  const body = byId('radar-body');
  const pools = byId('radar-pools');
  const poolCount = byId('radar-pool-count');
  const poolBody = byId('radar-pool-table');
  let data = null;
  let fetching = false;
  let scanning = false;
  let failure = '';

  function render() {
    const scan = data?.scan;
    const status = data?.status;
    scanButton.disabled = fetching || !status || status.running;
    const messages = [];
    if (scanning || status?.running) messages.push(t('radar.scanning'));
    if (scan) messages.push(t('radar.updated', { time: time(scan.updatedAtMs) }));
    if (Number.isFinite(status?.nextScanMs)) messages.push(t('radar.next', { time: time(status.nextScanMs) }));
    if (failure || status?.lastError) messages.push(t('radar.error', { error: failure || status.lastError }));
    if (scan?.errors.length) messages.push(t('radar.partial', { count: scan.errors.length }));
    state.textContent = messages.join(' · ') || (status ? t('radar.waiting') : t('radar.unavailable'));
    const names = new Map(scan?.crossDex?.venues.map(venue => [venue.id, venue.name]));
    const routeName = ({ buyVenue, sellVenue, exact }) => {
      const route = `${names.get(buyVenue) ?? buyVenue} → ${names.get(sellVenue) ?? sellVenue}`;
      return exact === false ? t('radar.estimated', { route }) : route;
    };
    const sections = [];
    if (data?.opportunities.length) {
      sections.push(opportunityTable(data.opportunities, routeName), element('p', t('radar.edgeBasis'), 'muted'));
    }
    else if (status) sections.push(element('p', t('radar.noOpportunities'), 'muted'));
    if (scan) {
      sections.push(...crossDexSections(scan.crossDex, routeName));
      if (scan.newPools.length) sections.push(poolTable(t('radar.newPools'), scan.newPools, true));
      else sections.push(element('p', t('radar.noNewPools'), 'muted'));
      poolCount.textContent = t('radar.poolCount', { count: scan.poolCount });
      poolBody.replaceChildren(...(scan.pools.length ? [poolTable(t('radar.topPools'), scan.pools, false)]
        : [element('p', t('radar.noPools'), 'muted')]));
    }
    pools.hidden = !scan;
    body.replaceChildren(...sections);
  }

  async function refresh(manual = false) {
    if (fetching) return;
    fetching = true;
    scanning = manual;
    scanButton.disabled = true;
    if (manual) render();
    try {
      data = manual ? await getJson('/api/radar/scan', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-HSK-Local': '1' }, body: '{}',
        signal: AbortSignal.timeout(300_000),
      }) : await getJson('/api/radar');
      failure = '';
    } catch (error) {
      if (error.status === 503) data = null;
      failure = error.status === 503 ? '' : error.message;
    } finally {
      fetching = false;
      scanning = false;
      render();
    }
  }

  scanButton.addEventListener('click', () => void refresh(true));
  onLanguageChange(render);
  void refresh();
  window.setInterval(() => void refresh(), 60_000);
}
