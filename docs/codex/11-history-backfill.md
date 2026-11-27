# Codex task 11: extend the historical dataset from 15 days to the pools' whole history

## Goal
Every piece of evidence for this project rests on `research/data/`. That covers:
- the smart-order replay;
- the lag-aware stop-loss replay;
- the auto-gap replay;
- the AI's what-if backtests.

The dataset spans only **15 days** (2026-11-11 → 2026-11-26, 10-minute samples), one falling market. Build a resumable backfill covering each pool's whole life, and make the replays able to use it. The evidence should then span several market regimes.

## Context
- **Repo and runtime**: the repo is `E:\HSK`. The engine is TypeScript on Node 24, run directly with type stripping: no enums, namespaces or parameter properties; use `import type`; no build step. Its only dependency is `viem`.
- **How the 15-day set was built** (Python):
  - `research/scripts/basis_hist.py`: main pools, `slot0()` at archive blocks;
  - `research/scripts/stage3.py`: the small WHSK venues, `slot0()`/`liquidity()`, DODO `getPMMStateForCall()`, `getReserves()`;
  - `research/scripts/fetch_klines.py`, `cex_fetch.py`: exchange bars;
  - `research/scripts/hsklib.py`: helpers.

  Read them. `basis_hist.py` assumed a constant block time between two anchors, which drifts over months; do better.
- **Current dataset formats**:
  - `research/data/basis_onchain_10min.csv`: `block,ts,sq_whsk,sq_weth,sq_wbtc` (sqrtPriceX96 of each main pool).
  - `research/data/small_pools_10min.csv`: `block,sqrtP,L,dodoB,dodoQ,dodoB0,woofB,woofQ,hypB,hypQ`.
  - `research/data/cex/{ETH_binance,BTC_binance,HSK_gate,HSK_mexc}.csv`: `openTimeSeconds,close` with 5-minute bars.
- **Loader**: `engine/src/replay/data.ts` (`loadResearchSamples`, `DEFAULT_DATA_DIR`, `HistoricalSample`). `engine/src/orders/quotes.ts` `createReplayQuoteProvider` already accepts a per-sample `liquidity`; today it falls back to the fixed `REPLAY_LIQUIDITY`.
- **Pools** (all HSKSwap V3, 0.3% fee). Creation blocks come from Blockscout:
  - WHSK/USDT `0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC`: 2026-01-30T12:17:39Z, block 17,714,162.
  - WETH/USDT `0xb92b79ed6b370D5cFee2E14B1D0983C258304C16`: 2026-04-21T03:54:13Z, block 21,198,259.
  - WBTC/USDT `0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A`: 2026-04-21T05:31:43Z, block 21,201,184.
- **Small WHSK/USDT venues** (from `stage3.py`): DODO DVM `0xc070B6a1386b0f13Caf24168539C2566Bda11E47`, WoofSwap `0x340bDfC78724B3C4E28385462D9A36d469ad047B`, HyperIndex `0xF8365695ccC4FCa53241d7d42BbDc3b2e7d43AE4`. Their creation is unknown. Before a contract exists, `eth_getCode` is `0x`; write empty cells for those rows.
- **Chain**:
  - The RPC `https://mainnet.hsk.xyz` serves archive `eth_call` at historical blocks.
  - JSON-RPC batches above ~40 calls are rejected.
  - Blocks are roughly 2 s apart, but not exactly.
- **Exchanges**:
  - Binance klines: `https://data-api.binance.vision/api/v3/klines?symbol=ETHUSDT&interval=5m&startTime=…&limit=1000` (same for BTCUSDT).
  - Gate: `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=HSK_USDT&interval=5m&from=…&to=…`. Gate may not serve 5-minute bars that far back; fall back to `1h` for older ranges and record which interval each range uses.
  - MEXC: `https://api.mexc.com/api/v3/klines?symbol=HSKUSDT&interval=5m…` as the second HSK source.
- **Your sandbox has no network.** Write the code and offline tests with fixtures. Claude will run the live backfill afterwards and check it.

## Deliverables
1. **`engine/scripts/backfill-history.ts`** (new). CLI: `node scripts/backfill-history.ts --out ../research/data/extended [--from <ISO date, default the earliest pool creation>] [--to <ISO date, default now>] [--interval-seconds 600] [--only onchain|small|cex]`.
   - **Timestamp → block**:
     - Read real block timestamps on a coarse grid (`eth_getBlockByNumber` every ~21,600 blocks, about 12 h) and interpolate.
     - Refine with a short binary search where needed, so each sampled block's timestamp is at or just before the target and within 30 s of it.
     - Use its own small JSON-RPC client over `fetch`, with batches of 40 or fewer, retries with backoff, and a requests-per-second limit (default 5).
     - Do not modify `engine/src/chain/rpc.ts`; its allowlist is read-only on purpose.
   - **Main pools**: for every 10-minute timestamp, read `slot0()` (sqrtPriceX96) and `liquidity()` of the three main pools at that block.
   - **Small venues**: the same calls as `stage3.py` (V3 `slot0`/`liquidity`, DODO `getPMMStateForCall()`, Woof and Hyper `getReserves()`), so `small_pools_10min.csv` keeps its columns.
   - **Output** to `research/data/extended/`:
     - `onchain_10min.csv`: `block,ts,sq_whsk,sq_weth,sq_wbtc,l_whsk,l_weth,l_wbtc`. Cells are empty before a pool existed.
     - `small_pools_10min.csv`: same columns as the existing file.
     - `cex/ETH_binance.csv`, `cex/BTC_binance.csv`, `cex/HSK_gate.csv`, `cex/HSK_mexc.csv`: `openTimeSeconds,close`.
     - `cex/intervals.json`: the bar interval and range of each file and each fallback segment.
   - **Resumable**:
     - Write rows in time order and keep a `progress.json`.
     - On restart, skip completed ranges and never rewrite completed rows.
     - Print rows done, rate and ETA at most once a minute.
   - **Polite**: default ≤ 5 requests/s per host.
2. **Loader support** in `engine/src/replay/data.ts`:
   - Accept the extended dataset: detect the `l_*` liquidity columns and tolerate empty cells before a pool existed, skipping those samples for that asset.
   - Add `liquidity` to `HistoricalSample` when present.
   - The 15-day dataset must keep working and give identical results.
   - Choose the dataset with a `--data-dir <dir>` flag on the replay CLIs (`engine/src/replay/run.ts`, `engine/src/autogap/replay.ts`, and any stop-loss replay entry point), and with `NUNCHI_DATA_DIR` for library callers.
   - Pass each sample's liquidity into `createReplayQuoteProvider` in every replay path.
   - Exchange reference: if a 5-minute bar is missing but an hourly bar covers the time, use the hourly close under the same no-look-ahead rule. Never use a bar that closes after the sample time.
3. **`engine/src/autogap/backtest.ts`** (written by Claude, used by the chat and the AI review): honor `NUNCHI_DATA_DIR` and pass per-sample liquidity. Keep its exported API (`backtestAutoGap`, `compareAutoGap`) unchanged.
4. **Tests**: offline, node:test, new files under `engine/test/replay/`. Cover:
   - grid interpolation and refinement;
   - CSV append and resume;
   - parsing of the extended format, including empty cells and liquidity;
   - the mixed 5m/1h reference lookup;
   - a regression check that the 15-day replay totals are unchanged. Capture a few numbers before your change and assert them after.
5. **`research/data/extended/README.md`**: contents, how it was produced, coverage per pool and source, caveats (bar fallbacks, block-time interpolation). Leave the numbers as placeholders; Claude fills them in after the live run.

## Files you may change
- `engine/scripts/backfill-history.ts` (new)
- `engine/src/replay/*`
- `engine/src/autogap/replay.ts` (the CLI flag only)
- `engine/src/autogap/backtest.ts`
- `engine/src/orders/quotes.ts` (only if liquidity plumbing needs it)
- new tests under `engine/test/replay/`
- `research/data/extended/README.md`

Another job is editing `engine/src/agent/`, `engine/src/api/`, `engine/src/radar/`, `engine/src/mcp/` and `engine/web/` at the same time. Do not touch those, and do not touch docs other than the README above. Do not commit.

## Done means
- `cd E:\HSK\engine`, then `node --test "test/**/*.test.ts" < NUL` (or with stdin closed) passes.
- `node src/autogap/replay.ts --asset all` and `node src/replay/run.ts --asset all --side both` print the same 15-day numbers as before your change.
- `node scripts/backfill-history.ts --help` documents every flag.
- Your final message lists:
  - the files changed;
  - the exact commands to run the backfill;
  - the expected request counts and duration at the default rate;
  - anything you could not verify without network.
