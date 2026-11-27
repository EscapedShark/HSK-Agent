# Codex task 03: order engine decision core + historical replay (engine/)

## Goal
Implement, as pure and well-tested TypeScript (Node 24, zero npm dependencies):
- the order model: smart execution orders, lag-aware stop orders, DCA plans;
- the decision rules;
- risk checks;
- execution-report math;
- the "how long will I wait" statistics;
- a replay CLI that runs the same decision code over historical data to produce evidence.

This is the brain of the trading agent. It never talks to a wallet: it returns decisions, and a separate module (not this task) will send transactions.

## Context
- Read first:
  - `E:\HSK\docs\PLAN.md` sections 5.3, 5.4, 5.7 and 6 (the rules are specified there; follow them);
  - `E:\HSK\research\FINDINGS.md` sections 2–5;
  - `E:\HSK\engine\README.md` for the monitor record format.
- The existing monitor code in `engine/src` is finished and tested; reuse it read-only:
  - `config.ts`: `ASSETS`, `POOLS`, `USDT`, `QUOTER_V2`;
  - `chain/pools.ts`: `readQuotes`, `poolMidPrice`;
  - `chain/rpc.ts`: `RpcClient`, `ethCall`;
  - `reference.ts`: `computeReference`;
  - `monitor.ts`: `MonitorRecord`, `createMonitor`.
- **File ownership.** Another Codex job is building `engine/src/api/` and `engine/web/` in parallel.
  - You may create files only under `engine/src/orders/`, `engine/src/risk/`, `engine/src/stats/`, `engine/src/replay/`, `engine/test/orders/`, `engine/test/replay/`.
  - Do not edit `engine/package.json`, `engine/README.md`, `engine/src/config.ts`, `engine/test/fixtures/`, or any existing file. Put new config in `engine/src/orders/config.ts`.
  - Run your own tests with `node --test "test/orders/**/*.test.ts" "test/replay/**/*.test.ts"`. If the full suite shows failures in the other job's folders, do not try to fix them.

## Hard constraints
- Zero npm dependencies. Node 24 type stripping: erasable syntax only, `import type`, `.ts` extensions in relative imports.
- The decision functions are pure: no I/O, and time is passed in as a parameter. Use BigInt for raw token amounts; use numbers for prices and basis points.
- Windows-friendly paths.

## Specification

### 1. `orders/types.ts`
- **SmartOrder** `{ id, kind: 'smart', asset, side: 'buy'|'sell', amountInRaw (USDT raw for buy, asset raw for sell), createdAtMs, deadlineMs, targetEdgeBps, worstEdgeBps, urgencyStartFraction, clipMaxUsdt, clipMinUsdt, forceCompleteAtDeadline, status, filledInRaw, filledOutRaw, fills[] }`
  - Defaults in `orders/config.ts`: target 50, worst −30, urgency 0.75, clipMax 100, clipMin 20, force false.
  - `status` is one of: `'active' | 'completed' | 'expired' | 'cancelled'`.
- **StopOrder** `{ kind: 'stop', asset, side: 'sell', amountInRaw, triggerRefPrice, maxDiscountBps (100), urgentWindowMs (15 min), triggeredAtMs? , ... }`
- **DcaPlan** `{ kind: 'dca', asset, usdtPerPeriodRaw, periodMs (24 h), windowMs (20 h), nextRunMs, childDefaults }`. It spawns SmartOrders.
- **Fill** `{ orderId, timestampMs, block?, amountInRaw, amountOutRaw, effectivePrice, refPriceAtDecision, edgeBps, txHash? }`

### 2. Quotes: `orders/quotes.ts`
`QuoteProvider` interface:
- `quoteBuy(asset, usdtRaw): Promise<bigint>` returns the asset out;
- `quoteSell(asset, assetRaw): Promise<bigint>` returns the USDT out.

Implementations:
- **(a) Live**, using `readQuotes` from `chain/pools.ts` (QuoterV2 via `eth_call`).
- **(b) Replay model**, Uniswap V3 math within one tick range at constant liquidity L, fee 0.3%. Work in floating point on raw units with `sqrtP = sqrtPriceX96 / 2^96`. token0 = asset, token1 = USDT.
  - Buy with `y` USDT raw: `y' = y * 0.997`; `sqrtP' = sqrtP + y' / L`; `assetOut = L * (1/sqrtP - 1/sqrtP')`.
  - Sell `x` asset raw: `x' = x * 0.997`; `sqrtP' = L * sqrtP / (L + x' * sqrtP)`; `usdtOut = L * (sqrtP - sqrtP')`.
  - L values (unchanged for 21 days per the research): WHSK `1475813786831558685`, WETH `1012957283335421`, WBTC `1823343427`.
  - **Validate it in a test** against `engine/test/fixtures/chain_block_30646775.json` (`expected.<ASSET>.quoteBuy100Usdt` / `quoteSellApprox100Usdt` with the recorded `sqrtPriceX96` and liquidity). Relative error must be at most 1e-6.

### 3. Decisions: `orders/decide.ts`
- `thresholdBps(order, nowMs)`: equals `targetEdgeBps` until `createdAt + urgencyStartFraction * (deadline - createdAt)`, then falls linearly to `worstEdgeBps` at the deadline.
- `candidateSizes(order, caps)`: up to 4 sizes in USDT terms between `clipMin` and `min(remaining, clipMax, contractCap)`: max, 0.6×, 0.35×, min. Remove duplicates.
- `decide(order, snapshot, quotes, ctx)`:
  - `snapshot`: `{ asset, timestampMs, block, poolMid, refMid, referenceReliable, prevPoolMid }`.
  - `ctx`: paused flags, risk verdict, operator gas OK, last fill time.
  - Returns `{ action: 'wait'|'trade'|'expire'|'complete'|'trigger', amountInRaw, minAmountOutRaw, expectedOutRaw, edgeBps, thresholdBps, reasonCode, reasonText }`.
  - Choose the largest candidate whose edge is at least the threshold.
    - buy edge = `ref / effectivePrice - 1`;
    - sell edge = `effectivePrice / ref - 1`.
  - `minAmountOut = max(floorOut implied by the threshold price, quotedOut * (1 - 10 bps))`, never above `quotedOut`.
  - Gates, with machine reason codes: reference missing or unreliable; pool jump above 300 bps since the previous snapshot; engine or contract paused; risk blocked; gas low; less than 10 s since the last fill.
- **Stop orders**:
  - trigger when `refMid <= triggerRefPrice`;
  - then behave like an urgent sell with threshold `-maxDiscountBps` for `urgentWindowMs`;
  - write a clear `reasonText` that mentions the pool lag.
- **Expiry**: at the deadline, either one final attempt at `worstEdgeBps` (when `forceCompleteAtDeadline`) or expire the remainder.
- `applyFill(order, fill)`: returns the updated order immutably and handles completion.
- `dcaDue(plan, nowMs)`: returns the child SmartOrder to create when it is due.

### 4. Risk: `risk/`
Pure functions returning `{ allowed, reasons[] }`:
- daily loss = mark-to-reference value now vs start of the UTC day, against a limit;
- consecutive failed sends (3 means block);
- RPC error rate;
- a manual kill switch.

Include a small state type and its transition functions.

### 5. Reports: `orders/report.ts`
Inputs: order, fills, arrival reference, the immediate full-size quote taken at creation, the reference series over the window, and the equal-hourly-clips hypothetical.

Output savings in bps versus:
- immediate execution;
- arrival reference;
- the time-weighted average reference over the window;
- hourly equal clips.

Also produce a two-sentence plain-language summary, and keep the numbers in the structured output.

### 6. Statistics: `stats/estimateWait.ts`
From a series of `(timestampMs, buyEdgeBps, sellEdgeBps)` for a given clip size, estimate for side, threshold θ and horizon H:
- the probability of reaching edge ≥ θ within H;
- the median and p75 wait, from start points every 30 min;
- the sample count.

Loaders:
- (a) monitor JSONL (`quotes[0].buyEdgeBps` / `sellEdgeBps`);
- (b) the research CSVs through the replay quote model.

### 7. Replay CLI: `replay/run.ts`
```
node src/replay/run.ts [--asset WETH|WBTC|WHSK|all] [--side buy|sell|both]
  [--every-hours 4] [--horizon-hours 24] [--size-usdt 100] [--target-bps 50]
  [--worst-bps -30] [--urgency-start 0.75] [--force-at-deadline] [--json]
```

**Data**
- `E:\HSK\research\data\basis_onchain_10min.csv`: header `block,ts,sq_whsk,sq_weth,sq_wbtc`; `ts` in unix seconds; `sqrtPriceX96` as integers. The file is sorted **newest first**, so sort it.
- `research/data/cex/ETH_binance.csv`, `BTC_binance.csv`, `HSK_gate.csv`: no header, rows `unixSecondsOfBarOpen,close`, 5-minute bars.
- The reference at time t is the close of the bar whose open is `floor((t - 300) / 300) * 300`. Step back up to 30 minutes if that bar is missing.
- Resolve default paths relative to the repo root (`engine/..`). Allow overrides with `--data-dir`.

**Smart-order replay**
- Every `--every-hours`, start one buy and one sell SmartOrder of `--size-usdt`.
- Step through the 10-minute samples, calling `decide()` with the replay QuoteProvider.
- Our own fills do not move the historical pool; say so in the output.

**Benchmarks**
- immediate full-size fill at the start;
- hourly equal clips;
- the agent.

**Output per asset and side**
- number of orders, completion rate;
- mean and median edge vs reference at fill time (bps);
- mean savings vs immediate (bps);
- median time to complete.

**Stop-loss replay**
- Events: samples where the reference fell more than 1.5% over the previous hour (6 samples), keeping events at least 6 h apart.
- Compare, as average bps relative to the exchange price at the trigger:
  - selling ~100 USDT of the asset on the pool at the trigger sample (the lag-aware stop);
  - selling on the pool when the pool has caught up, i.e. the first later sample with `|gap| < 30 bps`, or after 6 h (a pool-price-triggered stop);
  - the exchange price itself.
- Print the event count.

Print markdown tables, or JSON with `--json`. The research found, for example, that waiting for a 0.5% better price turned a −0.69% immediate WETH buy into +0.42% (`FINDINGS.md` section 3). Report whatever the engine code finds, and explain any difference from that number.

## Tests
Use `node:test`, offline:
- threshold schedule; candidate ladder; choosing the largest passing candidate (fake QuoteProvider); `minAmountOut` bounds;
- every gate and reason code; stop trigger and urgent window; expiry and force-complete; `applyFill` accounting and completion; DCA due;
- risk transitions;
- report math on hand-computed examples;
- `estimateWait` on a synthetic series;
- replay quote model vs fixture quotes (≤ 1e-6);
- a replay run on a tiny synthetic CSV set.

## Done when
1. `node --test "test/orders/**/*.test.ts" "test/replay/**/*.test.ts"` passes offline.
2. `node src/replay/run.ts --asset all --side both` runs on the real research data and prints the tables. Include them in your report.
3. `engine/src/orders/README.md` explains the model, the rules, the CLI and the reason codes.
4. Your final report lists the files, the test output, the replay tables, and any assumptions or deviations.
