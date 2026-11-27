# Whole-history replay data

To reproduce the published results offline, use the supplied CSVs and the commands under **Run the replays** below. For a new collection, run the collector from PowerShell with Node 24 and the engine's installed dependencies. The default grid starts at WHSK pool creation on January 30, 2026 at 12:17:39 UTC and advances in 600-second steps through the time the command starts.

```powershell
Set-Location E:\HSK\engine
node scripts/backfill-history.ts --out ../research/data/extended-new
```

Rerun that command to resume or extend the new collection. The supplied snapshot combines chain and exchange files from separate collector runs. Its checkpoint covers the chain-side files. To match its end time, add `--to 2026-11-27T05:57:39Z`. To collect an individual group, add `--only onchain`, `--only small` or `--only cex`. Running all groups together shares the block lookups and the two WHSK V3 calls. A directory retains its original `--from` and `--interval-seconds`. Use a separate `--out` for a different grid. Run `node scripts/backfill-history.ts --help` for all options.

## Coverage and restart

| Output | How to interpret it |
| --- | --- |
| `onchain_10min.csv` | Each row carries the block number and its actual UTC timestamp in seconds. Each pool contributes its raw sqrtPriceX96 and active liquidity. Its cells are empty before deployment. |
| `small_pools_10min.csv` | Join by block number. Columns reproduce the original WHSK V3, DODO, WoofSwap and HyperIndex series. An empty venue has no contract code at that block. |
| `cex/*.csv` | Each row gives the bar-open timestamp in UTC seconds and its decimal close. ETH and BTC use Binance. HSK uses MEXC for five-minute coverage throughout the study. Gate supplies the comparison series. |
| `cex/intervals.json` | The optional `references` object maps asset symbols to filenames under `cex/`. This dataset declares `"references": {"WHSK": "HSK_mexc.csv"}`. An omitted asset uses `HSK_gate.csv`, `ETH_binance.csv` or `BTC_binance.csv` respectively for WHSK, WETH and WBTC. The `files` object lists intervals by filename, with inclusive `from` and exclusive `to` in bar-open seconds. `coverage` gives row counts and the first and last actual opens. Empty windows can occur within a queried interval. |
| `progress.json` | Each file has a row count, byte length and next target or bar-open cursor. For a chain outage, `gaps` records the first and last grid targets without a block in the preceding 30 seconds. |

The collector reads headers about every 21,600 blocks, interpolates and checks the surrounding block timestamps. It samples the last block at or before each target. An archive error stops the batch for retry. A verified chain outage leaves a recorded gap and collection continues. Unmined targets stay pending. Output filenames retain the historical `10min` suffix when a custom cadence is selected.

Before appending a batch, the collector records its bytes in `pending.json`. On restart it checks any existing prefix, appends the missing suffix and advances the checkpoint. Keep the CSVs, interval manifest and checkpoint together. Only one collector writes to a directory at a time.

Exchange collection starts one full hour before the UTC hour containing the first target, so the first observation can use an already-closed hourly candle. Gate uses hourly closes where older five-minute history is unavailable. A partial final hour that still needs an hourly candle can be finalized on a later run. A five-minute close becomes usable at open + 300 seconds and an hourly close at open + 3,600 seconds. At tied closes the replay prefers five-minute data. A missing exchange reference stays unavailable once the applicable lookback expires.

## Run the replays

The published snapshot contains 43,307 ten-minute observations from 2026-01-30 12:17:39 through 2026-11-27 05:57:39 UTC. WETH and WBTC first appear on April 21. Gate's first five-minute bar opens at 2026-10-24 11:00 UTC.

A usable observation needs a closed exchange reference and positive recorded active liquidity. Both a 100 USDT buy and a sale of 100 USDT worth of the asset at the pool mid must cost at most 100 bps relative to that mid, including fee and price impact. Smart orders and stops use consecutive runs lasting at least seven days. Each run starts a new four-hour order grid, and each order needs its deadline inside that run. WHSK qualifies from April 20, WETH and WBTC from June 5. All three lose liquidity October 10–16. The 15-day dataset has no recorded liquidity and forms one segment per asset.

Auto-gap starts flat at each asset's first usable observation and carries inventory through every subsequent observation, including the October outage. The AI what-if backtest applies this start rule automatically to data with recorded liquidity.

```powershell
Set-Location E:\HSK\engine
node src/replay/run.ts --asset all --side both --data-dir ../research/data/extended --usable-only --worst-bps -1000 --force-at-deadline --lag-stats
node src/autogap/replay.ts --asset all --data-dir ../research/data/extended --usable-only
$env:NUNCHI_DATA_DIR = (Resolve-Path ../research/data/extended).Path
```

The first command reports the segments, paired orders by month, lag-aware stops and pool lag. Append `--whsk-reference gate` or `--whsk-reference mexc` to either replay to override the manifest for WHSK. The environment variable selects the directory for subsequent library, chat and AI what-if calls in processes launched from that shell. An explicit directory takes precedence. The original 15-day files remain the default when the variable is unset.

## Request budget

A full-range offline fixture with all three small venues deployed and hourly Gate history produced 10,766 archive requests and 540 exchange requests. Its CSVs loaded 43,271 WHSK samples, 31,657 WETH samples and 31,647 WBTC samples.

January 30 through November 27, 2026 at 00:00 UTC gives **43,271 scheduled chain observations**. The combined run needs about 343,000 pool-state calls, or 8,575 HTTP batches of up to 40. An accurate initial block estimate adds about 2,165 header batches plus a few dozen for the coarse grid. A small venue absent for the entire range adds about 1,082 batches of code checks. Extra block refinement and retries depend on the archive.

For the same period, expect approximately 87 pages for each Binance asset, 174 for MEXC, and 101–202 for Gate, depending on hourly fallback. That gives roughly **11,200–14,600 HTTP requests** before additional refinement or retries. At five requests per second, the rate limit alone accounts for about **38–49 minutes**. At an average of 500 ms per request, sequential collection would take roughly **1.6–2.1 hours**. Live latency, exchange retention, actual coverage and replay outcomes must be measured on the completed backfill.
