# Codex task 05: auto-gap mode B (engine/src/autogap)

## Goal
Add "mode B": an autonomous strategy that, when no user order is using an asset, buys when the HSKSwap pool is cheap versus the exchange reference and sells when the pool is rich. It works only within a separate budget and inventory caps, with time-based and stop-loss exits.

Deliver it as pure, tested TypeScript plus a historical replay that reports its P&L honestly.

## Context
- Hackathon project (HSK Chain Horizon Hackathon, AI Agent Trading track). Read first:
  - `E:\HSK\docs\ARCHITECTURE.md`;
  - `E:\HSK\docs\PLAN.md` sections 1 (S4) and 5;
  - `E:\HSK\research\FINDINGS.md` sections 2, 4 and 11.
- The order engine in `engine/src/orders/` is finished and tested (79 tests pass). **Reuse it read-only. Do not edit any existing file.**
  - `orders/types.ts`: `Snapshot`, `DecisionContext`, `Decision`, `Fill`, `ReasonCode`, `Side`.
  - `orders/amounts.ts`: `edgeBps`, `effectivePrice`, `thresholdOutputRaw`, `clipAmountRaw`, `usdtToRaw`.
  - `orders/quotes.ts`: `QuoteProvider`, `createReplayQuoteProvider`, `replayQuote`.
  - `orders/config.ts`: `DECISION_DEFAULTS`, `REPLAY_LIQUIDITY`, `REPLAY_SWAP_FEE_BPS`.
  - `replay/data.ts`: `loadResearchSamples`, `DEFAULT_DATA_DIR`.
  - `risk/index.ts`.
- Study how `orders/decide.ts` applies its gates (reference reliability, pool jump, paused, risk, gas, minimum fill interval). Mode B must apply the same gates; reuse its helpers where they are exported.
- **File ownership.** Create files only under `engine/src/autogap/` and `engine/test/autogap/`. No other Codex job is running, but still do not modify existing files, `package.json`, `README.md` or the fixtures.

## Hard constraints
- Zero npm dependencies. Node 24 type stripping: erasable syntax only, `import type`, `.ts` extensions in relative imports.
- The decision function is pure: no I/O, time passed in. BigInt for raw amounts.
- Spot only, never short. Mode B can only sell inventory that mode B itself bought.

## Specification

### `autogap/types.ts`

**`AutoGapConfig`**, per asset. Defaults go in `autogap/config.ts`.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | — | |
| `entryEdgeBps` | 80 | Buy when buy edge ≥ this |
| `takeProfitEdgeBps` | 80 | Sell inventory when sell edge ≥ this |
| `clipUsdt` | 50 | |
| `minClipUsdt` | 20 | |
| `maxInventoryUsdt` | 100 | Valued at the reference price |
| `budgetUsdt` | 100 | Total USDT mode B may ever have deployed at once |
| `maxHoldMs` | 24 h | |
| `unwindEdgeBps` | −30 | After `maxHoldMs`, sell when sell edge ≥ this |
| `hardUnwindMs` | 48 h | After this, sell when sell edge ≥ −100 |
| `stopLossBps` | 300 | If reference ≤ average cost × (1 − stopLossBps), sell urgently, accepting sell edge ≥ −100 |
| `cooldownMs` | 60 s | Between fills on the same asset |

**`AutoGapState`**, per asset: `inventoryRaw`, `costBasisUsdtRaw` (average-cost method), `realizedPnlUsdt`, `openedAtMs` (first buy of the current inventory lot), `lastFillMs`, `fills[]`.

### `autogap/decide.ts`
`decideAutoGap(asset, state, config, snapshot, quotes, ctx, nowMs) → Decision-like result { action: 'wait'|'buy'|'sell', amountInRaw, minAmountOutRaw, expectedOutRaw, edgeBps, thresholdBps, reasonCode, reasonText }`

Rules, in priority order:
1. **Gates** (same as the order engine): reference reliable, pool jump within limit, not paused, risk allowed, gas OK, cooldown passed. Also wait if `ctx.userOrderActive[asset]` is true: mode B steps aside while a user order uses that asset. Document this choice.
2. **Stop-loss**: inventory > 0 and reference ≤ average cost × (1 − stopLossBps) → sell urgently with threshold −100 bps, as much inventory as passes, in clips.
3. **Hard unwind**: held longer than `hardUnwindMs` → sell with threshold −100.
4. **Soft unwind**: held longer than `maxHoldMs` → sell with threshold `unwindEdgeBps`.
5. **Take profit**: inventory > 0 and sell edge ≥ `takeProfitEdgeBps` → sell.
6. **Entry**: inventory value < `maxInventoryUsdt`, deployed USDT < `budgetUsdt`, and buy edge ≥ `entryEdgeBps` → buy the largest of `[clipUsdt, 0.6×, minClipUsdt]` that still passes and fits the caps.

Edges use the same definitions as the order engine:
- buy edge = `ref / effectivePrice − 1`;
- sell edge = `effectivePrice / ref − 1`.

`minAmountOut` uses the same threshold-implied floor as the order engine, never above the quote.

`applyAutoGapFill(state, fill)` updates inventory, average cost and realized P&L immutably.

### `autogap/replay.ts` (CLI)
```
node src/autogap/replay.ts [--asset all|WETH|WBTC|WHSK] [--entry-bps 80] [--take-profit-bps 80]
  [--clip-usdt 50] [--max-inventory-usdt 100] [--sweep] [--json]
```
- Use the same research data and replay quote model as `src/replay/` (`loadResearchSamples`, `createReplayQuoteProvider`). Step through every 10-minute sample.
- Per asset, report:
  - number of buys and sells;
  - realized P&L (USDT);
  - unrealized P&L at the end, marked to the final reference;
  - total P&L, and P&L in bps of `budgetUsdt`;
  - max inventory; max drawdown of mark-to-reference equity;
  - number of stop-loss and unwind exits;
  - average edge on entries and on exits.
- **Report a P&L decomposition**:
  - (a) "edge capture": the sum over fills of the edge vs reference at fill time × notional, which is drift-neutral;
  - (b) "inventory drift": the remainder, caused by price moves while holding.
  
  This matters because ETH fell about 25% during the sample period. Be explicit about which part is skill and which is market direction.
- `--sweep` runs a grid of entry/take-profit thresholds `{60, 80, 120, 160}` and max inventory `{50, 100}`, printing a compact table.
- Assumptions to state in the output: our fills do not move the historical pool, results are before gas, 10-minute sampling.

## Tests (`node:test`, offline)
- Each rule and its priority (a stop-loss beats take-profit, and so on).
- Gates; caps (inventory, budget); cooldown; user-order step-aside.
- Average-cost and realized-P&L accounting, including partial sells.
- Never selling more than the inventory.
- Decision floors (`minAmountOut`).
- Replay on a tiny synthetic series with a hand-computed P&L.
- The decomposition sums to the total.

## Done when
1. `node --test "test/autogap/**/*.test.ts"` passes offline, and the full engine suite `node --test "test/**/*.test.ts"` still passes.
2. `node src/autogap/replay.ts --asset all` and `--sweep` run on the real research data. Include both tables in your report.
3. `engine/src/autogap/README.md` explains the rules, defaults, reason codes, the CLI, and how to read the P&L decomposition.
4. Your final report lists the files, test output, replay tables, and any assumptions or deviations.
