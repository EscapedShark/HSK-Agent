import { formatNumber, formatSigned } from './lib.js';
import { t } from './i18n.js';

/** Auto-gap settings that chat proposals and AI reviews may change, in display order. */
export const SETTING_KEYS = [
  'enabled', 'entryEdgeBps', 'takeProfitEdgeBps', 'clipUsdt', 'maxInventoryUsdt', 'cooldownMs', 'stopLossBps',
];

export function settingLabel(key) {
  return t(`setting.${key}`);
}

export function formatSetting(key, value) {
  if (value === null || value === undefined) return '—';
  if (key === 'enabled') return value ? t('autoGap.enabled') : t('autoGap.disabled');
  if (key === 'cooldownMs') return t('age.minutes', { minutes: formatNumber(value / 60_000, 1) });
  if (key.endsWith('Bps')) return `${formatNumber(value, 1)} bps`;
  return `${formatNumber(value, 2)} USDT`;
}

/** One "Label: from → to" line per changed setting. */
export function changeLines(changes, current) {
  return SETTING_KEYS.filter(key => Object.hasOwn(changes ?? {}, key)).map(key => {
    const before = current && Object.hasOwn(current, key) ? formatSetting(key, current[key]) : null;
    const after = formatSetting(key, changes[key]);
    return before === null ? `${settingLabel(key)}: ${after}` : `${settingLabel(key)}: ${before} → ${after}`;
  });
}

/** Chat carries the engine comparison; the hourly review stores the same figures in a summary. */
export function replayLine(backtest) {
  let summary = backtest;
  if (backtest?.period) {
    const elapsed = Date.parse(backtest.period.to) - Date.parse(backtest.period.from);
    summary = {
      days: backtest.period.samples > 0 && elapsed >= 0 ? Math.round(elapsed / 86_400_000 * 10) / 10 : null,
      currentTotalUsdt: backtest.current?.totalPnlUsdt, proposedTotalUsdt: backtest.proposed?.totalPnlUsdt,
      currentSells: backtest.current?.sells, proposedSells: backtest.proposed?.sells,
    };
  }
  if (!summary || ![summary.days, summary.currentTotalUsdt, summary.proposedTotalUsdt,
    summary.currentSells, summary.proposedSells].every(Number.isFinite)) return t('replay.unavailable');
  return t('replay.result', {
    days: formatNumber(summary.days, 1), current: formatSigned(summary.currentTotalUsdt),
    proposed: formatSigned(summary.proposedTotalUsdt), sellsBefore: summary.currentSells, sellsAfter: summary.proposedSells,
  });
}

export function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
