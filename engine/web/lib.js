import { EXECUTOR_OWNER_ABI, EXECUTOR_OWNER_SELECTORS } from './executor-abi.js';
import { getLanguage, t } from './i18n.js';

const MISSING = '—';
const UINT256_LIMIT = 1n << 256n;
const ABI_INTEGER_BITS = { uint256: 256n, uint16: 16n, uint32: 32n, int24: 24n };
const bpsNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const wholeNumber = new Intl.NumberFormat('zh-CN');
const utcTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function formatNumber(value, maxFractionDigits = 4) {
  if (!Number.isFinite(value)) return MISSING;
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: maxFractionDigits }).format(value);
}

export function formatBps(value) {
  if (!Number.isFinite(value)) return MISSING;
  const magnitude = bpsNumber.format(Math.abs(value));
  const sign = magnitude === '0' ? '' : value < 0 ? '−' : '+';
  return `${sign}${magnitude} bps`;
}

export function formatSigned(value, maxFractionDigits = 2) {
  if (!Number.isFinite(value)) return MISSING;
  return new Intl.NumberFormat(getLanguage(), { maximumFractionDigits: maxFractionDigits, signDisplay: 'always' }).format(value);
}

export function normalizeChainId(chainId) {
  if (typeof chainId === 'number' && Number.isSafeInteger(chainId) && chainId >= 0) {
    return `0x${chainId.toString(16)}`;
  }
  if (typeof chainId === 'string' && /^(?:0x[\da-f]+|\d+)$/i.test(chainId)) {
    return `0x${BigInt(chainId).toString(16)}`;
  }
  return null;
}

export function chainName(chainId) {
  switch (normalizeChainId(chainId)) {
    case '0xb1': return 'HSKChain';
    case '0x85': return 'HSKChain Testnet';
    default: return t('lib.unknownNetwork');
  }
}

export function isAddress(value) {
  return typeof value === 'string' && /^0x[\da-f]{40}$/i.test(value);
}

export function isOwnerAccount(account, owner) {
  return isAddress(account) && isAddress(owner) && account.toLowerCase() === owner.toLowerCase();
}

export function matchesChainId(actual, expected) {
  const normalized = normalizeChainId(actual);
  return normalized !== null && normalized === normalizeChainId(expected);
}

export function balanceOfData(address) {
  if (!isAddress(address)) throw localizedError(TypeError, () => t('lib.invalidWalletAddress'));
  return `0x70a08231${address.slice(2).toLowerCase().padStart(64, '0')}`;
}

export function formatBalance(raw, decimals) {
  if (typeof raw !== 'string' || !/^0x[\da-f]+$/i.test(raw)) return MISSING;
  const digits = BigInt(raw).toString().padStart(decimals + 1, '0');
  if (decimals === 0) return wholeNumber.format(BigInt(digits));
  const whole = wholeNumber.format(BigInt(digits.slice(0, -decimals)));
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

function localizedError(ErrorType, localize) {
  return Object.assign(new ErrorType(localize()), { localize });
}

function exactInteger(value) {
  if (typeof value === 'bigint' || Number.isSafeInteger(value)
    || (typeof value === 'string' && /^-?\d+$/.test(value))) {
    return BigInt(value);
  }
  throw localizedError(TypeError, () => t('lib.invalidInteger'));
}

function checkTokenDecimals(decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw localizedError(RangeError, () => t('lib.invalidTokenDecimals'));
  }
}

export function parseTokenAmount(input, decimals) {
  checkTokenDecimals(decimals);
  const amount = typeof input === 'string' ? input.trim() : '';
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(amount)) {
    throw localizedError(TypeError, () => t('lib.invalidNonnegativeAmount'));
  }
  const [whole, fraction = ''] = amount.split('.');
  if (fraction.length > decimals) throw localizedError(RangeError, () => t('lib.amountPrecision', { decimals }));
  const raw = BigInt(whole + fraction.padEnd(decimals, '0'));
  if (raw >= UINT256_LIMIT) throw localizedError(RangeError, () => t('lib.amountRange'));
  return raw;
}

export function formatTokenAmount(raw, decimals) {
  checkTokenDecimals(decimals);
  const integer = exactInteger(raw);
  if (integer < 0n || integer >= UINT256_LIMIT) throw localizedError(RangeError, () => t('lib.amountRange'));
  if (decimals === 0) return integer.toString();
  const digits = integer.toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

function encodeAbiWord(type, value) {
  if (type === 'address') {
    if (!isAddress(value)) throw localizedError(TypeError, () => t('lib.invalidContractAddress'));
    return value.slice(2).toLowerCase().padStart(64, '0');
  }
  if (type === 'bool') {
    if (typeof value !== 'boolean') throw localizedError(TypeError, () => t('lib.invalidBoolean'));
    return (value ? '1' : '0').padStart(64, '0');
  }
  const bits = ABI_INTEGER_BITS[type];
  if (bits === undefined) throw localizedError(TypeError, () => t('lib.unsupportedAbiType', { type }));
  const integer = exactInteger(value);
  const signed = type === 'int24';
  const limit = 1n << (signed ? bits - 1n : bits);
  if (integer < (signed ? -limit : 0n) || integer >= limit) {
    throw localizedError(RangeError, () => t('lib.abiRange', { type }));
  }
  return BigInt.asUintN(256, integer).toString(16).padStart(64, '0');
}

/** ERC-20 transfer(recipient, amount) calldata, used to deposit tokens into the executor. */
export function transferData(recipient, amount) {
  return `0xa9059cbb${encodeAbiWord('address', recipient)}${encodeAbiWord('uint256', amount)}`;
}

export function encodeExecutorCall(name, args = []) {
  const method = EXECUTOR_OWNER_ABI.find(entry => entry.name === name);
  if (!method) throw localizedError(TypeError, () => t('lib.unsupportedContractOperation'));
  if (!Array.isArray(args) || args.length !== method.inputs.length) {
    throw localizedError(TypeError, () => t('lib.abiArgumentCount', { name }));
  }
  const words = method.inputs.map(({ type }, index) => encodeAbiWord(type, args[index]));
  return `0x${EXECUTOR_OWNER_SELECTORS[name]}${words.join('')}`;
}

function pointTime(point) {
  return typeof point?.t === 'number' ? point.t : Date.parse(point?.t);
}

function hasGap(point) {
  return point && Number.isFinite(pointTime(point)) && Number.isFinite(point.gapBps);
}

function coordinate(value) {
  return Number(value.toFixed(2));
}

export function buildSvgPath(points, xScale, yScale) {
  const commands = [];
  let penDown = false;
  for (const point of points) {
    if (!hasGap(point)) {
      penDown = false;
      continue;
    }
    const x = xScale(pointTime(point));
    const y = yScale(point.gapBps);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      penDown = false;
      continue;
    }
    commands.push(`${penDown ? 'L' : 'M'} ${coordinate(x)} ${coordinate(y)}`);
    penDown = true;
  }
  return commands.join(' ');
}

export function buildGapChart(points, endMs) {
  const startMs = endMs - 24 * 60 * 60 * 1000;
  const windowPoints = points.filter(point => pointTime(point) >= startMs && pointTime(point) <= endMs);
  if (!windowPoints.some(hasGap)) return '';

  const left = 48;
  const right = 348;
  const top = 14;
  const bottom = 132;
  const peak = windowPoints.reduce((max, point) => hasGap(point) ? Math.max(max, Math.abs(point.gapBps)) : max, 0);
  const extent = Math.max(125, Math.ceil(peak / 25) * 25 + 25);
  const xScale = time => left + (time - startMs) / (endMs - startMs) * (right - left);
  const yScale = value => top + (1 - value / extent) / 2 * (bottom - top);
  const guides = [100, 50, 0, -50, -100].map(value => {
    const y = coordinate(yScale(value));
    const label = extent <= 225 || value === 0 ? axisLabel(value, y) : '';
    return `<line class="${value === 0 ? 'chart-zero' : 'chart-guide'}" x1="${left}" x2="${right}" y1="${y}" y2="${y}"/>${label}`;
  }).join('');
  const bounds = extent > 225 ? axisLabel(extent, top) + axisLabel(-extent, bottom) : '';
  const nowTicks = [startMs, (startMs + endMs) / 2, endMs];
  const timeLabels = nowTicks.map((time, index) => {
    const anchor = ['start', 'middle', 'end'][index];
    return `<text class="chart-label" x="${xScale(time)}" y="155" text-anchor="${anchor}">${utcTime.format(time)}</text>`;
  }).join('');
  const isolated = windowPoints.map((point, index) => {
    if (!hasGap(point) || hasGap(windowPoints[index - 1]) || hasGap(windowPoints[index + 1])) return '';
    return `<circle class="chart-dot" cx="${coordinate(xScale(pointTime(point)))}" cy="${coordinate(yScale(point.gapBps))}" r="2.5"/>`;
  }).join('');
  return `<svg viewBox="0 0 356 166" role="img" aria-label="${t('chart.gapAria')}" data-i18n-aria-label="chart.gapAria">
    ${guides}${bounds}${timeLabels}
    <path class="chart-path" d="${buildSvgPath(windowPoints, xScale, yScale)}"/>${isolated}
  </svg>`;
}

function axisLabel(value, y) {
  return `<text class="chart-label" x="39" y="${y}" dy="0.34em" text-anchor="end">${value > 0 ? '+' : ''}${value}</text>`;
}
