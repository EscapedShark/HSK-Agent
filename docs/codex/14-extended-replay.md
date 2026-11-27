# Codex task 14: reproducible extended replays (6–7 months), the same rules in the AI backtest, and the numbers in the docs

## Goal
Nunchi is an AI trading agent on HSK Chain for the HSK Chain Horizon Hackathon (Seoul), Track 1. Its evidence so far is a 15-day replay. We have now backfilled history from each pool's creation to 2026-11-27, so the replays can cover six to seven months. Claude ran the analysis with a scratch script and fixed the rules below. Your job:

1. Make those results reproducible from the repo with the engine's replay CLIs.
2. Make the live AI backtest (`compareAutoGap`, used by chat and the hourly AI review) follow the same rules.
3. Fill the numbers into the public docs in English, Chinese and Korean.

Work in `E:\HSK`. The engine is Node 24 + TypeScript run directly by Node (`node src/...ts`, type stripping). Run tests with `npm test` in `E:\HSK\engine`.

## Constraints
- **No network** in your sandbox. Use the local files.
- **Do not stop, restart or bind** anything on port 8787. A shadow engine is running from this checkout.
- Do not commit. Do not edit `engine/web/**`, `engine/src/agent/**`, `contracts/**`, the CSV files under `research/data/**`, or `.env*`.
- **Keep the published 15-day numbers unchanged.** `node src/replay/run.ts --asset all --side both --worst-bps -1000 --force-at-deadline` and `node src/autogap/replay.ts --asset all`, with no `--data-dir`, must print the same values as `research/FINDINGS.md` sections 11 and 12. Check this before and after your change.
- Every new behaviour needs offline tests with small synthetic fixtures. All tests must pass.

## The data (read `research/data/extended/README.md`)
- `research/data/extended/onchain_10min.csv` has the header `block,ts,sq_whsk,sq_weth,sq_wbtc,l_whsk,l_weth,l_wbtc`. It has 43,307 rows every 600 s from 2026-01-30T12:17:39Z to 2026-11-27T05:57:39Z, with no gaps. WETH starts 2026-04-21T03:57Z and WBTC starts 2026-04-21T05:37Z; their cells are empty before that. `l_*` is the pool's active liquidity at that block.
- `research/data/extended/cex/` holds `ETH_binance.csv`, `BTC_binance.csv` and `HSK_mexc.csv` (5-minute bars throughout). `HSK_gate.csv` has hourly bars before 2026-10-22 and 5-minute bars after. `intervals.json` declares each file's bar intervals.
- `engine/src/replay/data.ts` (`loadResearchSamples`, `referenceAt`) currently hardcodes `WHSK: "HSK_gate.csv"`.

## What the analysis found (the reason for the rules)
1. **Thin pools at first.** Until 2026-04-20 for WHSK and 2026-06-05 for WETH/WBTC, a $100 swap often cost far more than 1% in fee plus price impact; WHSK's median was below −85% in Feb–Apr. Averages over those weeks are dominated by that impact and say nothing about timing.
2. **Liquidity outage 2026-10-10 → 2026-10-16.** All three pools lost most of their liquidity. WBTC had zero active liquidity for 841 samples (about six days). `replayQuote` throws a RangeError when liquidity is 0.
3. **Stale WHSK reference.** Gate's hourly closes can be up to an hour old. The live engine rejects exchange quotes older than 15 s (`REFERENCE_CONFIG.maxAgeMs` in `engine/src/config.ts`). With Gate as the WHSK reference, auto-gap kept "buying cheap" against a stale, higher reference during HSK's 51% decline and lost 45.11 USDT. With MEXC 5-minute closes it made +14.26. MEXC is the only 5-minute HSK history for the whole period, so the extended replay uses it for WHSK.
4. **The current smart-order summary is not like-for-like when some orders never fill.** `meanEdgeBps` averages filled orders only, while `immediateMeanEdgeBps` averages all orders. The extended replays need a paired comparison on the same orders.

## Rules to implement
### A. Reference file per asset, from the manifest
- Add an optional `"references"` object to `cex/intervals.json`, for example `"references": {"WHSK": "HSK_mexc.csv"}`. `loadResearchSamples` uses the manifest's reference file for an asset when one is given; otherwise it falls back to today's defaults (`HSK_gate.csv`, `ETH_binance.csv`, `BTC_binance.csv`).
- Add `"references": {"WHSK": "HSK_mexc.csv"}` to `research/data/extended/cex/intervals.json` and keep its existing content.
- Both CLIs get `--whsk-reference gate|mexc` to override this, so the Gate comparison stays reproducible. Report which reference file each asset used.

### B. Usable segments
- Export `usableSegments(samples, { sizeUsdt = 100, maxCostBps = 100, minDays = 7 })` from the replay module.
- A sample is **usable** when all of these hold:
  - its liquidity is recorded and greater than 0;
  - `refMid` is not null;
  - a `sizeUsdt` buy and a sell of `assetAmountAtPrice(asset, sizeUsdt, poolMid)` both get `edgeBps(side, effectivePrice(...), poolMid) >= -maxCostBps` via `replayQuote`. That is, fee plus price impact is within 1% of the pool's own mid.
- A **segment** is a maximal run of consecutive usable samples lasting at least `minDays`.
- Samples without recorded liquidity (legacy 15-day data) form one segment, so legacy results do not change.

### C. Smart-order replay (`engine/src/replay/simulate.ts`, `run.ts`)
- Add `--usable-only`. With it, run the existing per-order logic separately inside each segment: start on each segment's own 4-hour grid and require each order's deadline sample to be inside the same segment. Orders never span a gap. This is equivalent to calling today's `replaySmartOrders(asset, side, segmentSamples, settings)` once per segment and merging.
- Keep all existing output fields. Add the paired fields over orders that have both an agent edge and an immediate edge:
  - `pairedOrders`;
  - `pairedAgentMeanEdgeBps`, `pairedImmediateMeanEdgeBps`, `meanImprovementBps` and `medianImprovementBps`;
  - `beatShare`, `tieShare` and `worseShare`, where a tie is |agent − immediate| ≤ 0.5 bps;
  - `monthly`: `[{ month: "YYYY-MM" from the order start in UTC, orders, meanImprovementBps }]`;
  - `positiveMonths` / `months`.
- Print the segments used, the paired columns and the monthly table in the Markdown output.

### D. Stop-loss replay
With `--usable-only`, run `replayStopLoss` per segment and merge: sum the events and weight the means by event count.

### E. Auto-gap replay (`engine/src/autogap/replay.ts`)
- Add `--usable-only` and `--whsk-reference`.
- With `--usable-only`, each asset starts flat at its first usable sample and then runs continuously to the last sample, including the outage. The engine's own gates handle the outage: entries need +80 bps, and urgent exits never accept worse than `URGENT_EXIT_EDGE_BPS` (−100).
- Print each asset's start date and reference file.

### F. Live AI backtest (`engine/src/autogap/backtest.ts`)
- `compareAutoGap` / `backtestAutoGap` currently replay whatever `researchDataDir()` holds. When the samples have recorded liquidity, start each asset at its first usable sample and use the manifest's reference file. Legacy data behaves as today.
- Return the replay's start and end timestamps if they are not already returned, and keep the existing response shape otherwise.
- Load and cache the samples once per data directory and file modification times. Chat and the hourly review call this repeatedly, and the extended CSV is 5 MB.

## Acceptance: reproduce Claude's numbers
Run:

```
node src/replay/run.ts --asset all --side both --data-dir ../research/data/extended --usable-only --worst-bps -1000 --force-at-deadline
```

Here "with a fill" means orders with an agent fill, and "paired" means the same orders. All edges are in bps.

| Asset (reference) | Segments | Side | Orders / with a fill | Paired agent | Paired immediate | Improvement | Beat / tie / worse | Positive months |
|---|---|---|---|---|---|---|---|---|
| WHSK (MEXC) | 2026-04-20→10-10, 2026-10-16→11-27 | buy | 1279 / 1279 | −17.00 | −47.17 | +30.17 | 64% / 4% / 32% | 8/8 |
| WHSK (MEXC) | same | sell | 1279 / 1278 | −8.42 | −45.06 | +36.64 | 67% / 3% / 30% | 8/8 |
| WETH | 2026-06-05→10-10, 2026-10-16→11-27 | buy | 1004 / 1004 | +69.16 | +32.47 | +36.70 | 59% / 17% / 25% | 6/6 |
| WETH | same | sell | 1004 / 969 | −53.49 | −85.47 | +31.97 | 60% / 8% / 32% | 6/6 |
| WBTC | same as WETH | buy | 1004 / 1004 | +331.70 | +309.67 | +22.02 | 30% / 54% / 15% | 5/6 |
| WBTC | same | sell | 1004 / 921 | −185.50 | −213.55 | +28.05 | 51% / 17% / 33% | 5/6 |

The monthly mean improvements in bps for the buy side were:
- WHSK: Apr 65, May 24, Jun 25, Jul 17, Aug 50, Sep 23, Oct 44, Nov 16.
- WETH: Jun 31, Jul 36, Aug 9, Sep 30, Oct 41, Nov 81.
- WBTC: Jun 11, Jul 14, Aug 0 (slightly negative), Sep 32, Oct 36, Nov 44.

Stop-loss events (exchange −1.5% within an hour, at least 6 h apart, per segment):

| Asset | Events | Sell at trigger | Wait for the pool |
|---|---|---|---|
| WHSK (MEXC) | 84 | +22.93 | −35.32 |
| WETH | 71 | −46.29 | −114.41 |
| WBTC | 42 | −123.85 | −197.48 |

Next, run:

```
node src/autogap/replay.ts --asset all --data-dir ../research/data/extended --usable-only
```

This uses the default settings with a 100 USDT budget per asset, a 50 USDT clip and entry and take-profit at 80 bps. Results are in USDT.

| Asset | Start | Buys / sells | Total | Edge capture | Inventory drift | Max drawdown | Stop / soft / hard exits | Reference move |
|---|---|---|---|---|---|---|---|---|
| WHSK (MEXC) | 2026-04-20 | 55 / 62 | +14.26 | +32.03 | −17.77 | 15.45 | 6 / 44 / 4 | −51.21% |
| WETH | 2026-06-05 | 72 / 70 | +47.61 | +35.72 | +11.89 | 9.32 | 5 / 36 / 9 | +4.95% |
| WBTC | 2026-06-05 | 48 / 51 | +29.67 | +14.78 | +14.89 | 9.08 | 2 / 25 / 19 | −1.13% |

With `--whsk-reference gate`:
- Smart orders: WHSK buy improvement +57.51 and sell +57.74.
- Stop-loss: 65 events, +30.62 at the trigger versus −2.27 waiting.
- Auto-gap: −45.11 total, with +84.40 edge capture and −129.51 drift.

Pool-lag context on usable samples (pool mid vs. reference):

| Pool | Median gap | Median absolute gap | Share of samples > 1% | Pool-mid changes per day |
|---|---|---|---|---|
| WETH | −0.09% | 0.28% | 23.5% | 16.3 |
| WBTC | −1.57% | 2.16% | 68.5% | 1.8 |
| WHSK (MEXC) | +0.04% | 0.31% | 3.9% | 17.0 |

Your outputs must match these within rounding: ±0.05 bps and ±0.01 USDT. If anything differs, find out why and say so in your final message. Do not adjust the docs to hide a difference. Print the lag-context table too: add a small `--lag-stats` option to the smart-order CLI, or put it in a script under `engine/scripts/`.

## Docs to fill (English, Chinese, Korean; keep the three READMEs parallel line by line)
Files and placeholders:
- `README.md`, `README.zh-CN.md`, `README.ko.md`: `⟦EXT-SMART⟧`, `⟦EXT-STOP⟧`, `⟦EXT-AUTOGAP⟧`, `⟦EXT-NOTES⟧` and `⟦TESTS⟧`.
- `docs/SUBMISSION.md`: the same placeholders inside the English DoraHacks text, plus its Korean and Chinese summaries.
- `docs/ARCHITECTURE.md`: `⟦TESTS⟧`.

`⟦TESTS⟧` is the final `npm test` pass count in `engine`.

Content:
1. **Rename the section** to "Extended replay (WHSK 2026-04-20 → 2026-11-27; WETH and WBTC 2026-06-05 → 2026-11-27; 10-minute samples)". Under the title, add two or three sentences:
   - The history starts at each pool's creation (WHSK 2026-01-30, WETH/WBTC 2026-04-21).
   - Before these dates a $100 trade cost more than 1% in fee plus price impact.
   - The week of 2026-10-10 to 10-16, when all three pools lost most of their liquidity, is excluded for smart orders and stops.
   - Add the short lag-context table there.
2. **Smart orders**:
   - Use the same settings as the 15-day table: $100 every 4 hours, a 24-hour horizon and a final attempt at the deadline.
   - Columns: Asset / side | Orders (with a fill) | Nunchi edge | Immediate swap edge | Improvement | Months positive. Edges in % with two decimals; improvement in percentage points, e.g. `+0.30 pp`.
   - One sentence: comparing the same orders, timing beat an immediate swap for every asset and side, and in 38 of 40 asset-side-months.
   - One sentence on WBTC: its pool traded at a persistent discount to Binance (median −1.6%) and moved only about twice a day. Most WBTC buys filled at once at the same price as an immediate swap (54% ties), so its edge levels mostly reflect that discount.
3. **Stop-loss**: the 15-day table's columns, in %, plus one sentence: selling at the trigger beat waiting for the pool on all three assets, by 0.6–0.7 pp.
4. **Auto-gap**:
   - Columns: Asset | Period | Buys / sells | Total P&L | From capturing gaps | From price moves while holding | Max drawdown, in USDT with two decimals. Add a combined row: +$91.54, +$82.53, +$9.01, 175 / 183.
   - Totals are before about $2.90 of estimated gas: 358 fills at about $0.008 each, the same rate as the 15-day study.
   - Gap capture was positive on every asset. WHSK made +$14.26 while HSK fell 51%.
5. **⟦EXT-NOTES⟧**, short bullets:
   - Exchange references: Binance 5-minute for ETH and BTC; MEXC 5-minute for HSK. Gate published only hourly bars before 2026-10-22, and the live engine requires exchange quotes no older than 15 s. With Gate's hourly bars, auto-gap lost $45.11 on WHSK because a reference up to an hour old made the pool look cheap during the decline. Smart-order and stop results were similar or better with Gate.
   - The replay uses the engine's own decision code and recorded active liquidity at each block, including the 0.3% fee. Our fills do not move the pool. Results are before gas.
   - The default settings came from the 15-day study, which falls inside this window. Treat the results as evidence of direction, not a forecast.
   - The 15-day study (Nov) shows bigger gains because lags were larger then. The monthly table shows the gain varies, and this is why the AI review and backtests re-check settings on recent history.
   - Commands to reproduce.
6. **Top of each README and of the DoraHacks text.** Keep the 15-day WETH sentence. Add one sentence: over about six months (WETH, WBTC) to seven months (WHSK) of history, timing beat an immediate swap on every asset and side, by 0.22–0.37 pp per order. Update the Korean and Chinese summaries at the end of `docs/SUBMISSION.md` the same way.
7. **`docs/DEMO_SCRIPT.md`, scene 2.** Add one narration sentence on the six-to-seven-month result, and keep the scene within its time.
8. **`research/FINDINGS.md`.** Add section 13 in Chinese, matching the style of sections 11 and 12. Include the method, segments, the full tables including beat/tie/worse and the monthly improvements, the Gate-reference comparison, the lag context and the caveats.
9. **`research/data/extended/README.md`.** Document the `references` manifest field and the usable-segment rule.

Style: plain, factual and short. The Chinese and Korean versions should use the dashboard's terms from `engine/web/i18n.js` and `engine/web/i18n-ko.js`. Examples:
- edge: 边际 / 엣지
- gap: 价差 / 괴리
- auto-gap mode: 自动价差模式 / 자동 갭 모드
- percentage points: 个百分点 / %p

## Final message
- The files you changed.
- The exact commands and their key output lines.
- Whether every acceptance number matched, with an explanation for any that differ.
- The `npm test` count.
- Any doc sentence you were unsure about.
