# Codex task 12: AI backtests, the opportunity radar and pending drafts, wired through the engine, chat, AI review, MCP and dashboard

## Goal
Nunchi is an AI trading agent on HSK Chain for a hackathon (Track 1: AI Agent Trading). It has two layers:
- **Execution layer.** An engine finds the lag between HSKSwap pools and the exchanges every 10 seconds and trades it with auditable rules.
- **AI layer.** An OpenAI model chats, reviews the market every hour and proposes setting changes.

Several pieces were built today but are not wired together yet. Finish them so the AI visibly does three things:
- it tests its ideas on history before proposing them;
- it watches for new opportunities;
- anything it or another agent drafts can be confirmed by a human in the dashboard.

## Runtime and repo
- The repo is `E:\HSK`, the engine is `E:\HSK\engine`. Node 24 runs TypeScript directly through type stripping: no enums, namespaces or parameter properties; use `import type`; no build step; the only dependency is `viem`.
- Tests use `node:test`. Run the full suite from `E:\HSK\engine` with `node --test "test/**/*.test.ts"` and stdin closed, or it can hang.
- Your sandbox has **no network**. All tests must be offline with fakes. Claude will run live checks afterwards.
- Do not commit.

## What exists (read these first)
### AI layer (`engine/src/agent/`)
- `index.ts`: the chat agent loop. Tool results become artifacts by tool name (`ARTIFACT_TOOLS`: `order_draft`, `autogap_proposal`, `limit_proposal`, `rebalance_plan`). It replies in the user's language (zh/en/ko) and rounds numbers with `tidyNumbers`.
- `prompt.ts`: the system prompt, in Chinese, plus per-language hints.
- `tools.ts`: OpenAI tool definitions and validation. The tools are `get_market`, `estimate_wait`, `draft_order` (kinds smart, stop, dca, take_profit, buy_dip, trailing_stop), `draft_rebalance`, `list_orders`, `cancel_order`, `get_report`, `get_scoreboard`, `get_autogap`, `propose_autogap_change`, `propose_limit_change`, `get_ai_review` and `safety_check`.
- `backend.ts`: `HttpAgentBackend` calls the local engine API.
  - `proposeAutoGapChange` returns `{ asset, applied: false, current, changes, summary }`.
  - `autoGapChanges()` converts chat arguments to engine units (`cooldownMs`, `stopLossBps`, …).
- `review.ts`: the AI review.
  - It runs hourly and on events, and asks the model for structured JSON in `en`/`zh`/`ko`.
  - `validateProposal` and `withinAutopilot` check suggestions; the autopilot is bounded by `AUTOPILOT_BOUNDS` and is off by default.
  - It keeps a JSONL log, and `ReviewDeps` provides `probe`, `snapshot`, `settings` and `apply`.

### API (`engine/src/api/`)
- `runner.ts`: the runner routes.
  - `autoGapOverview` includes a `status` with entry/exit conditions.
  - `applyAutoGapSettings` is the single validation path for setting changes.
  - `POST /api/autogap/:asset/backtest` → `backtestAutoGapSettings` returns `compareAutoGap(...)` (current vs. proposed, `deltaTotalUsdt`, `period`).
  - `POST /api/orders/rebalance/draft` exists.
  - Drafts live in an in-memory `drafts` Map inside `createRunnerRoutes` (15-minute TTL) and are confirmed through `POST /api/orders/:id/confirm` or `/cancel`.
- `review.ts`: `createReviewDeps` (snapshot, apply) and the `/api/agent/reviews*` and `/api/agent/autopilot` routes.
- `server.ts`: wires routes; the agent backend's fetch is routed straight to runner and review routes.

### Execution layer
- `engine/src/autogap/backtest.ts`: `compareAutoGap(asset, current, proposed)`.
- `engine/src/runner/run.ts`: process startup. It creates the reviewer and calls `reviewer.afterTick()` after each engine tick.

### Opportunity radar (`engine/src/radar/`, new, tested; read `index.ts`)
- `createRadar({ rpc, fetch, now, getPrices, cachePath?, sizesUsdt?, gasPriceGwei?, gasUnitsPerSwap?, topPools?, newPoolWindowMs? })` → `{ scan(signal?) }`.
- `scan()` returns a JSON-safe `RadarScan` with these fields:
  - `updatedAtMs`, `block`, `prices`;
  - `crossDex`: `CrossDexReport` with `venues` (HSKSwap, DODO, WoofSwap, HyperIndex with `mid`, `vsMainPoolBps`, `vsReferenceBps`, `depthUsd`, `feeBps`), `sizes` (best route per size), `best`, `anyProfitable`, `gas`, `executableByNunchi: false`, `executableReason`;
  - `pools` (top 20 HSKSwap V3 pools by depth), `newPools`, `poolCount`, `errors`.
- It never throws for partial failures.
- The small venues are only $70–$500 deep, so use `sizesUsdt: [1, 5, 20]` for the dashboard. The live scan showed no profitable cross-DEX route; present that honestly.
- `getPrices` takes the same shape as the runner's references: `Partial<Record<'WHSK'|'WETH'|'WBTC', number|null>>`.
- It needs an `RpcClient` (`engine/src/chain/rpc.ts`) and `fetch`.

### MCP (`engine/src/mcp/server.ts`)
Exposes `TOOL_DEFINITIONS` minus `DENIED_TOOLS` (`cancel_order`), with an `ENGLISH_DESCRIPTIONS` map.

### Dashboard (`engine/web/`)
- `chat.js` renders artifact cards.
- `review.js` is the AI review panel.
- `execution.js` holds the orders form/list and auto-gap cards.
- `settings.js` has shared formatting helpers.
- Strings live in `i18n.js` (en, zh-CN) and `i18n-ko.js` (ko). `test/api/i18n.test.ts` requires identical keys and placeholders in all three, and every key used in HTML/JS must exist.

## Deliverables
### A. The AI backtests before it proposes
1. In `HttpAgentBackend.proposeAutoGapChange`: when the change touches anything besides `enabled`, call `POST /api/autogap/{asset}/backtest` with the engine-unit changes. Attach the result as `backtest` (null on failure). Add `backtestAutoGap(args)` to the `AgentBackend` interface and implementation.
2. Add a chat tool `backtest_autogap`: the same fields as `propose_autogap_change` except `enabled`. It returns the comparison and changes nothing.
3. Update the system prompt:
   - before proposing a setting change, backtest it;
   - cite current vs. proposed total P&L and the number of sells;
   - say the replay is history, before gas.
4. AI review:
   - Add optional `backtest(asset, changes)` to `ReviewDeps`, implemented in `api/review.ts` with `backtestAutoGapSettings`.
   - For each validated proposal with a tunable change, attach `backtest: { currentTotalUsdt, proposedTotalUsdt, deltaTotalUsdt, currentSells, proposedSells, days }`, where `days` comes from the period.
   - Also record `replayGate: 'passed' | 'failed' | 'unavailable'`.
   - The autopilot may apply a proposal only if `withinAutopilot` holds **and** the replay gate is not `failed`. Failed means `deltaTotalUsdt < -0.5`.
   - Test it.
5. UI: the chat proposal card (`chat.js` `appendProposal`) and review proposal cards (`review.js`) show one line, e.g. "{days}-day replay: {current} → {proposed} USDT · sells {sellsBefore} → {sellsAfter}", with signed amounts. The review card also shows the replay gate when it blocked the autopilot.

### B. Opportunity radar in the product
1. New `engine/src/api/radar.ts`.
   - Hold the latest scan and rescan every 10 minutes from the runner process. Start it from `run.ts`, not from `createServer`, so tests stay quiet.
   - Allow one scan at a time.
   - Include `GET /api/radar` (latest scan, the status `{ running, lastError, nextScanMs }`, and a merged `opportunities` list) and `POST /api/radar/scan` (local-only, like other POSTs).
   - Without a runner or radar, return 503.
2. `opportunities`: one ranked list combining three things:
   - the three main pools' current buy/sell edges against the exchange, from the runner market, labelled `executable` (auto-gap or a smart order can act on it), with the auto-gap status;
   - the best cross-DEX route, labelled `watch-only` with `executableReason`;
   - new pools, labelled `watch`.

   Rank by net edge in bps. Keep it compact.
3. Chat tool `get_opportunities`: a compact summary of the merged list, the cross-DEX best route per size, new pools and the scan time.
4. AI review snapshot: a compact `radar` field (top 5 opportunities, new pools in 24 h, the best cross-DEX net, any errors). In the review prompt (`review.ts` `REVIEW_PROMPT`), ask the AI to mention a notable opportunity or new pool when there is one, and to say plainly when cross-DEX routes are unprofitable.
5. Dashboard "Opportunity radar" panel: a new section in `index.html`, plus `web/radar.js` and styles. Show:
   - the ranked opportunities;
   - a cross-DEX table (venue, mid, vs. HSKSwap, vs. exchange, depth, fee), the best route and its net profit per size, and the "not executable by the contract" note;
   - new pools, and the pool count with the top pools by depth;
   - a "Scan now" button.

   Refresh every 60 s, in three languages. Place it right after the AI review panel.
6. Tests with a fake radar: routes, ranking, and the 503 path.

### C. Pending drafts (drafts from chat, MCP clients or other agents must be confirmable)
1. `GET /api/orders/drafts` lists unexpired drafts, newest first, with id, kind/type, asset, side, `amountUsdt`, `createdAtMs`, `expiresAtMs`, trigger/trailing fields and the estimate.
2. Orders panel: a "Pending drafts" list with Confirm and Discard buttons (reuse the confirm and cancel routes), refreshed with the orders list. Show where the draft came from if you can tell; otherwise just list it.
3. Tests.

### D. Consistency
1. MCP:
   - English descriptions for `draft_rebalance`, `backtest_autogap` and `get_opportunities`.
   - Update `draft_order`'s English description to cover the six kinds.
   - Keep `DENIED_TOOLS` = `cancel_order`.
   - Update the MCP README tool table and remove its "pending drafts can't be confirmed" limitation once C exists.
2. System prompt (`prompt.ts`): mention conditional orders (take-profit, buy-the-dip, trailing stop), rebalancing, backtests and opportunities, briefly. Keep the language and safety rules.
3. `engine/README.md` API table: add the new routes.

## Files you may change
- `engine/src/agent/*`
- `engine/src/api/*`
- `engine/src/mcp/*`
- `engine/src/runner/run.ts`
- `engine/src/radar/index.ts` (only if integration truly needs it; prefer wrapping in `api/radar.ts`)
- `engine/web/*`
- `engine/test/agent/*`, `engine/test/api/*`, `engine/test/mcp/*`, `engine/test/radar/*`
- `engine/README.md`

**Do not touch** `engine/src/replay/*`, `engine/src/autogap/backtest.ts`, `engine/src/autogap/replay.ts`, `engine/src/orders/quotes.ts`, `engine/scripts/*` or `research/`. Another Codex job is editing them right now.

## Safety model (do not weaken)
- The AI never confirms orders, signs or sends.
- Drafts and proposals need a human click. The only exception is the bounded autopilot for auto-gap settings, now also gated by the replay.
- Cross-DEX routes are reported, never executed.
- Every setting change goes through `applyAutoGapSettings`.

## Done means
- The full suite passes with stdin closed.
- Every new UI string exists in en, zh-CN and ko.
- Your final message lists, for each deliverable (A–D):
  - files changed;
  - new routes and tools;
  - anything that needs a live check: the radar scan from the runner, the review with real model output, the dashboard panels.
