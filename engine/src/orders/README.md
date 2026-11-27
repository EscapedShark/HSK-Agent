# HSK order engine

The order engine evaluates a market snapshot and returns a decision. It takes its clock from the snapshot, receives risk and contract state from the caller, and uses a supplied quote provider. The live provider reads QuoterV2 through `eth_call` at a fixed block. Replay uses the same decision path with historical pool state and offline quotes. Transaction submission belongs to the calling layer.

## Orders and fills

| Model | Behavior and defaults |
| --- | --- |
| Smart order | Buy or sell over 24 hours. The target is +50 bps, with a linear decline to −30 bps over the last 25% of the window. Clips are 20–100 USDT by default. At the deadline the remainder expires unless a final attempt was enabled. |
| Lag-aware stop | A reliable exchange reference at or below the trigger price starts a 15-minute sell window. The fixed minimum edge is −100 bps. The pool may still reflect an earlier price when the exchange falls. |
| DCA plan | Generates a smart buy every 24 hours with a 20-hour execution window. `dcaDue` returns a child with a deterministic ID for the due slot. After persisting the child, persist `advanceDcaPlan` to move to the next future slot. A delayed scheduler creates one child and skips intervening slots. |

Amounts are `bigint` token base units. Buy input is USDT and sell input is the asset. Sell clip notional uses the current pool mid. Each fill records the consumed input, received output, timestamp, decision reference and edge, with optional block and transaction hash. `applyFill` returns an updated order and completes it when all input has filled. A known transaction hash with identical amounts keeps the original accounting on retry.

## Decision and state transitions

`decide(order, snapshot, quoteProvider, context)` returns the action, raw amounts, edge, threshold, and a reason code and explanation. The quote ladder tries the maximum eligible input, 60% of it, 35% of it, and the minimum, in descending order. It filters out duplicates and below-minimum clips. The maximum respects remaining input, the clip cap, and any supplied contract and daily allowances. A sell quote must also fit the daily USDT allowance on its output leg. A remainder below the clip minimum can expire unfilled.

The effective price is USDT per asset. Buy edge is `(reference / effectivePrice - 1) × 10,000` and sell edge is `(effectivePrice / reference - 1) × 10,000`. The first eligible quote at or above the applicable threshold wins. `minAmountOutRaw` takes the larger of the threshold-implied output and 99.9% of the quote, rounded down to whole raw units. It is bounded by the quoted output.

`applyDecision` persists a stop trigger, deadline attempt, expiry, or completion. On `trigger`, persist the returned `triggeredAtMs` and evaluate the triggered order again on the same snapshot for immediate consideration. A trigger is recorded once the reference qualifies, even if a transaction gate prevents selling. The urgent window ends at `triggeredAtMs + urgentWindowMs`.

With `forceCompleteAtDeadline`, the first evaluation at or after the deadline can take one clip at `worstEdgeBps`, subject to all transaction gates. Persist `deadlineAttemptedAtMs` from `applyDecision` before handing off that attempt. The remainder expires if a gate blocks the final evaluation or every eligible quote falls below the threshold. If the final clip consumes only part of the remaining input, the rest expires. If submitting that clip fails, the persisted attempt causes the next evaluation to expire the remainder. The sending layer serializes decisions and coordinates pending transaction receipts.

## Decision reason codes

| Code | Meaning |
| --- | --- |
| `ORDER_INACTIVE` | The order already has a terminal status. |
| `ORDER_NOT_STARTED` | The sample precedes the order's creation. |
| `ORDER_FILLED` | The full input is accounted for. |
| `SNAPSHOT_ASSET_MISMATCH` | The market snapshot belongs to a different asset. |
| `REFERENCE_MISSING` | The reference price is missing or invalid. |
| `REFERENCE_UNRELIABLE` | The monitor flagged the reference as unreliable. |
| `POOL_MISSING` | The pool mid is missing or invalid. |
| `POOL_JUMP` | The pool mid moved more than 300 bps in either direction since the preceding sample. |
| `BLOCK_MISSING` | The snapshot has no block to pin the quote to. |
| `ENGINE_PAUSED`, `CONTRACT_PAUSED` | The corresponding pause flag is set. |
| `RISK_BLOCKED` | The risk verdict denied the trade. Its reason codes are included in the explanation. |
| `GAS_LOW` | The caller reports that the operator has insufficient gas. The plan's minimum is 0.5 HSK. |
| `FILL_COOLDOWN` | Fewer than 10 seconds have elapsed since the last fill. |
| `SAME_BLOCK` | A fill already occurred in the current block. |
| `DAILY_LIMIT_REACHED` | The daily swap count or USDT allowance blocks the eligible quotes. |
| `STOP_NOT_TRIGGERED` | The reliable reference remains above the stop price. |
| `STOP_TRIGGERED` | The reference reached the stop price and started the urgent sell window. |
| `STOP_WINDOW_EXPIRED` | The urgent sell window ended. |
| `STOP_EDGE_ACCEPTED` | An urgent sell meets the stop discount bound. |
| `DEADLINE_EXPIRED` | The smart order reached its deadline with the final attempt disabled. |
| `DEADLINE_ATTEMPT_USED` | The single final attempt was already reserved. |
| `DEADLINE_EDGE_ACCEPTED` | A final clip passed the worst-edge threshold and all gates. |
| `CLIP_UNAVAILABLE` | The remaining input and limits provide no minimum-size candidate. |
| `QUOTE_UNAVAILABLE` | No candidate produced a usable quote. |
| `EDGE_BELOW_THRESHOLD` | Usable quotes missed the current edge threshold. |
| `EDGE_ACCEPTED` | A smart-order clip meets the current threshold. |

## Risk, reports and wait estimates

`risk/index.ts` marks raw balances in USDT using the supplied references. Give `createRiskState` or `recordPortfolioMark` the baseline at the start of the UTC day if available. The first valid mark in the day initializes the baseline. `assessRisk` requires a daily loss limit in USDT. It reports `portfolio_mark_missing` for missing marks, `daily_loss_limit` for losses above the limit, `consecutive_failed_sends` on the third consecutive failure, `rpc_error_rate` above 30% over the latest 20 observations once at least 10 have been collected, and `manual_kill_switch` when enabled. The caller records each new mark or `null` for missing references, persists the state between evaluations, and acts on blocked verdicts.

`buildExecutionReport` compares the aggregate effective fill price with four benchmarks: the immediate full-order quote, the arrival reference, the time-weighted reference, and the aggregate equal-hourly-clips quote. Partial fills use the same unit-price comparisons and report their filled fraction. Time-weighted reference uses the latest known observation on each interval. An explicit missing reference starts a gap. Coverage and contributing samples are returned alongside savings in bps and a two-sentence summary.

`estimateWait` samples starts every 30 minutes, anchored at the first timestamp. It counts the first observed quote at or above the threshold, including a quote exactly at the horizon. It excludes starts with incomplete time coverage at the end of the series and windows containing zero usable quotes. Median and p75 use the successful waits, including zero for an immediate hit. The sample and hit counts accompany the probability. Overlapping windows and data gaps affect the estimate.

`stats/loaders.ts` streams monitor JSONL for one asset and the first quote tier. The tier must match the clip size, which defaults to the monitor's first configured size. Missing or unreliable references yield unavailable edges. The research loader builds edges for the chosen size with the replay quote model and sizes the sell at the pool mid.

## Run replay and tests

From `engine/`, run on Node 24 without an install or build.

```powershell
node --test "test/orders/**/*.test.ts" "test/replay/**/*.test.ts"
node src/replay/run.ts --asset all --side both
node src/replay/run.ts --asset WETH --side buy --every-hours 4 --horizon-hours 24 --size-usdt 100 --target-bps 50 --worst-bps -30 --urgency-start 0.75 --force-at-deadline --json
```

`--data-dir` points to a directory containing `basis_onchain_10min.csv` and the `cex/` subdirectory. The default resolves to the repository's `research/data` directory independent of the working directory. Replay sorts the pool snapshots chronologically and aligns them with already-closed exchange bars, looking back at most 30 minutes from the latest eligible bar open. A historical exchange close serves as the reference when available.

Replay simulates independent orders and keeps the historical pool prices fixed after its own fills. The one-range Uniswap V3 approximation uses configured liquidity and a 0.3% fee with raw-unit rounding. Smart-order benchmarks quote the full input immediately or split it into equal hourly inputs. The smart-order replay assumes healthy risk, gas, and pause state because the CSVs contain market data only.

The stop study samples exchange drops greater than 1.5% over an hour and spaces events at least six hours apart. It quotes the same roughly 100 USDT of asset input directly at the trigger and at the first later observation where the absolute pool/reference gap is below 30 bps, with a six-hour fallback. Both quotes are measured against the trigger exchange price. An event needs an observed comparison quote to be counted. The historical comparisons model swap fees and price impact. Live execution also faces gas, send failures, competition and inventory constraints.
