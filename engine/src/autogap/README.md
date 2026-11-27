# Mode B automatic gap strategy

Mode B uses its own spot inventory and budget per asset. It buys from HSKSwap when a clip is cheap enough against the exchange reference and sells its own inventory when the pool quote meets an exit threshold. The module exposes decisions, immutable fill accounting and historical replay.

## Defaults

| Setting | Default |
| --- | ---: |
| `enabled` | `false` |
| `entryEdgeBps` | 80 bps |
| `takeProfitEdgeBps` | 80 bps |
| `clipUsdt` | 50 USDT |
| `minClipUsdt` | 20 USDT |
| `maxInventoryUsdt` | 100 USDT at the reference |
| `budgetUsdt` | 100 USDT of outstanding cost basis |
| `maxHoldMs` | 24 hours |
| `unwindEdgeBps` | −30 bps |
| `hardUnwindMs` | 48 hours |
| `stopLossBps` | 300 bps below average cost |
| `cooldownMs` | 60 seconds per asset |

## Decision and accounting

`decideAutoGap` receives one asset's state, config and snapshot, a quote provider, the decision context and `nowMs`. It returns `wait`, `buy` or `sell` and the raw amounts, threshold, edge and reason. Pass confirmed Mode B fills for that same asset to `applyAutoGapFill`. Both functions leave their inputs intact. `createAutoGapState` starts with an empty position.

1. **Gates.** Require a reliable, positive exchange reference and a valid pool mid. Wait if the pool jumped more than 300 bps from the previous available sample, either pause is active, risk blocks the trade, or the operator gas check fails. Require the configured per-asset cooldown, the 10-second engine fill interval, a known block different from the last fill block, and available contract allowance. When `ctx.userOrderActive[asset]` is true, the user order has exclusive use of that asset. Mode B waits even during an exit signal. Orders for other assets do not reserve this asset.
2. **Stop-loss.** If the reference is at or below average cost less `stopLossBps`, try to sell with a −100 bps minimum edge. Re-evaluate the trigger each time against current cost and reference.
3. **Hard unwind.** Once held longer than `hardUnwindMs`, try to sell at an edge of at least −100 bps.
4. **Soft unwind.** Once held longer than `maxHoldMs`, try to sell at an edge of at least `unwindEdgeBps`.
5. **Take profit.** Sell if a clip's edge meets `takeProfitEdgeBps`.
6. **Entry.** Try the largest eligible buy from `clipUsdt`, 60% of `clipUsdt` and `minClipUsdt`. Require the quoted token output plus existing inventory to fit the reference-valued cap, the input plus remaining cost basis to fit the budget, and the quote to meet `entryEdgeBps`.

Stop-loss and unwind signals take priority even when the sell quote fails the applicable threshold. A take-profit miss can lead to an entry check. Each decision can sell one clip using the pool mid to size it. The sell ladder starts with the largest clip allowed by inventory and contract caps, then tries 60%, 35% and the minimum. It can sell a full subminimum remainder. Gates and thresholds can delay liquidation past either hold time.

Buy edge is `(ref / effectivePrice − 1) × 10,000`. Sell edge is `(effectivePrice / ref − 1) × 10,000`. The quote must pass the threshold in raw units. Minimum output is the larger of the threshold-implied output and the quote less 10 bps, both rounded down in raw units. The floor is at most the quote.

Buys add actual input USDT to cost basis. Each sell releases its pro rata share of the cost basis, rounded down in raw USDT, and realizes proceeds less released cost. The final sell releases all remaining basis. The hold clock starts with the first buy and resets when inventory reaches zero. The position can appreciate above the entry cap. The budget caps concurrent deployment at cost, and a sale releases the corresponding budget for reuse.

### Reason codes

| Codes | Meaning |
| --- | --- |
| `ENTRY_EDGE_ACCEPTED`, `TAKE_PROFIT_EDGE_ACCEPTED` | An entry or regular sell quote qualified |
| `STOP_EDGE_ACCEPTED`, `HARD_UNWIND_EDGE_ACCEPTED`, `SOFT_UNWIND_EDGE_ACCEPTED` | A stop-loss or hold-time sell quote qualified |
| `AUTO_GAP_DISABLED`, `SNAPSHOT_ASSET_MISMATCH` | The asset is disabled or the snapshot belongs to another asset |
| `REFERENCE_MISSING`, `REFERENCE_UNRELIABLE`, `POOL_MISSING`, `POOL_JUMP` | Market data did not pass the price gates |
| `ENGINE_PAUSED`, `CONTRACT_PAUSED`, `RISK_BLOCKED`, `GAS_LOW` | The execution context blocks a swap |
| `FILL_COOLDOWN`, `BLOCK_MISSING`, `SAME_BLOCK` | Fill spacing or block validation prevents a swap |
| `USER_ORDER_ACTIVE` | A user order has priority for this asset |
| `DAILY_LIMIT_REACHED`, `CLIP_UNAVAILABLE` | The daily limit or remaining tradable size prevents a clip |
| `BUDGET_CAP_REACHED`, `INVENTORY_CAP_REACHED` | The remaining Mode B budget or reference-valued inventory capacity is insufficient |
| `QUOTE_UNAVAILABLE`, `EDGE_BELOW_THRESHOLD` | Eligible quotes were unavailable or the best eligible quote missed its hurdle |

## Replay

Run these commands from `engine/` with Node 24.

```text
node src/autogap/replay.ts [--asset all|WETH|WBTC|WHSK] [--entry-bps 80] [--take-profit-bps 80]
  [--clip-usdt 50] [--max-inventory-usdt 100] [--sweep] [--json]
node --test "test/autogap/**/*.test.ts"
node --test "test/**/*.test.ts"
```

The CLI enables Mode B for each selected asset and loads the existing [research data](../../../research/FINDINGS.md#2-主池价格落后于交易所) via [`loadResearchSamples`](../replay/data.ts). `--sweep` runs all 32 combinations of entry and take-profit edges of 60, 80, 120 and 160 bps and inventory caps of 50 and 100 USDT. The grid supplies those three values and uses the selected assets and clip size. `--json` includes full metrics for each configuration.

Each asset starts flat. One decision is evaluated per 10-minute sample against the [replay quote model](../orders/quotes.ts), which includes a 0.3% swap fee and estimates impact within the clip at fixed active liquidity. Simulated fills leave the historical pool path intact. P&L is before gas. The replay assumes healthy external gates, available contract allowance and no user orders because their histories are unavailable. Open positions are marked at the final available reliable reference, with the mark timestamp reported. Max drawdown is the largest observed peak-to-trough loss in mark-to-reference equity. Average edge is per filled clip. Exit counts also count clips.

The Task 05 verification used 2,132 samples per asset from 2026-11-11 08:53:33 to 2026-11-26 04:03:33 UTC. The loader takes pool prices from `research/data/basis_onchain_10min.csv` and closed bars from Binance for WETH and WBTC and Gate for WHSK. The replay output includes reference coverage, timestamps and the price move over the window.

### Reading P&L

Total P&L is realized P&L plus the final reference mark of open inventory less its remaining cost basis. Budget bps divide total P&L by the configured budget and multiply by 10,000.

- **Edge capture** sums each fill's contemporaneous execution advantage versus the exchange. A buy uses edge × USDT spent, and a sell uses edge × reference value of the tokens sold, with bps divided by 10,000. Equivalently, these are the buy's reference value less cost and the sell's proceeds less reference value. This is the drift-neutral measure of execution skill within the replay model.
- **Inventory drift** is the rest of total P&L. It measures the effect of reference-price moves while inventory was held, including inventory still open at the end.

Edge capture and inventory drift sum to total P&L before display rounding. Positive execution edge can coexist with a net loss from falling reference prices. The sweep evaluates every configuration on the same historical sample, so its ranking is in-sample.
