// Live evidence page. Everything is read in the visitor's browser from HSK Chain's public RPC and from public
// exchange APIs; the explorer is only linked to. Text from those sources reaches the page through textContent only.
import {
  EXECUTED_TOPIC, SWAP_TOPIC, axisBound, decodeExecuted, decodeSlot0, decodeSwap, describeFill, edgeBps, formatAge,
  formatAmount, formatBps, formatPercent, formatPrice, gapSeries, gapStats, latestAtOrBefore, priceFromSqrt, shortHash,
} from './lib.js';

const CONFIG = {
  // AgentExecutor on HSK Chain mainnet. Leave empty until it is deployed.
  executor: '',
  // Block the executor was deployed in. With null the page reads its fills for the charted window only.
  executorFromBlock: null,
  rpc: ['https://mainnet.hsk.xyz', 'https://mainnet02.hashkeychain.net'],
  explorer: 'https://hsk.blockscout.com',
  // The public RPC rejects eth_getLogs ranges wider than this.
  logChunkBlocks: 5_000,
  windowDays: 7,
  barSeconds: 900,
  blockSeconds: 2,
  liveRefreshMs: 30_000,
  historyRefreshMs: 300_000,
  pools: [
    { asset: 'WETH', address: '0xb92b79ed6b370D5cFee2E14B1D0983C258304C16', decimals: 18, venue: 'Binance', symbol: 'ETHUSDT' },
    { asset: 'WBTC', address: '0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A', decimals: 8, venue: 'Binance', symbol: 'BTCUSDT' },
    { asset: 'WHSK', address: '0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC', decimals: 18, venue: 'Gate', symbol: 'HSK_USDT' },
  ],
};

// ?executor=0x… looks at another address. That is a preview: the page then makes no claim that the address is Nunchi's.
const requested = new URLSearchParams(location.search).get('executor') ?? '';
const preview = /^0x[0-9a-fA-F]{40}$/.test(requested) && requested.toLowerCase() !== CONFIG.executor.toLowerCase() ? requested : null;
const executor = preview ?? CONFIG.executor;
const executorFromBlock = preview ? null : CONFIG.executorFromBlock;

const state = {
  live: new Map(), block: null, liveAt: null,
  history: new Map(), trades: new Map(CONFIG.pools.map(pool => [pool.asset, []])), opening: new Map(),
  scannedTo: null, scannedAt: null, seen: new Set(), events: [], references: new Map(), fillsError: null, bound: 0.01,
};
const nowS = () => Date.now() / 1000;
const windowStartS = () => nowS() - CONFIG.windowDays * 86_400;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------- network ----------

async function getJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(25_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return response.json();
}

/** One JSON-RPC batch, tried on each endpoint in turn and once more after a pause. */
async function rpc(calls) {
  let failure;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const url of CONFIG.rpc) {
      try {
        const replies = await getJson(url, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(calls.map((call, id) => ({ jsonrpc: '2.0', id, ...call }))),
        });
        const byId = new Map(replies.map(reply => [reply.id, reply]));
        return calls.map((_, id) => {
          const reply = byId.get(id);
          if (!reply || reply.error) throw new Error(reply?.error?.message ?? 'The RPC left a call unanswered');
          return reply.result;
        });
      } catch (error) {
        failure = error;
      }
    }
    await sleep(900);
  }
  throw failure;
}

const hex = number => '0x' + number.toString(16);
const slot0 = (pool, block = 'latest') => ({ method: 'eth_call', params: [{ to: pool.address, data: '0x3850c7bd' }, block] });

/** Run a task over items a few at a time. */
async function inBatches(items, width, task) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  }));
  return results;
}

/** Logs of the given events from the given contracts, read from the chain in ranges the RPC accepts. */
async function chainLogs(addresses, topics, fromBlock, toBlock) {
  const ranges = [];
  for (let start = fromBlock; start <= toBlock; start += CONFIG.logChunkBlocks) {
    ranges.push([start, Math.min(start + CONFIG.logChunkBlocks - 1, toBlock)]);
  }
  const chunks = await inBatches(ranges, 6, async ([from, to]) => (await rpc([{ method: 'eth_getLogs',
    params: [{ address: addresses, topics: [topics], fromBlock: hex(from), toBlock: hex(to) }] }]))[0]);
  return chunks.flat();
}

/** A mid needs both sides of the book. A thin book with one side missing must not turn into half a price. */
function midOf(bid, ask) {
  const [low, high] = [Number(bid), Number(ask)];
  if (!(low > 0) || !(high > 0) || low > high) throw new Error('The exchange returned an incomplete order book');
  return (low + high) / 2;
}

const ascending = bars => bars.filter(bar => bar.close > 0).sort((a, b) => a.open - b.open);
const BINANCE = 'https://data-api.binance.vision/api/v3';
const GATE = 'https://api.gateio.ws/api/v4/spot';
const exchanges = {
  Binance: {
    async mid(symbol) {
      const book = await getJson(`${BINANCE}/ticker/bookTicker?symbol=${symbol}`);
      return midOf(book.bidPrice, book.askPrice);
    },
    async bars(symbol, limit) {
      const rows = await getJson(`${BINANCE}/klines?symbol=${symbol}&interval=15m&limit=${limit}`);
      return ascending(rows.map(row => ({ open: row[0] / 1000, close: Number(row[4]) })));
    },
    /** Close of the one-minute bar that opens at startS, or null if the exchange has none. */
    async minuteClose(symbol, startS) {
      const rows = await getJson(`${BINANCE}/klines?symbol=${symbol}&interval=1m&startTime=${startS * 1000}&limit=1`);
      return rows[0]?.[0] === startS * 1000 && Number(rows[0][4]) > 0 ? Number(rows[0][4]) : null;
    },
  },
  Gate: {
    async mid(pair) {
      const [ticker] = await getJson(`${GATE}/tickers?currency_pair=${pair}`);
      return midOf(ticker?.highest_bid, ticker?.lowest_ask);
    },
    async bars(pair, limit) {
      const rows = await getJson(`${GATE}/candlesticks?currency_pair=${pair}&interval=15m&limit=${limit}`);
      return ascending(rows.map(row => ({ open: Number(row[0]), close: Number(row[2]) })));
    },
    async minuteClose(pair, startS) {
      const rows = await getJson(`${GATE}/candlesticks?currency_pair=${pair}&interval=1m&from=${startS}&to=${startS}`);
      return Number(rows[0]?.[0]) === startS && Number(rows[0][2]) > 0 ? Number(rows[0][2]) : null;
    },
  },
};

// ---------- loading ----------

async function loadLive() {
  const [chain, ...mids] = await Promise.allSettled([
    rpc([{ method: 'eth_blockNumber', params: [] }, ...CONFIG.pools.map(pool => slot0(pool))]),
    ...CONFIG.pools.map(pool => exchanges[pool.venue].mid(pool.symbol)),
  ]);
  if (chain.status === 'fulfilled') state.block = Math.max(state.block ?? 0, Number(BigInt(chain.value[0])));
  CONFIG.pools.forEach((pool, index) => {
    const price = chain.status === 'fulfilled' ? priceFromSqrt(decodeSlot0(chain.value[index + 1]).sqrtPriceX96, pool.decimals) : null;
    const ref = mids[index].status === 'fulfilled' ? mids[index].value : null;
    const error = chain.status === 'rejected' ? 'HSK Chain did not answer' : ref === null ? `${pool.venue} gave no usable price` : null;
    state.live.set(pool.asset, { pool: price, ref, gap: price && ref ? price / ref - 1 : null, error });
  });
  state.liveAt = Date.now();
  renderTiles();
  renderStatus();
  redrawPlots();
}

/**
 * The exchange price a fill is compared with: the close of the last full one-minute bar before the minute of
 * its block. Fills in the same minute share one request. A fill without that bar stays unpriced and is tried
 * again at the next refresh; no coarser bar stands in for it.
 */
async function priceFills() {
  const waiting = state.events.filter(event => event.pool && event.price !== null && event.ref === null);
  await inBatches(waiting, 3, async event => {
    const startS = (Math.floor(event.timeS / 60) - 1) * 60;
    const key = `${event.pool.symbol}:${startS}`;
    if (!state.references.has(key)) {
      state.references.set(key, exchanges[event.pool.venue].minuteClose(event.pool.symbol, startS).catch(() => null));
    }
    const ref = await state.references.get(key);
    if (ref === null) state.references.delete(key);
    else Object.assign(event, { ref, edge: edgeBps(event.side, event.price, ref) });
  });
}

/** Scan the chain from where the last scan stopped, then rebuild every pool's series. */
async function loadHistory() {
  const [head] = await rpc([{ method: 'eth_getBlockByNumber', params: ['latest', false] }]);
  const headBlock = Number(BigInt(head.number));
  const headTimeS = Number(BigInt(head.timestamp));
  const windowFrom = headBlock - CONFIG.windowDays * 86_400 / CONFIG.blockSeconds;
  const scans = [];
  if (state.scannedTo === null) {
    const opening = await rpc(CONFIG.pools.map(pool => slot0(pool, hex(windowFrom))));
    CONFIG.pools.forEach((pool, index) => state.opening.set(pool.asset, priceFromSqrt(decodeSlot0(opening[index]).sqrtPriceX96, pool.decimals)));
    if (executor && executorFromBlock !== null && executorFromBlock < windowFrom) {
      scans.push(chainLogs([executor], [EXECUTED_TOPIC], executorFromBlock, windowFrom - 1));
    }
  }
  // A fallback node can be a block or two behind the one that answered last time. The cursor never moves back.
  const scanFrom = state.scannedTo === null ? windowFrom : state.scannedTo + 1;
  if (scanFrom <= headBlock) {
    scans.push(chainLogs([...CONFIG.pools.map(pool => pool.address), ...(executor ? [executor] : [])],
      [SWAP_TOPIC, EXECUTED_TOPIC], scanFrom, headBlock));
  }
  for (const log of (await Promise.all(scans)).flat()) {
    const key = `${log.transactionHash}:${log.logIndex}`;
    if (state.seen.has(key)) continue;
    state.seen.add(key);
    // Both public nodes stamp logs with the block time. Blocks are two seconds apart if one ever does not.
    log.blockTimestamp ??= hex(headTimeS - CONFIG.blockSeconds * (headBlock - Number(BigInt(log.blockNumber))));
    const pool = CONFIG.pools.find(candidate => candidate.address.toLowerCase() === log.address.toLowerCase());
    if (pool && log.topics[0] === SWAP_TOPIC) state.trades.get(pool.asset).push(decodeSwap(log, pool.decimals));
    else if (executor && log.address.toLowerCase() === executor.toLowerCase() && log.topics[0] === EXECUTED_TOPIC) {
      const event = decodeExecuted(log);
      const traded = CONFIG.pools.find(candidate => candidate.address.toLowerCase() === event.pool.toLowerCase()) ?? null;
      // A pool the page does not know still gets its row and its transaction link, without a price.
      state.events.push({ ...event, poolAddress: event.pool, pool: traded, ref: null, edge: null,
        ...(traded ? describeFill(event, traded.decimals) : { side: null, assetAmount: null, usdtAmount: null, price: null }) });
    }
  }
  state.scannedTo = Math.max(state.scannedTo ?? 0, headBlock);
  state.scannedAt = Date.now();
  state.fillsError = null;

  const limit = CONFIG.windowDays * 86_400 / CONFIG.barSeconds;
  await Promise.all(CONFIG.pools.map(async pool => {
    const earlier = state.history.get(pool.asset);
    try {
      const rawBars = await exchanges[pool.venue].bars(pool.symbol, limit);
      if (!rawBars.length) throw new Error(`${pool.venue} returned no price history`);
      // A bar is known at its close. The bar still forming is known up to now.
      const bars = rawBars.map(bar => ({ t: Math.min(bar.open + CONFIG.barSeconds, nowS()), close: bar.close }));
      const trades = state.trades.get(pool.asset).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
      const series = gapSeries(bars, trades, state.opening.get(pool.asset));
      if (!series.length) throw new Error('no usable samples in the window');
      const inWindow = trades.filter(trade => trade.timeS >= windowStartS());
      state.history.set(pool.asset, { trades: inWindow, bars, series, stats: gapStats(series, inWindow, windowStartS(), nowS()), loadedAt: Date.now(), error: null });
    } catch (error) {
      // Keep what was drawn before and say that it is no longer fresh.
      state.history.set(pool.asset, earlier?.series ? { ...earlier, error: error.message } : { error: error.message });
    }
  }));
  await priceFills();
  renderTiles();
  renderCharts();
  renderFills();
}

// ---------- rendering ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === false || value === null || value === undefined) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  node.append(...children);
  return node;
}

const clock = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const dayLabel = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const utc = seconds => `${clock.format(seconds * 1000)} UTC`;
const timeOfDay = ms => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

function renderStatus() {
  const status = document.getElementById('status');
  if (!state.liveAt) return;
  const time = new Date(state.liveAt).toISOString().slice(11, 19);
  const block = state.block ? ` · block ${state.block.toLocaleString('en-US')}` : '';
  status.textContent = `Prices updated ${time} UTC${block} · refreshes every ${CONFIG.liveRefreshMs / 1000} seconds`;
}

function renderTiles() {
  document.getElementById('tiles').replaceChildren(...CONFIG.pools.map(pool => {
    const live = state.live.get(pool.asset);
    const history = state.history.get(pool.asset);
    const gap = live?.gap ?? null;
    const note = gap === null ? live?.error ?? 'Loading…'
      : Math.abs(gap) < 0.0005 ? 'Pool and exchange agree' : gap > 0 ? 'Pool above the exchange' : 'Pool below the exchange';
    const lastTrade = history?.stats ? history.stats.lastTradeS === null
      ? `none in ${CONFIG.windowDays} days` : `${formatAge(nowS() - history.stats.lastTradeS)} ago` : '…';
    return el('article', { class: 'card tile' },
      el('div', { class: 'tile-label', text: `${pool.asset} / USDT` }),
      el('div', { class: 'tile-value', text: formatPercent(gap) }),
      el('div', { class: 'tile-note', text: note }),
      el('dl', {},
        el('dt', { text: 'Pool' }), el('dd', { text: formatPrice(live?.pool) }),
        el('dt', { text: pool.venue }), el('dd', { text: formatPrice(live?.ref) }),
        el('dt', { text: 'Last pool trade' }), el('dd', { text: lastTrade })));
  }));
}

function ticks(bound) {
  const step = bound <= 0.03 ? 0.01 : bound <= 0.06 ? 0.02 : 0.05;
  const values = [0];
  for (let value = step; value <= bound + 1e-9; value += step) values.push(value, -value);
  return values.sort((a, b) => a - b);
}

/** The series as drawn: its last point is the live reading, so the end of the line always matches the tile above. */
function drawnSeries(pool, data) {
  const live = state.live.get(pool.asset);
  if (live?.gap === null || live?.gap === undefined) return data.series;
  const lastT = data.series[data.series.length - 1].t;
  return [...data.series.slice(0, -1), { t: Math.max(lastT, state.liveAt / 1000), pool: live.pool, ref: live.ref, gap: live.gap }];
}

/** The fills in scope, newest first: everything since the deployment block if it is set, else the charted window. */
function shownFills() {
  return state.events.filter(event => executorFromBlock !== null || event.timeS >= windowStartS()).sort((a, b) => b.timeS - a.timeS);
}

function drawPlot(plot, pool, data) {
  const series = drawnSeries(pool, data);
  const bound = state.bound;
  const width = Math.max(280, plot.clientWidth), height = 210;
  const margin = { top: 12, right: 60, bottom: 24, left: 42 };
  const innerWidth = width - margin.left - margin.right, innerHeight = height - margin.top - margin.bottom;
  const first = series[0].t, last = series[series.length - 1].t;
  const x = t => margin.left + (t - first) / (last - first || 1) * innerWidth;
  const y = gap => margin.top + (bound - gap) / (2 * bound) * innerHeight;
  const latest = series[series.length - 1];
  const fills = shownFills().filter(fill => fill.pool === pool && fill.timeS >= first && fill.timeS <= last);

  const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', tabindex: '0',
    'aria-label': `${pool.asset} pool price against ${pool.venue} over the last ${CONFIG.windowDays} days. Latest gap ${formatPercent(latest.gap)}. Use the left and right arrow keys to read values.` });
  for (const value of ticks(bound)) {
    root.append(
      svg('line', { class: value === 0 ? 'zero-line' : 'grid-line', x1: margin.left, x2: width - margin.right, y1: y(value), y2: y(value) }),
      Object.assign(svg('text', { x: margin.left - 8, y: y(value) + 4, 'text-anchor': 'end' }), { textContent: formatPercent(value, 0) }));
  }
  const dayStep = innerWidth < 460 ? 2 : 1;
  for (let day = Math.ceil(first / 86_400), count = 0; day * 86_400 <= last; day++, count++) {
    if (count % dayStep) continue;
    root.append(Object.assign(svg('text', { x: x(day * 86_400), y: height - 6, 'text-anchor': 'middle' }), { textContent: dayLabel.format(day * 86_400_000) }));
  }
  const line = series.map((point, index) => `${index ? 'L' : 'M'}${x(point.t).toFixed(1)},${y(point.gap).toFixed(1)}`).join('');
  root.append(
    svg('path', { class: 'gap-area', d: `${line}L${x(last).toFixed(1)},${y(0).toFixed(1)}L${x(first).toFixed(1)},${y(0).toFixed(1)}Z` }),
    svg('path', { class: 'gap-line', d: line }));
  for (const fill of fills) {
    const at = latestAtOrBefore(series, fill.timeS) ?? series[0];
    root.append(svg('circle', { class: 'fill-dot', cx: x(fill.timeS), cy: y(at.gap), r: 5 }));
  }
  const crosshair = svg('line', { class: 'crosshair', y1: margin.top, y2: height - margin.bottom, visibility: 'hidden' });
  root.append(crosshair,
    svg('circle', { class: 'end-dot', cx: x(latest.t), cy: y(latest.gap), r: 5 }),
    Object.assign(svg('text', { class: 'end-label', x: x(latest.t) + 10, y: y(latest.gap) + 4 }), { textContent: formatPercent(latest.gap) }));

  const tooltip = el('div', { class: 'tooltip', hidden: true });
  let active = series.length - 1;
  function show(index) {
    active = Math.max(0, Math.min(series.length - 1, index));
    const point = series[active];
    const px = x(point.t);
    crosshair.setAttribute('x1', px); crosshair.setAttribute('x2', px); crosshair.setAttribute('visibility', 'visible');
    const near = fills.filter(fill => Math.abs(fill.timeS - point.t) <= CONFIG.barSeconds);
    tooltip.replaceChildren(
      el('strong', { text: formatPercent(point.gap) }),
      el('div', { class: 'row' }, el('span', { text: 'Pool' }), el('b', { text: formatPrice(point.pool) })),
      el('div', { class: 'row' }, el('span', { text: pool.venue }), el('b', { text: formatPrice(point.ref) })),
      ...near.map(fill => el('div', { class: 'row' },
        el('span', { text: `${preview ? 'Fill' : 'Nunchi'} ${fill.side === 'buy' ? 'bought' : 'sold'}` }), el('b', { text: formatBps(fill.edge) }))),
      el('div', { class: 'when', text: utc(point.t) }));
    tooltip.hidden = false;
    const scale = plot.clientWidth / width;
    const left = px * scale + 12 + tooltip.offsetWidth > plot.clientWidth ? px * scale - 12 - tooltip.offsetWidth : px * scale + 12;
    tooltip.style.transform = `translate(${Math.max(0, left)}px, ${margin.top}px)`;
  }
  function hide() { tooltip.hidden = true; crosshair.setAttribute('visibility', 'hidden'); }
  function nearest(clientX) {
    const box = root.getBoundingClientRect();
    const t = first + ((clientX - box.left) / box.width * width - margin.left) / innerWidth * (last - first);
    let low = 0, high = series.length - 1;
    while (high - low > 1) { const middle = (low + high) >> 1; if (series[middle].t < t) low = middle; else high = middle; }
    return Math.abs(series[low].t - t) <= Math.abs(series[high].t - t) ? low : high;
  }
  root.addEventListener('pointermove', event => show(nearest(event.clientX)));
  root.addEventListener('pointerleave', hide);
  root.addEventListener('focus', () => show(active));
  root.addEventListener('blur', hide);
  root.addEventListener('keydown', event => {
    const move = { ArrowLeft: -1, ArrowRight: 1, PageUp: -24, PageDown: 24 }[event.key];
    if (event.key === 'Home') show(0);
    else if (event.key === 'End') show(series.length - 1);
    else if (event.key === 'Escape') hide();
    else if (move) show(active + move);
    else return;
    event.preventDefault();
  });
  plot.replaceChildren(root, tooltip);
}

function tradeTable(pool, data) {
  const shown = data.trades.slice(-200).reverse();
  return el('table', {},
    el('caption', { text: `${pool.asset} pool trades in the last ${CONFIG.windowDays} days, newest first`
      + (data.trades.length > shown.length ? ` (the latest ${shown.length} of ${data.trades.length})` : '') + '.' }),
    el('thead', {}, el('tr', {}, ...['Time', 'Pool price after', `${pool.venue} price`, 'Gap'].map(text => el('th', { scope: 'col', text })))),
    el('tbody', {}, ...shown.map(trade => {
      const ref = latestAtOrBefore(data.bars, trade.timeS)?.close ?? null;
      return el('tr', {},
        el('td', { text: utc(trade.timeS) }), el('td', { text: formatPrice(trade.price) }),
        el('td', { text: formatPrice(ref) }), el('td', { text: ref ? formatPercent(trade.price / ref - 1) : '—' }));
    })));
}

const plots = [];
/** One axis for all three charts, wide enough for everything drawn, the live readings included. */
function setBound() {
  const gaps = CONFIG.pools.flatMap(pool => {
    const data = state.history.get(pool.asset);
    return data?.series?.length ? drawnSeries(pool, data).map(point => Math.abs(point.gap)) : [];
  });
  state.bound = axisBound(Math.max(0, ...gaps));
}

/** Redraw every plot, leaving alone one the reader is pointing at or reading with the keyboard. */
function redrawPlots() {
  setBound();
  for (const item of plots) {
    if (item.plot.querySelector('.tooltip:not([hidden])')) continue;
    drawPlot(item.plot, item.pool, item.data);
  }
}

function renderCharts() {
  const hasFills = shownFills().some(fill => fill.pool);
  plots.length = 0;
  document.getElementById('charts').replaceChildren(...CONFIG.pools.map(pool => {
    const data = state.history.get(pool.asset);
    const title = el('h3', { class: 'chart-title', text: `${pool.asset} / USDT pool against ${pool.venue}` });
    if (!data?.series?.length) {
      return el('article', { class: 'card chart' }, title,
        el('p', { class: 'chart-sub', text: data?.error ? `This pool's history could not be loaded: ${data.error}` : 'Loading seven days of trades…' }));
    }
    const { stats } = data;
    const plot = el('div', { class: 'plot' });
    const table = el('div', { class: 'table-scroll', hidden: true }, tradeTable(pool, data));
    const toggle = el('button', { class: 'ghost', type: 'button', text: 'Show trades as a table', 'aria-expanded': 'false', onclick: () => {
      table.hidden = !table.hidden;
      toggle.setAttribute('aria-expanded', String(!table.hidden));
      toggle.textContent = table.hidden ? 'Show trades as a table' : 'Hide the table';
    } });
    plots.push({ plot, pool, data });
    const closes = `More than 1% apart at ${Math.round(stats.aboveOnePercentShare * 100)}% of ${data.series.length.toLocaleString('en-US')} fifteen-minute closes`;
    const freshness = `history as of ${timeOfDay(data.loadedAt)}${data.error ? ', the latest refresh failed' : ''}`;
    return el('article', { class: 'card chart' },
      el('div', { class: 'chart-head' },
        el('div', {}, title, el('p', { class: 'chart-sub', text:
          `${closes} · ${stats.tradeCount.toLocaleString('en-US')} pool trades · longest spell without one ${formatAge(stats.longestQuietS)} · ${freshness}` })),
        el('div', { class: 'chart-tools' },
          hasFills && el('div', { class: 'legend' },
            el('span', {}, el('i', { class: 'key-line' }), 'Gap'), el('span', {}, el('i', { class: 'key-dot' }), preview ? 'Fill' : 'Nunchi fill')),
          toggle)),
      plot, table);
  }));
  setBound();
  for (const item of plots) drawPlot(item.plot, item.pool, item.data);
}

function renderFills() {
  const host = document.getElementById('fills');
  const link = document.getElementById('contract-link');
  document.getElementById('fills-title').textContent = preview ? 'Fills of a previewed address' : 'Nunchi’s fills on mainnet';
  if (!executor) {
    host.replaceChildren(el('div', { class: 'card notice' },
      el('strong', { text: 'The executor contract is not on mainnet yet.' }),
      'Once it is deployed, this section lists its fills straight from its events, with a link to each transaction. Until then the engine runs in shadow mode: live prices, simulated fills.'));
    return;
  }
  link.href = `${CONFIG.explorer}/address/${executor}`;
  link.textContent = preview ? 'Previewed address' : 'Contract';
  link.hidden = false;
  const scope = executorFromBlock === null ? `in the last ${CONFIG.windowDays} days` : `since block ${executorFromBlock.toLocaleString('en-US')}`;
  const parts = [preview && el('div', { class: 'card notice' },
    el('strong', { text: `Preview of ${executor}` }),
    'This address comes from the page link, not from the project. Nothing below is a statement about Nunchi.')];
  const fills = shownFills();
  if (state.fillsError && !fills.length) {
    parts.push(el('div', { class: 'card notice' }, el('strong', { text: 'The fills could not be loaded.' }), state.fillsError));
  } else if (state.scannedTo === null) {
    parts.push(el('div', { class: 'card notice', text: 'Reading the address’s events…' }));
  } else if (!fills.length) {
    parts.push(el('div', { class: 'card notice' },
      el('strong', { text: `No fills ${scope}.` }), 'The page found no Executed events from this address in that range.'));
  } else {
    // The rows stay on screen when a later scan fails, so say how old they are.
    if (state.fillsError) {
      parts.push(el('div', { class: 'card notice' },
        el('strong', { text: 'The latest read of the chain failed.' }),
        `The fills below are as of ${timeOfDay(state.scannedAt)}. Newer ones may be missing.`));
    }
    const known = fills.filter(fill => fill.usdtAmount !== null);
    const priced = known.filter(fill => fill.edge !== null);
    const volume = known.reduce((sum, fill) => sum + fill.usdtAmount, 0);
    const pricedVolume = priced.reduce((sum, fill) => sum + fill.usdtAmount, 0);
    const average = pricedVolume ? priced.reduce((sum, fill) => sum + fill.edge * fill.usdtAmount, 0) / pricedVolume : null;
    const usdt = value => `${value.toLocaleString('en-US', { maximumFractionDigits: 0 })} USDT`;
    const stat = (label, value, note) => el('article', { class: 'card tile' },
      el('div', { class: 'tile-label', text: label }), el('div', { class: 'tile-value', text: value }), el('div', { class: 'tile-note', text: note }));
    parts.push(
      el('div', { class: 'summary' },
        stat('Fills', fills.length.toLocaleString('en-US'), scope),
        stat('Volume', usdt(volume), known.length < fills.length ? `USDT side of ${known.length} of ${fills.length} fills` : 'USDT side of every fill'),
        stat('Average edge', formatBps(average), priced.length < known.length
          ? `weighted by volume, over the ${usdt(pricedVolume)} that has an exchange price`
          : 'against the exchange, weighted by volume')),
      el('div', { class: 'card fills' }, el('div', { class: 'table-scroll' }, el('table', {},
        el('caption', { text: `Executed events ${scope}, newest first. A dash means the page has no price for that fill.` }),
        el('thead', {}, el('tr', {}, ...['Time', 'Pool', 'Side', 'Size', 'Fill price', 'Exchange price', 'Edge', 'Transaction']
          .map(text => el('th', { scope: 'col', text })))),
        el('tbody', {}, ...fills.map(fill => el('tr', {},
          el('td', { text: utc(fill.timeS) }),
          el('td', { class: 'text', text: fill.pool ? `${fill.pool.asset} / USDT` : shortHash(fill.poolAddress) }),
          el('td', { class: 'text', text: fill.side === 'buy' ? 'Buy' : fill.side === 'sell' ? 'Sell' : '—' }),
          el('td', { text: fill.assetAmount === null ? '—' : `${formatAmount(fill.assetAmount)} ${fill.pool.asset}` }),
          el('td', { text: formatPrice(fill.price) }),
          el('td', { text: fill.ref ? `${formatPrice(fill.ref)} · ${fill.pool.venue}` : '—' }),
          el('td', { class: fill.edge === null ? '' : fill.edge >= 0 ? 'pos' : 'neg', text: formatBps(fill.edge) }),
          el('td', {}, el('a', { href: `${CONFIG.explorer}/tx/${fill.txHash}`, text: shortHash(fill.txHash) })))))))));
  }
  host.replaceChildren(...parts.filter(Boolean));
}

// ---------- start ----------

function report(error) {
  document.getElementById('status').textContent = `Some data could not be loaded: ${error.message}`;
}

/** A scan failed: say so in every card, keeping whatever was drawn before. */
function failHistory(error) {
  for (const pool of CONFIG.pools) {
    const earlier = state.history.get(pool.asset);
    state.history.set(pool.asset, earlier?.series ? { ...earlier, error: error.message } : { error: error.message });
  }
  if (executor) state.fillsError = error.message;
  renderCharts();
  renderFills();
  report(error);
}

/** Run a task again only after its last run has finished, so two runs never overlap. */
async function every(ms, task, onError) {
  for (;;) {
    try { await task(); } catch (error) { onError(error); }
    await sleep(ms);
  }
}

let resizeTimer;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(redrawPlots, 150);
}).observe(document.getElementById('charts'));

renderTiles();
renderCharts();
renderFills();
every(CONFIG.liveRefreshMs, loadLive, report);
every(CONFIG.historyRefreshMs, loadHistory, failHistory);
