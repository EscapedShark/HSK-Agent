import { join } from 'node:path';

export const ASSETS = ['WHSK', 'WETH', 'WBTC'] as const;
export type Asset = typeof ASSETS[number];

export const CHAIN_ID = 177;
export const USDT = { address: '0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029', decimals: 6 };
export const POOLS: Record<Asset, {
  address: string;
  token0: { address: string; decimals: number };
  fee: number;
}> = {
  WHSK: {
    address: '0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC',
    token0: { address: '0xB210D2120d57b758EE163cFfb43e73728c471Cf1', decimals: 18 },
    fee: 3000,
  },
  WETH: {
    address: '0xb92b79ed6b370D5cFee2E14B1D0983C258304C16',
    token0: { address: '0xefd4bC9afD210517803f293ABABd701CaeeCdfd0', decimals: 18 },
    fee: 3000,
  },
  WBTC: {
    address: '0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A',
    token0: { address: '0x6119CA49a79f5825C8B345F8d7aC36B272565b14', decimals: 8 },
    fee: 3000,
  },
};
export const QUOTER_V2 = '0x1095A23A4812185344D9abd5143191D8a3A7E36f';
export const ORACLE_FEEDS = {
  'BTC/USD': '0x204ED500ab56A2E19B051561258E3A45c850360F',
  'HSK/USD': '0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b',
  'USDT/USD': '0x823d7f90f7A3498DB6595886b6B5dC95E6B0B7f3',
  'ETH/USD': '0xbB091f3b515059b7A887eDcC73dC2a2Fa65E0242',
};
export type OracleFeed = keyof typeof ORACLE_FEEDS;
export const ASSET_ORACLE: Record<Asset, OracleFeed> = {
  WHSK: 'HSK/USD',
  WETH: 'ETH/USD',
  WBTC: 'BTC/USD',
};

export type Exchange = 'binance' | 'hashkey' | 'gate' | 'coinbase' | 'mexc' | 'kucoin';
export type QuoteCurrency = 'USDT' | 'USD';
export type ExchangeSourceConfig = {
  asset: Asset;
  source: Exchange;
  symbol: string;
  quote: QuoteCurrency;
  url: string;
};

const EXCHANGE_ENDPOINTS: Record<Exchange, string> = {
  binance: 'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=',
  hashkey: 'https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=',
  gate: 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=',
  coinbase: 'https://api.exchange.coinbase.com/products/',
  mexc: 'https://api.mexc.com/api/v3/ticker/bookTicker?symbol=',
  kucoin: 'https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=',
};

const EXCHANGE_SYMBOLS: Record<Asset, Partial<Record<Exchange, string>>> = {
  WHSK: { gate: 'HSK_USDT', mexc: 'HSKUSDT', kucoin: 'HSK-USDT', hashkey: 'HSKUSDT' },
  WETH: { binance: 'ETHUSDT', hashkey: 'ETHUSDT', gate: 'ETH_USDT', coinbase: 'ETH-USD' },
  WBTC: { binance: 'BTCUSDT', hashkey: 'BTCUSDT', gate: 'BTC_USDT', coinbase: 'BTC-USD' },
};

export const EXCHANGE_SOURCES: readonly ExchangeSourceConfig[] = ASSETS.flatMap(asset =>
  (Object.keys(EXCHANGE_SYMBOLS[asset]) as Exchange[]).map(source => {
    const symbol = EXCHANGE_SYMBOLS[asset][source]!;
    return {
      asset,
      source,
      symbol,
      quote: source === 'coinbase' ? 'USD' : 'USDT',
      url: EXCHANGE_ENDPOINTS[source] + symbol + (source === 'coinbase' ? '/ticker' : ''),
    };
  }),
);

export const ENGINE_DIR = join(import.meta.dirname, '..');
export const DEFAULT_LOG_DIR = join(ENGINE_DIR, 'data', 'monitor');
export const RPC_CONFIG = {
  url: 'https://mainnet.hsk.xyz',
  batchSize: 40,
  timeoutMs: 3000,
  retries: 1,
  retryBaseMs: 250,
};
export const FEED_CONFIG = {
  timeoutMs: 3000,
  retryBaseMs: 5000,
  retryMaxMs: 60000,
  userAgent: 'HSK-Market-Monitor/1.0',
};
export const REFERENCE_CONFIG = {
  maxAgeMs: 15000,
  minSources: 2,
  disagreementThresholdBps: 40,
  // An exchange whose latest quote has a bid-ask spread wider than this, in bps of its mid, does not
  // count towards the reference. Infinity makes every quote count.
  maxQuoteSpreadBps: 100,
  includeUsd: false,
};
export const MONITOR_CONFIG = {
  intervalMs: 5000,
  oracleIntervalMs: 60000,
  orderSizesUsdt: [100] as readonly number[],
};
export const SUMMARY_CONFIG = {
  edgeSizeUsdt: 100,
  gapThresholdsBps: [30, 60, 100, 150, 200],
  episodeThresholdsBps: [80, 120],
  edgeThresholdsBps: [0, 50, 100],
  maxEpisodeCadenceRatio: 1.5,
};
