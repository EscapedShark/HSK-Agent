import {
  balanceOfData, buildGapChart, chainName, formatBalance, formatBps, formatNumber, normalizeChainId,
} from './lib.js';
import { setupExecutionPanels } from './execution.js';
import { setupChatPanel } from './chat.js';
import { setupReviewPanel } from './review.js';
import { setupRadarPanel } from './radar.js';
import { setupOwnerPanel } from './owner.js';
import { applyStaticText, getLanguage, onLanguageChange, setLanguage, t } from './i18n.js';

const ASSETS = ['WHSK', 'WETH', 'WBTC'];
const MAINNET = '0xb1';
const TESTNET = '0x85';
const REFRESH_MS = 5_000;
const byId = id => document.getElementById(id);

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

document.documentElement.lang = getLanguage();
applyStaticText();
const languageButtons = [...document.querySelectorAll('[data-lang]')];
function markLanguage() {
  for (const button of languageButtons) button.setAttribute('aria-pressed', String(button.dataset.lang === getLanguage()));
}
markLanguage();
onLanguageChange(() => {
  applyStaticText();
  markLanguage();
});
for (const button of languageButtons) button.addEventListener('click', () => setLanguage(button.dataset.lang));

function cards(templateId, containerId) {
  const template = byId(templateId);
  const container = byId(containerId);
  return Object.fromEntries(ASSETS.map(asset => {
    const content = template.content.cloneNode(true);
    const fields = Object.fromEntries([...content.querySelectorAll('[data-field]')]
      .map(element => [element.dataset.field, element]));
    fields.symbol.textContent = asset;
    for (const tip of content.querySelectorAll('[data-tip]')) {
      const tooltipId = `${asset}-${tip.dataset.tip}-tip`;
      tip.querySelector('[role="tooltip"]').id = tooltipId;
      tip.setAttribute('aria-describedby', tooltipId);
    }
    container.append(content);
    return [asset, fields];
  }));
}

const marketCards = cards('market-template', 'markets');
const chartCards = cards('chart-template', 'charts');
const history = {};
let snapshot = {};
let snapshotReceivedAt = 0;
let marketView;
let refreshing = false;

async function getJson(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(4_500), ...options });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw Object.assign(new Error(data?.error ?? `HTTP ${response.status}`), {
      status: response.status, guidance: data?.guidance,
    });
  }
  return response.json();
}

function ageLabel(age) {
  if (age < 60) return t('age.seconds', { seconds: Math.floor(age) });
  if (age < 3_600) return t('age.minutes', { minutes: Math.floor(age / 60) });
  const hours = Math.floor(age / 3_600);
  const minutes = Math.floor((age % 3_600) / 60);
  return minutes ? t('age.hoursMinutes', { hours, minutes }) : t('age.hours', { hours });
}

function renderMarket({ reachable, marketReady, elapsed, records }) {
  let latestAge = Infinity;
  for (const asset of ASSETS) {
    const record = records[asset];
    const card = marketCards[asset];
    if (!record) {
      for (const field of ['pool', 'reference', 'buy', 'sell', 'oracle', 'oracle-age']) {
        setText(card[field], '—');
        delete card[field].dataset.tone;
      }
      setText(card.gap, t('market.gapEmpty'));
      delete card.gap.dataset.level;
      setText(card.sources, t('market.sourcesEmpty'));
      setText(card.age, t('market.waiting'));
      delete card.age.dataset.tone;
      continue;
    }

    const age = record.ageSeconds + elapsed;
    latestAge = Math.min(latestAge, age);
    const stale = record.stale || age > 30;
    const gap = record.gapBps;
    const magnitude = Math.abs(gap);
    const quote = record.quotes.find(entry => entry.sizeUsdt === 100);
    const oracleAge = record.oracle ? Number(record.oracle.ageSeconds) + age : null;
    const oracleStale = oracleAge !== null && oracleAge > 3_600;
    const sources = new Set(record.sources.filter(source => Number.isFinite(source.mid)).map(source => source.source));

    setText(card.pool, formatNumber(record.poolMid));
    setText(card.reference, formatNumber(record.refMid));
    setText(card.gap, t('market.gap', { gap: formatBps(gap) }));
    card.gap.dataset.level = magnitude >= 100 ? 'large' : magnitude >= 50 ? 'medium' : 'small';
    renderEdge(card.buy, quote?.buyEdgeBps);
    renderEdge(card.sell, quote?.sellEdgeBps);
    setText(card.oracle, record.oracle ? `${formatNumber(record.oracle.priceUsd)} USD` : '—');
    setText(card['oracle-age'], oracleAge === null ? '—'
      : oracleStale ? t('market.oracleStale', { age: ageLabel(oracleAge) }) : ageLabel(oracleAge));
    card['oracle-age'].dataset.tone = oracleStale ? 'warning' : '';
    setText(card.sources, t('market.sources', { count: sources.size }));
    const updated = t('market.updated', { age: ageLabel(age) });
    setText(card.age, stale ? t('market.stale', { updated }) : updated);
    card.age.dataset.tone = stale ? 'warning' : '';
  }

  const status = byId('engine-status');
  const age = byId('engine-age');
  const hasData = Number.isFinite(latestAge);
  byId('engine-state').dataset.state = !reachable ? 'offline'
    : !marketReady || !hasData || latestAge > 30 ? 'attention' : 'online';
  setText(status, !reachable ? t('app.offline')
    : !marketReady ? t('app.marketFailed')
      : !hasData ? t('app.marketWaiting')
        : latestAge > 30 ? t('app.marketStale') : t('app.online'));
  age.hidden = !hasData;
  setText(age, hasData ? `· ${t('market.updated', { age: ageLabel(latestAge) })}` : '');
}

function renderEdge(element, value) {
  setText(element, formatBps(value));
  element.dataset.tone = value > 0 ? 'positive' : value < 0 ? 'negative' : '';
}

async function refreshMarket() {
  const [health, market] = await Promise.allSettled([
    getJson('/api/health'),
    getJson('/api/market').then(records => {
      snapshot = records;
      snapshotReceivedAt = Date.now();
    }),
  ]);
  const marketReady = market.status === 'fulfilled';
  marketView = {
    reachable: marketReady || (health.status === 'fulfilled' && health.value.ok),
    marketReady,
    elapsed: Math.max(0, Date.now() - snapshotReceivedAt) / 1_000,
    records: snapshot,
  };
  renderMarket(marketView);
}

async function refreshChart(asset) {
  const chart = chartCards[asset];
  let current = true;
  try {
    history[asset] = await getJson(`/api/history?asset=${asset}&hours=24&maxPoints=500`);
  } catch {
    current = false;
  }
  const svg = buildGapChart(history[asset] ?? [], Date.now());
  setLiveText(chart.unit, current || !svg ? 'bps' : () => t('chart.refreshFailed'));
  if (svg) {
    chart.plot.innerHTML = svg;
  } else {
    const empty = document.createElement('p');
    empty.className = 'chart-empty';
    setLiveText(empty, current ? () => t('chart.noData') : () => t('chart.unavailable'));
    chart.plot.replaceChildren(empty);
  }
}

async function refreshDashboard() {
  if (refreshing) return;
  refreshing = true;
  try {
    await Promise.all([refreshMarket(), refreshExecution(), ...ASSETS.map(refreshChart)]);
  } finally {
    refreshing = false;
  }
}

const connectButton = byId('connect-wallet');
const walletButtons = ['add-mainnet', 'add-testnet', 'switch-mainnet', 'switch-testnet', 'watch-usdt'].map(byId);
const walletAccount = byId('wallet-account');
const walletNetwork = byId('wallet-network');
const walletChain = byId('wallet-chain');
const hskBalance = byId('hsk-balance');
const usdtBalance = byId('usdt-balance');
const networkNote = byId('wallet-network-note');
const feedback = byId('wallet-feedback');
let provider = null;
let account = null;
let chain = null;
let walletBusy = false;
let walletRefreshing = false;
let readVersion = 0;
let networkRequest;
const liveText = new WeakMap();

function resolveText(message) {
  return typeof message === 'function' ? message() : message;
}

function setLiveText(element, message) {
  liveText.set(element, message);
  element.dataset.liveText = '';
  const text = resolveText(message);
  setText(element, text);
  return text;
}

function notice(element, message, tone = '') {
  element.hidden = !setLiveText(element, message);
  element.dataset.tone = tone;
}

function updateButtons() {
  connectButton.disabled = walletBusy || account !== null;
  setLiveText(connectButton, account ? () => t('common.walletConnected') : () => t('common.connectWallet'));
  for (const button of walletButtons) button.disabled = walletBusy || account === null;
}

function showChain(chainId) {
  if (chainId !== chain || chainId === null) {
    setLiveText(hskBalance, '—');
    setLiveText(usdtBalance, '—');
  }
  chain = chainId;
  setText(walletChain, chainId ?? '—');
  setLiveText(walletNetwork, chainId ? () => chainName(chainId) : '—');
}

function setAccount(next) {
  if (account === next) return;
  account = next;
  readVersion += 1;
  walletRefreshing = false;
  showChain(null);
  walletAccount.title = account ?? '';
  setLiveText(walletAccount, account ? `${account.slice(0, 6)}…${account.slice(-4)}` : () => t('wallet.disconnected'));
  notice(networkNote, '');
  updateButtons();
  if (account) void refreshWallet();
}

function firstAccount(accounts) {
  const address = accounts?.[0];
  return typeof address === 'string' && /^0x[\da-f]{40}$/i.test(address) ? address : null;
}

function findMetaMask() {
  const injected = window.ethereum;
  return injected?.providers?.find(candidate => candidate.isMetaMask) ?? (injected?.isMetaMask ? injected : null);
}

function detectMetaMask() {
  if (provider) return;
  provider = findMetaMask();
  if (!provider) {
    notice(feedback, () => t('wallet.noMetaMask'), 'warning');
    return;
  }
  notice(feedback, '');
  provider.on?.('accountsChanged', accounts => {
    if (!account) return;
    const next = firstAccount(accounts);
    setAccount(next);
    if (!next) notice(feedback, () => t('wallet.noCurrentAccount'), 'warning');
  });
  provider.on?.('chainChanged', chainId => {
    if (!account) return;
    showChain(normalizeChainId(chainId));
    void refreshWallet();
  });
  provider.on?.('disconnect', () => {
    setAccount(null);
    notice(feedback, () => t('wallet.reconnect'), 'warning');
  });
}

function networkConfig() {
  networkRequest ??= getJson('/api/network').catch(error => {
    networkRequest = undefined;
    throw error;
  });
  return networkRequest;
}

async function tokenBalance(address, version) {
  const { tokens } = await networkConfig();
  if (version !== readVersion) return '—';
  const token = tokens.find(entry => entry.symbol === 'USDT');
  const result = await provider.request({ method: 'eth_call', params: [
    { to: token.address, data: balanceOfData(address) }, 'latest',
  ] });
  return formatBalance(result, token.decimals);
}

async function refreshWallet() {
  const address = account;
  if (!address) return;
  const version = ++readVersion;
  walletRefreshing = true;
  try {
    const current = normalizeChainId(await provider.request({ method: 'eth_chainId' }));
    if (version !== readVersion) return;
    if (current === null) throw new Error('Invalid chain ID');
    showChain(current);

    if (current !== MAINNET && current !== TESTNET) {
      notice(networkNote, () => t('wallet.wrongNetwork'), 'warning');
      return;
    }
    notice(networkNote, current === TESTNET ? () => t('wallet.usdtMainnet') : '');
    const [native, token] = await Promise.allSettled([
      provider.request({ method: 'eth_getBalance', params: [address, 'latest'] }),
      current === MAINNET ? tokenBalance(address, version) : () => t('wallet.mainnetOnly'),
    ]);
    if (version !== readVersion) return;
    setLiveText(hskBalance, native.status === 'fulfilled' ? formatBalance(native.value, 18) : () => t('wallet.readFailed'));
    setLiveText(usdtBalance, token.status === 'fulfilled' ? token.value : () => t('wallet.readFailed'));
  } catch {
    if (version !== readVersion) return;
    showChain(null);
    notice(networkNote, () => t('wallet.networkReadFailed'), 'warning');
  } finally {
    if (version === readVersion) walletRefreshing = false;
  }
}

function walletError(error) {
  const code = Number(error?.data?.originalError?.code ?? error?.code);
  if (code === 4001) return t('wallet.requestCanceled');
  if (code === 4902) return t('wallet.addNetworkFirst');
  if (code === -32002) return t('wallet.pendingRequest');
  return t('wallet.actionFailed');
}

async function walletAction(action) {
  if (walletBusy) return;
  detectMetaMask();
  if (!provider) return;
  walletBusy = true;
  updateButtons();
  notice(feedback, () => t('wallet.handleRequest'));
  try {
    await action();
  } catch (error) {
    notice(feedback, () => walletError(error), 'warning');
  } finally {
    walletBusy = false;
    updateButtons();
    if (account && !walletRefreshing) void refreshWallet();
  }
}

connectButton.addEventListener('click', () => void walletAction(async () => {
  const accounts = await provider.request({ method: 'eth_requestAccounts' });
  const address = firstAccount(accounts);
  setAccount(address);
  notice(feedback, address ? () => t('wallet.connected') : () => t('wallet.noAccount'), address ? 'positive' : 'warning');
}));

for (const network of ['mainnet', 'testnet']) {
  const label = () => network === 'mainnet' ? t('wallet.mainnet') : t('wallet.testnet');
  byId(`add-${network}`).addEventListener('click', () => void walletAction(async () => {
    const config = await networkConfig().catch(() => null);
    if (!config) {
      notice(feedback, () => t('wallet.networkConfigFailed'), 'warning');
      return;
    }
    await provider.request({ method: 'wallet_addEthereumChain', params: [config[network]] });
    notice(feedback, () => t('wallet.networkAdded', { network: label() }), 'positive');
  }));
  byId(`switch-${network}`).addEventListener('click', () => void walletAction(async () => {
    const chainId = network === 'mainnet' ? MAINNET : TESTNET;
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
    notice(feedback, () => t('wallet.networkSwitched', { network: label() }), 'positive');
  }));
}

byId('watch-usdt').addEventListener('click', () => void walletAction(async () => {
  const config = await networkConfig().catch(() => null);
  const current = normalizeChainId(await provider.request({ method: 'eth_chainId' }));
  if (current !== MAINNET) {
    notice(feedback, () => t('wallet.switchToMainnetFirst'), 'warning');
    return;
  }
  if (!config) {
    notice(feedback, () => t('wallet.tokenConfigFailed'), 'warning');
    return;
  }
  const token = config.tokens.find(entry => entry.symbol === 'USDT');
  const added = await provider.request({ method: 'wallet_watchAsset', params: { type: 'ERC20', options: token } });
  notice(feedback, added ? () => t('wallet.usdtAdded') : () => t('wallet.usdtNotAdded'), added ? 'positive' : 'warning');
}));

detectMetaMask();
window.addEventListener('ethereum#initialized', detectMetaMask, { once: true });
const refreshExecution = setupExecutionPanels({ assets: ASSETS, getJson, ageLabel, notice, explorerUrl });
setupChatPanel({ getJson, notice, refreshExecution });
setupReviewPanel({ getJson, notice, refreshExecution });
setupRadarPanel({ getJson });
setupOwnerPanel({ getJson, notice, findMetaMask, networkConfig });
onLanguageChange(() => {
  if (marketView) renderMarket(marketView);
  for (const element of document.querySelectorAll('[data-live-text]')) {
    setText(element, resolveText(liveText.get(element)));
  }
});
void refreshDashboard();
window.setInterval(() => {
  void refreshDashboard();
  if (account && !walletBusy && !walletRefreshing) void refreshWallet();
}, REFRESH_MS);

async function explorerUrl(hash) {
  const config = await networkConfig();
  const url = new URL(config.mainnet.blockExplorerUrls[0]);
  if (url.protocol !== 'https:') throw new Error('Invalid explorer URL');
  return new URL(`/tx/${hash}`, url).href;
}
