# Task 16: fix the confirmed review findings (code and tests only)

## Context

Nunchi is a hackathon trading agent on HSK Chain. The engine in `engine/` is TypeScript that node runs directly; tests run with `npm test` (`node --test`) in `engine/`. Mainnet live trading with real money starts soon, so the money and approval paths matter most.

A read-only review of commits `6fc3ac9..9020570` produced the findings below. Each one was checked against the code. Fix every item in sections A–C and add a regression test for each.

## Constraints

- **Files:** code and tests only (`engine/src`, `engine/web`, `engine/scripts`, `engine/test`). Do **not** edit `README*.md`, `docs/`, `research/` (including its data) or `contracts/`.
- **Environment:** there is no network. Do not start or stop anything on port 8787 (a shadow engine is running there from this working tree). Do not run git commands that change state, and do not commit.
- **Published numbers must not change.** Run these from `engine/` before and after your changes. The outputs must be identical:
  ```
  node src/replay/run.ts --asset all --side both --data-dir ../research/data/extended --usable-only --worst-bps -1000 --force-at-deadline --lag-stats
  node src/autogap/replay.ts --asset all --data-dir ../research/data/extended --usable-only
  node src/replay/run.ts --asset all --side both --data-dir ../research/data --worst-bps -1000 --force-at-deadline
  node src/autogap/replay.ts --asset all --data-dir ../research/data
  ```
  Expected auto-gap totals:
  - Extended: WHSK +14.26, WETH +47.61, WBTC +29.67, combined +91.54.
  - 15-day: WHSK −1.14, WETH +12.41, WBTC +6.38.
- **Tests:** all 300 existing tests must keep passing, plus your new ones.
- **Style:** keep changes small and in the existing style. No new dependencies.

## A. Money and approvals

1. **Autopilot can undo a user's change.**
   - `engine/src/api/review.ts:180-184`: `apply()` reads `current.enabled` outside the state lock and always writes `enabled`. A user disable queued at the same moment is overwritten back to on.
   - `engine/src/agent/review.ts:417-421`: `autopilot.enabled` is checked once before the loop, so turning autopilot off while the first proposal applies does not stop the second.

   Fix:
   - A proposal writes only the fields it changes. Read the current config inside `runner.withState` (`engine/src/api/runner.ts:177-186`). You may add a partial-update variant of `applyAutoGapSettings`; the dashboard form keeps sending a full body.
   - For `auto_applied`, re-check that autopilot is still on inside the same lock, immediately before the commit. If it is off, the proposal stays `pending`, and nothing is written.

   Tests:
   - A disable queued during an autopilot apply stays disabled.
   - Autopilot switched off between two proposals applies neither the second nor later ones.

2. **Replay gate tests proposals one at a time.**
   - `engine/src/agent/review.ts:386-394` backtests each proposal alone against the current settings. Two same-asset proposals that each pass can then be applied together. Example: WETH cooldown 30 min plus clip 30 USDT. Each passes alone; together they lose 1.13 USDT against a 0.50 limit.
   - `engine/src/autogap/backtest.ts:55-90` rounds the totals to 0.01 before computing `deltaTotalUsdt`, so a −0.5067 loss passes as −0.50.

   Fix:
   - The autopilot applies, per asset, the combination of all eligible proposals. It gates that combination against the committed config, using unrounded P&L. If the combination fails, apply none of them for that asset, and mark them so the UI can explain why. Keep the per-proposal backtest shown to the user.
   - Gate on unrounded numbers everywhere. Rounding for display is fine.

   Tests:
   - Two individually passing, jointly failing proposals: none is auto-applied.
   - −0.5067 fails the gate.

3. **Buy premium converted as if it were a sell.** `maxPremiumWorstEdgeBps(side, pct)` in `engine/src/agent/backend.ts:142` is the correct side-aware conversion. Buy edge is `reference / price − 1`, so a premium `p` gives `−p·100/(1 + p/100)`, rounded toward zero. Two paths use `−round(pct·100)` instead:
   - `engine/web/execution.js:335`, the dashboard order form;
   - `engine/src/agent/backend.ts:298`, `draftRebalance`, which uses one value for buy and sell legs.

   Fix:
   - Use the side-aware conversion in both paths. For rebalance, convert per leg: send `maxPremiumPct` to `/api/orders/rebalance/draft` and convert there by each leg's side, keeping `worstEdgeBps` accepted for backward compatibility.
   - Check for other copies of the flat conversion in `engine/web/` and `engine/src/`.

   Test: a 10% buy premium at reference 100 rejects a price of 111 and accepts 110.

4. **Disabling auto-gap strands open inventory.** `engine/src/runner/engine.ts:411` skips a disabled asset entirely (`if (!config.enabled) continue;`), so open inventory gets no stop-loss, take-profit or timed unwind. The autopilot is allowed to disable an asset, as a risk-reducing step, so this makes that step dangerous.

   Fix:
   - When disabled, block new entries only. Keep running exits (take-profit, soft and hard unwind, stop-loss) while inventory is above zero. The exit rules are in `engine/src/autogap/decide.ts`.
   - `engine/src/autogap/backtest.ts:58` forces `enabled: true`. Replay each config with its own `enabled` value: a disabled config opens no positions.
   - Make sure the CLI replays in `engine/src/autogap/replay.ts` still produce the published numbers. Check what `AUTO_GAP_DEFAULTS.enabled` is and enable explicitly in the CLI if needed.
   - A proposal whose only change is `enabled: false` is risk-reducing. The autopilot may apply it without the replay gate. Still show its replay.
   - Mention in the `backtest_autogap` tool description (`engine/src/agent/tools.ts`) that a disabled config replays as no new trades, and that `enabled: true` can be passed to test settings for an asset that is off.

   Tests:
   - A disabled asset with inventory still sells on a stop-loss breach and on unwind.
   - A disabled config opens nothing in a backtest.

5. **Trailing stop can start above the market.** `engine/src/api/runner.ts:212-218` seeds the peak with `max(confirm-time reference, draft-time reference)`. Drafting at 100 and confirming at 94 makes a 5% stop at 95, which triggers immediately.

   Fix:
   - Seed the peak with the newest reliable reference at confirmation.
   - Fall back to the draft-time reference only when no reliable reference exists at confirmation. Even then, never let the starting stop sit above the latest known reference.
   - Update the code comment.

   Test: draft at 100, confirm at 94, 5% trail gives a stop at 89.30 and no immediate trigger.

6. **Live rebalance can size from user-supplied holdings.** `engine/src/api/runner.ts:313-317` uses `body.holdings` when it is provided, even when contract balances exist (live mode).

   Fix:
   - When `runner.balances?.()` is available, always use the contract balances. Reject `holdings` with a 400 error that explains why.
   - Shadow mode still requires `holdings`.
   - The chat tool (`draftRebalance` in `backend.ts`) should not send holdings in live mode. If the engine rejects them, surface that error message.

   Test: in live mode with 100 USDT on-chain, supplying 1,000 USDT holdings is rejected.

## B. AI input safety

7. **Untrusted text reaches the models, and chat cancels without confirmation.**
   - Pool labels come from on-chain token symbols, which anyone can set. Upstream error text also flows into chat tool results and the review snapshot. Paths: `compactPool` and `compactRadarSummary` in `engine/src/api/radar.ts:95-113`, where the labels are built in `engine/src/radar/*`, and `radarReviewSummary`.
   - `engine/src/agent/index.ts:186-201` dispatches `cancel_order` straight away.

   Fix:
   - Sanitize every chain- or upstream-derived string before it reaches a model: token symbols, pool labels and error messages. Symbols keep only `[A-Za-z0-9._-]` and at most 16 characters, with addresses always included. Error messages become short codes plus the source name.
   - Apply this in both the chat tool results and the review snapshot. The dashboard may still show the original label if it is HTML-escaped; check how `engine/web/radar.js` renders it.
   - In chat, `cancel_order` executes only when the user's latest message contains an explicit cancel word: `cancel` (any case) in English; `取消`, `撤销` or `撤单` in Chinese; `취소` in Korean. Otherwise return a tool error asking the model to have the user confirm. The MCP server already denies `cancel_order`; keep that.

   Tests:
   - A malicious symbol is sanitized.
   - `cancel_order` is refused without a cancel word and allowed with one.

8. **Redact model output too.** Errors are already redacted, but successful structured review output and chat replies are stored and returned as is. A compatible provider could echo the bearer key in them. See `engine/src/agent/openai.ts:~120` and `engine/src/agent/review.ts:~380-415`.

   Fix: run the existing redaction over the review texts before storage and response, and over the final chat reply.

   Test: a review headline containing the key is stored and returned redacted.

## C. Replay and data correctness

9. **Segments ignore time gaps.** `engine/src/replay/segments.ts:~35` builds segments from runs of usable samples without checking timestamps. Two usable samples eight days apart can form a seven-day segment.

   Fix: split a segment wherever consecutive samples are more than 1.5× the sampling interval apart. Infer the interval from the data, or use the manifest's interval.

   The published data has no missing rows, so the published numbers must not change.

   Test: two samples eight days apart produce no seven-day segment.

10. **Wait estimates quote empty pools.** `loadResearchEdges` in `engine/src/stats/loaders.ts:~51` discards the recorded liquidity, so the 841 zero-liquidity WBTC samples in the extended data produce two-sided quotes. That includes 207 buys above +50 bps.

    Fix: pass the recorded liquidity through and treat zero liquidity as unquoteable, so those samples are skipped. Legacy data has no liquidity column and should behave as before.

    Test: a zero-liquidity sample produces no edge sample.

11. **Manifest rebuild drops the WHSK reference.** `engine/scripts/backfill-history.ts:~448-475` loses the `references` mapping (`{"WHSK": "HSK_mexc.csv"}`) when it rebuilds a missing `intervals.json` from the exchange checkpoint. That silently switches WHSK replays from MEXC to Gate.

    Fix: save `references` in the checkpoint and restore it on rebuild.

    Test: delete the manifest, rebuild, and the references survive.

## Out of scope

- Do not change the origin check in `engine/src/api/request.ts`. Requests without `Origin` come from local non-browser clients such as our own `HttpAgentBackend` and the MCP server. Browsers always send `Origin` on POST and cannot send the custom header cross-origin without a preflight, which the server never approves.
- Docs are handled separately.

## What to report

- **Per item:** the files changed and the behavior now, in a sentence or two each.
- **Tests:** the new tests and the final test count, with pass/fail.
- **Replay check:** confirm that the four replay commands give identical output before and after. If not, show the differences and explain them.
- **Anything you could not fix,** with the reason.
