// HSKSwap V3 pool directory built from the factory's PoolCreated logs on Blockscout, with token metadata,
// USD depth from Blockscout token balances, an incremental block cursor and an optional JSON cache file.
// All Blockscout requests go through one serialized, paced client (about 3 requests per second by default).
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { POOLS } from "../config.ts";
import type { Asset } from "../config.ts";
import { decodeAddress, decodeInt, decodeUint, decodeWords } from "../chain/abi.ts";

export const HSKSWAP_V3_FACTORY = "0x972ca9d1662f5e029cd18327d29026532e84c742";
/** keccak256("PoolCreated(address,address,uint24,int24,address)"); the tests recompute it with viem. */
export const POOL_CREATED_TOPIC0 = "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118";
export const BLOCKSCOUT_BASE_URL = "https://hsk.blockscout.com";
/** Blockscout's Etherscan-style getLogs returns at most this many logs per request. */
export const ETHERSCAN_LOGS_LIMIT = 1000;
export const NEW_POOL_WINDOW_MS = 24 * 60 * 60 * 1000;
const CACHE_VERSION = 1;

/** USDT prices of the non-stable known tokens, keyed like config ASSETS. */
export type PoolPrices = Partial<Record<Asset, number | null>>;

export interface KnownToken {
  address: string;
  symbol: string;
  decimals: number;
  /** "USD" for USDT and USDC.e, otherwise the key into PoolPrices. */
  price: "USD" | Asset;
}

/** Canonical tokens, checked on Blockscout 2026-11-26. Lookalikes with the same symbols exist: match by address. */
export const KNOWN_TOKENS: readonly KnownToken[] = [
  { address: "0xb210d2120d57b758ee163cffb43e73728c471cf1", symbol: "WHSK", decimals: 18, price: "WHSK" },
  { address: "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029", symbol: "USDT", decimals: 6, price: "USD" },
  { address: "0xefd4bc9afd210517803f293ababd701caeecdfd0", symbol: "WETH", decimals: 18, price: "WETH" },
  { address: "0x6119ca49a79f5825c8b345f8d7ac36b272565b14", symbol: "WBTC", decimals: 8, price: "WBTC" },
  { address: "0x054ed45810dbbab8b27668922d110669c9d88d0a", symbol: "USDC.e", decimals: 6, price: "USD" },
];
const KNOWN_BY_ADDRESS = new Map(KNOWN_TOKENS.map((token) => [token.address, token]));
const MAIN_POOL_ADDRESSES = new Set(Object.values(POOLS).map(({ address }) => address.toLowerCase()));

export interface SourceError {
  source: string;
  message: string;
}

/** One log as returned by /api?module=logs&action=getLogs. Quantities are hex strings. */
export interface EtherscanLog {
  address: string;
  topics: readonly (string | null)[];
  data: string;
  blockNumber: string;
  timeStamp?: string;
  transactionHash: string;
  logIndex: string;
}

export interface PoolRecord {
  /** Lowercase addresses throughout. */
  address: string;
  token0: string;
  token1: string;
  /** Fee in hundredths of a bp (3000 = 0.3%). */
  fee: number;
  tickSpacing: number;
  createdBlock: number;
  createdAtMs: number | null;
  txHash: string;
  logIndex: number;
}

export interface TokenInfo {
  address: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
}

export interface PoolBalance {
  fetchedAtMs: number;
  token0Raw: string;
  token1Raw: string;
}

export interface DirectoryState {
  factory: string;
  /** Highest block whose PoolCreated logs are known to be complete; null before the first successful scan. */
  lastBlock: number | null;
  /** Ordered by creation. */
  pools: PoolRecord[];
  tokens: Record<string, TokenInfo>;
  balances: Record<string, PoolBalance>;
}

export interface DirectoryRefresh {
  state: DirectoryState;
  errors: SourceError[];
  /** Blockscout requests made by this refresh, retries included. */
  requests: number;
}

export interface PoolTokenView {
  address: string;
  symbol: string | null;
  decimals: number | null;
  /** Matched by address to KNOWN_TOKENS. */
  known: boolean;
  balanceRaw: string | null;
  balance: number | null;
  priceUsd: number | null;
  valueUsd: number | null;
}

export interface RankedPool {
  address: string;
  /** e.g. "WHSK/USDT 0.3%"; tokens outside KNOWN_TOKENS show as SYMBOL(0xabcd), the start of their address. */
  label: string;
  fee: number;
  tickSpacing: number;
  token0: PoolTokenView;
  token1: PoolTokenView;
  /** Sum of priced token balances; unpriced tokens count 0. Null when balances were never read. */
  depthUsd: number | null;
  unpricedTokens: { address: string; symbol: string | null }[];
  balancesAtMs: number | null;
  createdBlock: number;
  createdAtMs: number | null;
  ageHours: number | null;
  isNew: boolean;
  /** One of the three pools the engine already trades. */
  isMainPool: boolean;
  txHash: string;
}

export interface RankOptions {
  nowMs: number;
  newWindowMs?: number;
}

export interface BlockscoutOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Minimum spacing between request starts. */
  minIntervalMs?: number;
  timeoutMs?: number;
  /** Retries after HTTP 429, HTTP 5xx, timeouts and transport errors. */
  retries?: number;
  retryBaseMs?: number;
  maxRetryDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Monotonic clock for pacing; performance.now by default. */
  clock?: () => number;
  userAgent?: string;
}

export interface BlockscoutClient {
  getJson(path: string, signal?: AbortSignal): Promise<unknown>;
  readonly requests: number;
}

export interface PoolDirectoryOptions {
  fetch?: typeof fetch;
  now?: () => number;
  cachePath?: string;
  factory?: string;
  blockscout?: BlockscoutOptions | BlockscoutClient;
  /** Each scan re-reads this many blocks below the cursor in case Blockscout indexed them late. */
  overlapBlocks?: number;
  /** Balances younger than this are reused instead of fetched again. */
  balancesMaxAgeMs?: number;
  maxBalanceFetches?: number;
  maxTokenFetches?: number;
  maxTimestampFetches?: number;
  maxLogPages?: number;
}

export interface PoolDirectory {
  refresh(options?: { toBlock?: number | null; signal?: AbortSignal }): Promise<DirectoryRefresh>;
  state(): DirectoryState;
}

export class BlockscoutError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "BlockscoutError";
    this.status = status;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value);
}

function nonNegativeInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
  return value;
}

/** Parses a hex ("0x1a") or decimal ("26") quantity; "0x" means zero. */
export function parseQuantity(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== "string") throw new TypeError(`Expected a quantity, got ${String(value)}`);
  if (value === "0x") return 0;
  if (!/^(0x[0-9a-f]+|\d+)$/i.test(value)) throw new TypeError(`Expected a quantity, got ${value}`);
  const parsed = Number(BigInt(value));
  if (!Number.isSafeInteger(parsed)) throw new RangeError(`Quantity is too large: ${value}`);
  return parsed;
}

function topicWord(topic: string | null | undefined, name: string): bigint {
  if (typeof topic !== "string" || !/^0x[0-9a-f]{64}$/i.test(topic)) throw new TypeError(`Missing or invalid ${name} topic`);
  return BigInt(topic);
}

/** Decodes PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool). */
export function decodePoolCreated(log: EtherscanLog, factory = HSKSWAP_V3_FACTORY): PoolRecord {
  if (!isAddress(log.address) || log.address.toLowerCase() !== factory.toLowerCase()) {
    throw new Error(`log is not from factory ${factory}`);
  }
  if (log.topics.length !== 4 || log.topics[0]?.toLowerCase() !== POOL_CREATED_TOPIC0) {
    throw new Error("log is not PoolCreated");
  }
  const [tickSpacingWord, poolWord] = decodeWords(log.data, 2);
  if (typeof log.transactionHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(log.transactionHash)) {
    throw new TypeError("invalid transaction hash");
  }
  return {
    address: decodeAddress(poolWord),
    token0: decodeAddress(topicWord(log.topics[1], "token0")),
    token1: decodeAddress(topicWord(log.topics[2], "token1")),
    fee: Number(decodeUint(topicWord(log.topics[3], "fee"), 24)),
    tickSpacing: Number(decodeInt(tickSpacingWord, 24)),
    createdBlock: parseQuantity(log.blockNumber),
    createdAtMs: log.timeStamp === undefined || log.timeStamp === "" ? null : parseQuantity(log.timeStamp) * 1000,
    txHash: log.transactionHash.toLowerCase(),
    logIndex: parseQuantity(log.logIndex),
  };
}

/** Accepts {status:"1",result:[...]} and the "No records found" empty answer; anything else throws. */
export function parseLogsResponse(body: unknown): EtherscanLog[] {
  if (!isObject(body)) throw new BlockscoutError("getLogs response is not an object");
  const { message, result } = body;
  if (Array.isArray(result)) {
    return result.map((entry, index) => {
      if (!isObject(entry) || typeof entry.address !== "string" || !Array.isArray(entry.topics) ||
          typeof entry.data !== "string" || typeof entry.transactionHash !== "string") {
        throw new BlockscoutError(`getLogs entry ${index} is malformed`);
      }
      return entry as unknown as EtherscanLog;
    });
  }
  if (typeof message === "string" && /no (records|logs) found/i.test(message)) return [];
  const detail = typeof result === "string" ? `: ${result}` : "";
  throw new BlockscoutError(`getLogs failed: ${typeof message === "string" ? message : "unknown error"}${detail}`);
}

function parseDecimals(value: unknown): number | null {
  const decimals = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(decimals) && decimals >= 0 && decimals <= 255 ? decimals : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** /api/v2/tokens/{address}, or the `token` object embedded in token-balances entries. */
export function parseTokenInfo(body: unknown, fallbackAddress?: string): TokenInfo {
  if (!isObject(body)) throw new BlockscoutError("token response is not an object");
  const address = body.address_hash ?? body.address ?? fallbackAddress;
  if (!isAddress(address)) throw new BlockscoutError("token response has no address");
  return { address: address.toLowerCase(), symbol: text(body.symbol), name: text(body.name), decimals: parseDecimals(body.decimals) };
}

/** /api/v2/addresses/{address}/token-balances: ERC-20 entries only. */
export function parseTokenBalances(body: unknown): { token: TokenInfo; raw: string }[] {
  if (!Array.isArray(body)) throw new BlockscoutError("token-balances response is not an array");
  return body.flatMap((entry) => {
    if (!isObject(entry) || !isObject(entry.token)) return [];
    if (entry.token.type !== undefined && entry.token.type !== "ERC-20") return [];
    if (typeof entry.value !== "string" || !/^\d+$/.test(entry.value)) return [];
    try {
      return [{ token: parseTokenInfo(entry.token), raw: entry.value }];
    } catch {
      return [];
    }
  });
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal!.reason);
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function headerMs(response: Response): number | null {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  // Blockscout sends x-ratelimit-reset as milliseconds until the window resets.
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  return Number.isFinite(reset) && reset > 0 ? reset : null;
}

/** Serialized, paced JSON GETs against Blockscout with bounded retries on 429/5xx/timeouts. */
export function createBlockscoutClient(options: BlockscoutOptions = {}): BlockscoutClient {
  const baseUrl = options.baseUrl ?? BLOCKSCOUT_BASE_URL;
  const fetcher = options.fetch ?? fetch;
  const minIntervalMs = options.minIntervalMs ?? 350;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const retries = options.retries ?? 2;
  const retryBaseMs = options.retryBaseMs ?? 1_000;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 10_000;
  const sleep = options.sleep ?? abortableSleep;
  const clock = options.clock ?? (() => performance.now());
  const userAgent = options.userAgent ?? "hsk-radar/1.0";
  let queue: Promise<unknown> = Promise.resolve();
  let nextStartAt = -Infinity;
  let requests = 0;

  function holdFor(ms: number) {
    nextStartAt = Math.max(nextStartAt, clock() + Math.min(ms, maxRetryDelayMs));
  }

  async function run(path: string, signal?: AbortSignal): Promise<unknown> {
    const url = new URL(path, baseUrl).toString();
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const wait = nextStartAt - clock();
      if (wait > 0) await sleep(wait, signal);
      nextStartAt = clock() + minIntervalMs;
      requests++;
      const timeout = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await fetcher(url, { headers: { Accept: "application/json", "User-Agent": userAgent }, signal: requestSignal });
      } catch (error) {
        if (signal?.aborted) throw error;
        const failure = timeout.aborted
          ? new BlockscoutError(`timed out after ${timeoutMs} ms: ${path}`)
          : new BlockscoutError(`request failed for ${path}: ${errorMessage(error)}`);
        if (attempt >= retries) throw failure;
        holdFor(retryBaseMs * 2 ** attempt);
        continue;
      }
      const remaining = Number(response.headers.get("x-ratelimit-remaining") ?? NaN);
      if (Number.isFinite(remaining) && remaining <= 1) holdFor(headerMs(response) ?? retryBaseMs);
      if ((response.status === 429 || response.status >= 500) && attempt < retries) {
        await response.body?.cancel().catch(() => undefined);
        holdFor(headerMs(response) ?? retryBaseMs * 2 ** attempt);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new BlockscoutError(`HTTP ${response.status} for ${path}`, response.status);
      }
      try {
        return await response.json() as unknown;
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new BlockscoutError(`invalid JSON from ${path}: ${errorMessage(error)}`);
      }
    }
  }

  return {
    getJson(path: string, signal?: AbortSignal): Promise<unknown> {
      const result = queue.then(() => run(path, signal));
      queue = result.catch(() => undefined);
      return result;
    },
    get requests() {
      return requests;
    },
  };
}

function isClient(value: BlockscoutOptions | BlockscoutClient | undefined): value is BlockscoutClient {
  return typeof (value as BlockscoutClient | undefined)?.getJson === "function";
}

function parseCache(body: unknown, factory: string): DirectoryState {
  if (!isObject(body) || body.version !== CACHE_VERSION) throw new Error(`unsupported cache version`);
  if (body.factory !== factory) throw new Error(`cache is for factory ${String(body.factory)}`);
  const lastBlock = body.lastBlock === null ? null : nonNegativeInteger("lastBlock", body.lastBlock as number);
  if (!Array.isArray(body.pools) || !isObject(body.tokens) || !isObject(body.balances)) throw new Error("cache is malformed");
  const pools = body.pools.map((entry, index): PoolRecord => {
    if (!isObject(entry) || !isAddress(entry.address) || !isAddress(entry.token0) || !isAddress(entry.token1) ||
        !Number.isInteger(entry.fee) || !Number.isInteger(entry.tickSpacing) || !Number.isSafeInteger(entry.createdBlock) ||
        !(entry.createdAtMs === null || Number.isSafeInteger(entry.createdAtMs)) || typeof entry.txHash !== "string" ||
        !Number.isSafeInteger(entry.logIndex)) {
      throw new Error(`cache pool ${index} is malformed`);
    }
    return {
      address: entry.address.toLowerCase(),
      token0: entry.token0.toLowerCase(),
      token1: entry.token1.toLowerCase(),
      fee: entry.fee as number,
      tickSpacing: entry.tickSpacing as number,
      createdBlock: entry.createdBlock as number,
      createdAtMs: entry.createdAtMs as number | null,
      txHash: entry.txHash,
      logIndex: entry.logIndex as number,
    };
  });
  const tokens: Record<string, TokenInfo> = {};
  for (const [address, info] of Object.entries(body.tokens)) {
    if (!isAddress(address) || !isObject(info)) throw new Error(`cache token ${address} is malformed`);
    tokens[address.toLowerCase()] = {
      address: address.toLowerCase(),
      symbol: text(info.symbol),
      name: text(info.name),
      decimals: parseDecimals(info.decimals),
    };
  }
  const balances: Record<string, PoolBalance> = {};
  for (const [pool, balance] of Object.entries(body.balances)) {
    if (!isAddress(pool) || !isObject(balance) || !Number.isFinite(balance.fetchedAtMs) ||
        typeof balance.token0Raw !== "string" || !/^\d+$/.test(balance.token0Raw) ||
        typeof balance.token1Raw !== "string" || !/^\d+$/.test(balance.token1Raw)) {
      throw new Error(`cache balance ${pool} is malformed`);
    }
    balances[pool.toLowerCase()] = {
      fetchedAtMs: balance.fetchedAtMs as number,
      token0Raw: balance.token0Raw,
      token1Raw: balance.token1Raw,
    };
  }
  return { factory, lastBlock, pools, tokens, balances };
}

async function writeCacheFile(path: string, state: DirectoryState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const body = `${JSON.stringify({ version: CACHE_VERSION, ...state }, null, 1)}\n`;
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, body, "utf8");
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    const code = error instanceof Error && "code" in error ? error.code : null;
    // Windows can refuse to replace a file another process holds open; fall back to a direct write.
    if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
    await writeFile(path, body, "utf8");
  }
}

/** Creates the directory. Call refresh() to scan; it never throws for Blockscout or cache failures. */
export function createPoolDirectory(options: PoolDirectoryOptions = {}): PoolDirectory {
  const factory = (options.factory ?? HSKSWAP_V3_FACTORY).toLowerCase();
  if (!isAddress(factory)) throw new RangeError("Invalid factory address");
  const client = isClient(options.blockscout)
    ? options.blockscout
    : createBlockscoutClient({ ...options.blockscout, fetch: options.blockscout?.fetch ?? options.fetch });
  const now = options.now ?? Date.now;
  const overlapBlocks = nonNegativeInteger("overlapBlocks", options.overlapBlocks ?? 900);
  const balancesMaxAgeMs = options.balancesMaxAgeMs ?? 5 * 60_000;
  if (!Number.isFinite(balancesMaxAgeMs) || balancesMaxAgeMs < 0) throw new RangeError("balancesMaxAgeMs must be non-negative");
  const maxBalanceFetches = nonNegativeInteger("maxBalanceFetches", options.maxBalanceFetches ?? 40);
  const maxTokenFetches = nonNegativeInteger("maxTokenFetches", options.maxTokenFetches ?? 40);
  const maxTimestampFetches = nonNegativeInteger("maxTimestampFetches", options.maxTimestampFetches ?? 10);
  const maxLogPages = Math.max(1, nonNegativeInteger("maxLogPages", options.maxLogPages ?? 20));

  let lastBlock: number | null = null;
  const pools = new Map<string, PoolRecord>();
  const tokens = new Map<string, TokenInfo>();
  const balances = new Map<string, PoolBalance>();
  const missingTokens = new Set<string>();
  let loaded = false;

  function snapshot(): DirectoryState {
    const ordered = [...pools.values()].sort((a, b) => a.createdBlock - b.createdBlock || a.logIndex - b.logIndex);
    return structuredClone({
      factory,
      lastBlock,
      pools: ordered,
      tokens: Object.fromEntries(tokens),
      balances: Object.fromEntries(balances),
    });
  }

  async function loadCache(path: string, errors: SourceError[]) {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      errors.push({ source: "cache", message: `could not read ${path}: ${errorMessage(error)}` });
      return;
    }
    try {
      const cached = parseCache(JSON.parse(raw), factory);
      lastBlock = cached.lastBlock;
      for (const pool of cached.pools) pools.set(pool.address, pool);
      for (const [address, info] of Object.entries(cached.tokens)) tokens.set(address, info);
      for (const [pool, balance] of Object.entries(cached.balances)) balances.set(pool, balance);
    } catch (error) {
      errors.push({ source: "cache", message: `ignored ${path}: ${errorMessage(error)}` });
    }
  }

  function seedToken(info: TokenInfo) {
    if (KNOWN_BY_ADDRESS.has(info.address)) return;
    const previous = tokens.get(info.address);
    if (!previous || previous.decimals === null) tokens.set(info.address, info);
  }

  async function scanLogs(toBlock: number | null, errors: SourceError[], signal?: AbortSignal) {
    let fromBlock = lastBlock === null ? 0 : Math.max(0, lastBlock + 1 - overlapBlocks);
    let completeThrough: number | null = null;
    let highestLog = -1;
    try {
      for (let page = 0; ; page++) {
        if (page >= maxLogPages) {
          errors.push({ source: "blockscout:logs", message: `stopped after ${maxLogPages} pages; continuing from block ${fromBlock} next scan` });
          break;
        }
        const query = new URLSearchParams({
          module: "logs",
          action: "getLogs",
          address: factory,
          topic0: POOL_CREATED_TOPIC0,
          fromBlock: String(fromBlock),
          toBlock: toBlock === null ? "latest" : String(toBlock),
        });
        const logs = parseLogsResponse(await client.getJson(`/api?${query}`, signal));
        let pageHighest = -1;
        for (const log of logs) {
          try {
            const record = decodePoolCreated(log, factory);
            const previous = pools.get(record.address);
            pools.set(record.address, previous?.createdAtMs != null && record.createdAtMs === null ? previous : record);
            pageHighest = Math.max(pageHighest, record.createdBlock);
          } catch (error) {
            errors.push({ source: "blockscout:logs", message: `skipped log in tx ${String(log.transactionHash)}: ${errorMessage(error)}` });
            try {
              pageHighest = Math.max(pageHighest, parseQuantity(log.blockNumber));
            } catch {
              // An unparseable block number cannot move the cursor.
            }
          }
        }
        highestLog = Math.max(highestLog, pageHighest);
        if (logs.length < ETHERSCAN_LOGS_LIMIT) {
          completeThrough = toBlock ?? (highestLog >= 0 ? highestLog : null);
          break;
        }
        // A full page may stop inside its last block: everything before that block is complete.
        if (pageHighest <= fromBlock) {
          errors.push({ source: "blockscout:logs", message: `over ${ETHERSCAN_LOGS_LIMIT} PoolCreated logs in block ${fromBlock}; cannot page further` });
          break;
        }
        completeThrough = pageHighest - 1;
        fromBlock = pageHighest;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      errors.push({ source: "blockscout:logs", message: errorMessage(error) });
    }
    if (completeThrough !== null) lastBlock = Math.max(lastBlock ?? -1, completeThrough);
  }

  async function fillTimestamps(errors: SourceError[], signal?: AbortSignal) {
    const pending = [...pools.values()].filter(({ createdAtMs }) => createdAtMs === null).slice(0, maxTimestampFetches);
    for (const pool of pending) {
      try {
        const body = await client.getJson(`/api/v2/blocks/${pool.createdBlock}`, signal);
        const timestamp = isObject(body) && typeof body.timestamp === "string" ? Date.parse(body.timestamp) : NaN;
        if (!Number.isFinite(timestamp)) throw new BlockscoutError("block response has no timestamp");
        pools.set(pool.address, { ...pool, createdAtMs: timestamp });
      } catch (error) {
        if (signal?.aborted) throw error;
        errors.push({ source: "blockscout:blocks", message: `block ${pool.createdBlock}: ${errorMessage(error)}` });
      }
    }
  }

  async function refreshBalances(errors: SourceError[], signal?: AbortSignal) {
    const nowMs = now();
    const fetchedAt = (pool: PoolRecord) => balances.get(pool.address)?.fetchedAtMs ?? -Infinity;
    // Never-read pools first, then the stalest; ties keep creation order.
    const due = [...pools.values()]
      .filter((pool) => !balances.has(pool.address) || nowMs - fetchedAt(pool) >= balancesMaxAgeMs)
      .sort((a, b) => fetchedAt(a) === fetchedAt(b) ? 0 : fetchedAt(a) < fetchedAt(b) ? -1 : 1)
      .slice(0, maxBalanceFetches);
    for (const pool of due) {
      try {
        const entries = parseTokenBalances(await client.getJson(`/api/v2/addresses/${pool.address}/token-balances`, signal));
        for (const { token } of entries) seedToken(token);
        const rawOf = (token: string) => entries.find((entry) => entry.token.address === token)?.raw ?? "0";
        balances.set(pool.address, { fetchedAtMs: now(), token0Raw: rawOf(pool.token0), token1Raw: rawOf(pool.token1) });
      } catch (error) {
        if (signal?.aborted) throw error;
        errors.push({ source: "blockscout:balances", message: `${pool.address}: ${errorMessage(error)}` });
      }
    }
  }

  async function fillTokens(errors: SourceError[], signal?: AbortSignal) {
    const needed = new Set<string>();
    for (const { token0, token1 } of pools.values()) {
      for (const token of [token0, token1]) {
        if (!KNOWN_BY_ADDRESS.has(token) && !tokens.has(token) && !missingTokens.has(token)) needed.add(token);
      }
    }
    for (const address of [...needed].slice(0, maxTokenFetches)) {
      try {
        tokens.set(address, parseTokenInfo(await client.getJson(`/api/v2/tokens/${address}`, signal), address));
      } catch (error) {
        if (signal?.aborted) throw error;
        // A 404 is definitive for this process; other failures are retried next scan.
        if (error instanceof BlockscoutError && error.status === 404) missingTokens.add(address);
        errors.push({ source: "blockscout:tokens", message: `${address}: ${errorMessage(error)}` });
      }
    }
  }

  return {
    async refresh({ toBlock = null, signal } = {}): Promise<DirectoryRefresh> {
      const errors: SourceError[] = [];
      const startRequests = client.requests;
      if (toBlock !== null) nonNegativeInteger("toBlock", toBlock);
      if (!loaded) {
        loaded = true;
        if (options.cachePath) await loadCache(options.cachePath, errors);
      }
      try {
        await scanLogs(toBlock, errors, signal);
        await fillTimestamps(errors, signal);
        await refreshBalances(errors, signal);
        await fillTokens(errors, signal);
      } catch (error) {
        errors.push({ source: "blockscout", message: `scan aborted: ${errorMessage(error)}` });
      }
      if (options.cachePath) {
        try {
          await writeCacheFile(options.cachePath, snapshot());
        } catch (error) {
          errors.push({ source: "cache", message: `could not write ${options.cachePath}: ${errorMessage(error)}` });
        }
      }
      return { state: snapshot(), errors, requests: client.requests - startRequests };
    },
    state: snapshot,
  };
}

function tokenPriceUsd(address: string, prices: PoolPrices): number | null {
  const known = KNOWN_BY_ADDRESS.get(address);
  if (!known) return null;
  if (known.price === "USD") return 1;
  const price = prices[known.price];
  return isPositive(price) ? price : null;
}

function tokenView(address: string, raw: string | null, state: DirectoryState, prices: PoolPrices): PoolTokenView {
  const known = KNOWN_BY_ADDRESS.get(address);
  const info = known ?? state.tokens[address];
  const decimals = info?.decimals ?? null;
  const balance = raw !== null && decimals !== null ? Number(BigInt(raw)) / 10 ** decimals : null;
  const priceUsd = tokenPriceUsd(address, prices);
  return {
    address,
    symbol: info?.symbol ?? null,
    decimals,
    known: known !== undefined,
    balanceRaw: raw,
    balance,
    priceUsd,
    valueUsd: balance !== null && priceUsd !== null ? balance * priceUsd : null,
  };
}

function tokenLabel(view: PoolTokenView): string {
  return view.known ? view.symbol! : `${view.symbol ?? "?"}(${view.address.slice(0, 6)})`;
}

/** Values every pool and ranks by USD depth (unknown depth last, newer pools first among equals). */
export function rankPools(state: DirectoryState, prices: PoolPrices, options: RankOptions): RankedPool[] {
  const newWindowMs = options.newWindowMs ?? NEW_POOL_WINDOW_MS;
  const ranked = state.pools.map((pool): RankedPool => {
    const balance = state.balances[pool.address] ?? null;
    const token0 = tokenView(pool.token0, balance?.token0Raw ?? null, state, prices);
    const token1 = tokenView(pool.token1, balance?.token1Raw ?? null, state, prices);
    const ageMs = pool.createdAtMs === null ? null : options.nowMs - pool.createdAtMs;
    return {
      address: pool.address,
      label: `${tokenLabel(token0)}/${tokenLabel(token1)} ${pool.fee / 10_000}%`,
      fee: pool.fee,
      tickSpacing: pool.tickSpacing,
      token0,
      token1,
      depthUsd: balance === null ? null : (token0.valueUsd ?? 0) + (token1.valueUsd ?? 0),
      unpricedTokens: [token0, token1]
        .filter(({ valueUsd }) => valueUsd === null)
        .map(({ address, symbol }) => ({ address, symbol })),
      balancesAtMs: balance?.fetchedAtMs ?? null,
      createdBlock: pool.createdBlock,
      createdAtMs: pool.createdAtMs,
      ageHours: ageMs === null ? null : ageMs / 3_600_000,
      isNew: ageMs !== null && ageMs < newWindowMs,
      isMainPool: MAIN_POOL_ADDRESSES.has(pool.address),
      txHash: pool.txHash,
    };
  });
  return ranked.sort((a, b) => (b.depthUsd ?? -1) - (a.depthUsd ?? -1) || b.createdBlock - a.createdBlock);
}
