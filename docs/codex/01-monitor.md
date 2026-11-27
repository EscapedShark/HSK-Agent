# Codex task 01: read-only market monitor (engine/)

## Goal
Build a read-only market monitor for HSK Chain in `E:\HSK\engine`, using TypeScript on Node 24 with no npm dependencies. Every 5 seconds it records, for the three main HSKSwap pools:
- the pool mid price;
- exact QuoterV2 quotes for standard order sizes;
- reference prices from several centralized exchanges;
- the on-chain APRO oracle price and its age.

From these it computes the gap between pool and exchange, writes JSONL logs, and provides a summary command.

## Context
- This is a hackathon project (HSK Chain Horizon Hackathon, AI Agent Trading track). The product is an agent that fills user orders on HSKSwap at better prices. It does this by exploiting the fact that HSKSwap's main pools lag centralized-exchange prices.
- This monitor is the first module of the trading engine. Later modules (order engine, transaction client, HTTP API) will import its code, so structure it as reusable modules rather than one script.
- Read these first:
  - `docs/PLAN.md` sections 2, 3, 5.1, 5.2 and 5.6;
  - `research/FINDINGS.md` sections 2, 6 and 8.
- The repo is a fresh git repo with no commits. `engine/` contains only `engine/test/fixtures/`, which holds recorded real responses. Do not modify the fixtures.

## Hard constraints
1. **Read-only.** Never construct, sign or send transactions. No private keys, no wallets, no `eth_sendRawTransaction` or `eth_sendTransaction`.
2. **Zero npm dependencies**, runtime or dev. Use Node built-ins only: global `fetch`, `node:test`, `node:assert`, `node:fs`, `node:path`, `node:util`, `node:process`.
3. **Runs with Node 24's built-in type stripping**, e.g. `node src/monitor.ts`:
   - erasable syntax only: no `enum`, `namespace`, parameter properties or decorators;
   - use `import type` for types;
   - relative imports include the `.ts` extension.
   
   Add `tsconfig.json` for editors only, with no build step: `"erasableSyntaxOnly": true, "noEmit": true, "allowImportingTsExtensions": true, "module": "nodenext", "moduleResolution": "nodenext", "target": "es2022", "strict": true`.
4. **Write only inside `E:\HSK\engine\`.** Do not modify `engine/test/fixtures/*`. Do not touch any other folder.
5. **Windows first.** Use `node:path` and document commands for PowerShell.
6. **BigInt** for all on-chain integer math. Convert to `number` only for final prices and basis points.

## Chain facts (HSK Chain mainnet, chain id 177)
- RPC: `https://mainnet.hsk.xyz`.
  - JSON-RPC batches above about 50 entries are rejected with "batch too large"; keep batches at 40 or fewer.
  - Archive `eth_call` at a given block number works.
  - Blocks are about 2 s apart.
- Pools (HSKSwap, a Uniswap V3 fork, fee tier 3000):

| Pool | Address | token0 | token1 |
|---|---|---|---|
| WHSK/USDT | `0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC` | WHSK `0xB210D2120d57b758EE163cFfb43e73728c471Cf1` (18 decimals) | USDT `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029` (6) |
| WETH/USDT | `0xb92b79ed6b370D5cFee2E14B1D0983C258304C16` | WETH `0xefd4bC9afD210517803f293ABABd701CaeeCdfd0` (18) | USDT (6) |
| WBTC/USDT | `0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A` | WBTC `0x6119CA49a79f5825C8B345F8d7aC36B272565b14` (8) | USDT (6) |

  Price in USDT per asset = `(sqrtPriceX96 / 2^96)^2 * 10^(dec0 - dec1)`.
- HSKSwap QuoterV2: `0x1095A23A4812185344D9abd5143191D8a3A7E36f`.
  - Call `quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96))` through `eth_call`.
  - It returns `(uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)`.
  - The tuple is static, so it is encoded inline as 5 words after the selector.
  - All selectors used are listed in the chain fixture file under `selectors`; hardcode them.
- APRO price feeds use the AggregatorV3 interface: `latestRoundData()` returns `(roundId, int256 answer, startedAt, updatedAt, answeredInRound)`, plus `decimals()`.

| Feed | Address |
|---|---|
| BTC/USD | `0x204ED500ab56A2E19B051561258E3A45c850360F` |
| HSK/USD | `0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b` |
| USDT/USD | `0x823d7f90f7A3498DB6595886b6B5dC95E6B0B7f3` |
| ETH/USD | `0xbB091f3b515059b7A887eDcC73dC2a2Fa65E0242` |

  The documented heartbeat is 1 hour, but the feeds were observed 3 to 10 hours without an update. Always log the age; never assume a feed is fresh.

## Exchange reference sources
All are public and need no API key. Use the bid/ask mid.

| Asset | Sources |
|---|---|
| ETH | Binance `https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=ETHUSDT`; HashKey Global `https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=ETHUSDT`; Gate `https://api.gateio.ws/api/v4/spot/tickers?currency_pair=ETH_USDT`; Coinbase `https://api.exchange.coinbase.com/products/ETH-USD/ticker` |
| BTC | The same four, with symbols `BTCUSDT`, `BTC_USDT`, `BTC-USD` |
| HSK (for WHSK) | Gate `HSK_USDT`; MEXC `https://api.mexc.com/api/v3/ticker/bookTicker?symbol=HSKUSDT`; KuCoin `https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=HSK-USDT`; HashKey Global `HSKUSDT` |

- Coinbase is quoted in USD, not USDT: include it but mark `quote: "USD"`.
- Exact response shapes are in `engine/test/fixtures/cex_tickers.json`, which has the raw body and expected bid/ask/mid for each source.
- Bybit is geo-blocked from this machine; do not add it.
- For every source: 3 s timeout, failures isolated from the other sources, exponential backoff per source, and a `User-Agent` header.

## What to build
1. `src/config.ts`: all addresses, decimals, sources, intervals and thresholds in one place.
2. `src/chain/rpc.ts`: a JSON-RPC client over `fetch`.
   - Single calls and batches, auto-split at 40.
   - Map responses back by `id`; servers may return them out of order.
   - Timeout, retries with backoff, typed errors.
   - The transport is injectable so tests can use a fake.
3. `src/chain/abi.ts`: minimal word encoding and decoding (address, uint, int, two's complement) and the selector constants.
4. `src/chain/pools.ts`: read the pools.
   - Fetch `eth_blockNumber` first, then pin every call to that block.
   - Read `slot0` and `liquidity` for all pools and compute the pool mid.
   - Get QuoterV2 quotes for configurable sizes. Default: buy with 100 USDT, and sell the amount of the asset worth about 100 USDT at the pool mid. Config must allow extra sizes such as 500.
5. `src/chain/oracles.ts`: read the APRO feeds (answer, decimals, updatedAt, age in seconds).
6. `src/feeds/*.ts`: one parser per exchange, returning `{ source, symbol, quote: "USDT" | "USD", bid, ask, mid, fetchedAtMs }`, plus a fetch wrapper.
7. `src/reference.ts`: the reference mid per asset.
   - Median of the mids from sources fetched within the last 15 s.
   - `null` if fewer than 2 sources qualify.
   - `disagreementBps = (max - min) / median * 1e4`; flag the reference as unreliable above 40 bps.
   - Exclude USD-quoted sources from the median by default (config switch), but still log them.
8. `src/monitor.ts`: the main loop.
   - Every 5 s (configurable), run the chain batch and the exchange fetches in parallel. Read the oracles every 60 s.
   - For each asset compute:
     - `poolMid`, `refMid`;
     - `gapBps = (poolMid / refMid - 1) * 1e4`;
     - for each order size, `buyEdgeBps = (refMid / effectiveBuyPrice - 1) * 1e4`, where `effectiveBuyPrice` = USDT in / asset out;
     - for each order size, `sellEdgeBps = (effectiveSellPrice / refMid - 1) * 1e4`;
     - oracle price and age, the per-source mids;
     - flags: `noReference`, `unreliableReference`, `rpcError`, `sourceErrors`.
   - Write one JSON line per asset per tick to `engine/data/monitor/YYYY-MM-DD.jsonl` (UTC date; create the directories). Print one compact status line per tick.
   - CLI flags: `--once` (one tick, print a JSON snapshot, exit), `--interval <seconds>`, `--out <dir>`.
   - Never crash because one source or one RPC call fails. Shut down cleanly on Ctrl+C.
9. `src/summary.ts`: `node src/summary.ts [--days N] [--dir path] [--json]`. Per asset:
   - sample count and time span;
   - `|gap|` p50, p75, p90, p99 and max;
   - share of time `|gap|` exceeds 30, 60, 100, 150 and 200 bps;
   - buy and sell edge distribution for the 100-USDT order (p50, p90, share above 0, 50 and 100 bps);
   - count and median duration of episodes with `|gap|` above 80 bps and above 120 bps;
   - per-source uptime;
   - share of ticks with an unreliable or missing reference;
   - oracle age p50 and max.

   Print a readable table by default; `--json` gives machine output.
10. `engine/package.json`:
    - `"type": "module"`;
    - scripts: `monitor`, `monitor:once`, `summary`, and `test` = `node --test "test/**/*.test.ts"`.
11. `engine/tsconfig.json`.
12. `engine/README.md`: PowerShell commands, the meaning of every JSONL field, how to keep the monitor running, and how to read the summary.

## Tests
Use `node:test`, fully offline.
- Build a fake RPC transport keyed by `(to, data, block)` from `engine/test/fixtures/chain_block_30646775.json`. Check that:
  - decoded pool mids match `expected.<ASSET>.priceUsdtPerAsset` to a relative error below 1e-9;
  - quote `amountOut` values match `amountOutRaw` exactly;
  - effective prices, oracle answers and ages match.
- Every exchange parser, given `rawBody` from `cex_tickers.json`, returns the expected bid, ask and mid.
- `reference.ts`: median, freshness cutoff, fewer than 2 sources gives `null`, disagreement flag, exclusion of USD sources.
- Gap and edge math; JSONL record shape; summary statistics (percentiles, episode detection) on a small synthetic series.
- RPC batching splits at 40 and maps responses back by `id` when they come out of order.

## Done when
1. From `E:\HSK\engine`, `node --test "test/**/*.test.ts"` passes with no network access.
2. `node src/monitor.ts --once` prints a snapshot for WHSK, WETH and WBTC with plausible numbers: WETH about 1,600–1,800 USDT, WBTC about 55k–65k, WHSK about 0.07–0.09. If your sandbox has no network, say so explicitly rather than claiming it works.
3. `engine/README.md` exists and matches the code.
4. Your final report lists:
   - every file created;
   - the exact test output;
   - the `--once` output, or why it could not run;
   - every assumption you made or deviation from this brief.
