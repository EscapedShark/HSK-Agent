# Codex task 06: engine main loop, state store, order API and shadow mode (engine/)

## Goal
Build the engine's main loop. It runs in one process, and each tick it:
1. collects market data with the existing monitor;
2. evaluates every active user order (smart, stop, DCA) and the mode-B auto-gap strategy with the existing decision code;
3. hands each "trade" decision to an executor;
4. records everything.

The process also serves the existing HTTP API and dashboard, extended with order, fill, scoreboard and mode-B endpoints and panels.

In this task the only executor is **shadow mode**: live mainnet data, with simulated fills priced from the same tick's QuoterV2 quote. No keys, no transactions. This produces evidence labeled "mainnet live, read-only". A real contract executor comes later, after the contract is deployed and viem is installed. Leave a clean interface for it.

## Context
- Read first:
  - `E:\HSK\docs\ARCHITECTURE.md`;
  - `E:\HSK\docs\PLAN.md` sections 5 and 7;
  - `engine/README.md`;
  - `engine/src/orders/README.md`;
  - `engine/src/autogap/README.md`.
- Existing, tested modules to reuse (114 tests pass). Do not change their behaviour:
  - `src/monitor.ts`: `createMonitor`, `MonitorRecord`, `formatJsonl`; and its log writing;
  - `src/orders/`: `decide`, `applyFill`, `applyDecision`, `createSmartOrder`, `createStopOrder`, `createDcaPlan`, `dcaDue`, `advanceDcaPlan`, `buildExecutionReport`, `createLiveQuoteProvider`;
  - `src/autogap/`: `decideAutoGap`, `applyAutoGapFill`, defaults;
  - `src/risk/`;
  - `src/stats/estimateWait.ts` and its loaders;
  - `src/api/server.ts` and `logs.ts`;
  - `web/`.
- **File ownership.** Another Codex job is building `engine/src/agent/` in parallel; do not touch it.
  - You may create files under `engine/src/runner/`, `engine/src/store/`, `engine/src/exec/` and `engine/test/runner/`.
  - You may modify `engine/src/api/server.ts`, files under `engine/src/api/`, `engine/web/`, `engine/package.json` (add scripts only) and `engine/README.md` (add one section).
  - Do not modify any other existing file. If something elsewhere must change, explain it in your report instead.

## Hard constraints
- Zero npm dependencies. Node 24 type stripping: erasable syntax only, `import type`, `.ts` extensions in relative imports.
- No private keys, no signing, no transactions. `--mode live` must refuse to start with a clear message ("contract executor not implemented yet") until a later task adds it.
- The HTTP server stays bound to `127.0.0.1` by default. Every POST endpoint must require both:
  - a JSON body;
  - an `Origin` header equal to the server's own origin (or no `Origin` from CLI tools) plus the header `X-HSK-Local: 1`. This is a simple defense against cross-site form posts.
- Windows-friendly paths. Atomic state writes: write a temp file, then rename.

## Specification

### `exec/types.ts`
```
interface Executor {
  kind: 'shadow' | 'contract';
  execute(request: {
    asset, side, amountInRaw, minAmountOutRaw, expectedOutRaw,
    orderId, reasonHash, block, quote
  }): Promise<ExecutionResult>;
}
```
`ExecutionResult` is `{ ok, amountOutRaw, simulated: boolean, txHash?, block?, error? }`.

### `exec/shadow.ts`
Fills at the tick's QuoterV2 quote (`expectedOutRaw`), with `simulated: true`. Record a deterministic `reasonHash` (sha256 of the decision JSON, via `node:crypto`) for parity with the future contract event.

### `store/`
JSON state under `engine/data/state/`:
- `orders.json`: user orders and DCA plans;
- `autogap.json`: per-asset config and state;
- `fills.jsonl`;
- `decisions.jsonl`: every non-wait decision, plus one "wait" summary per order per minute so the log doesn't explode.

Load on start, save after every change, atomically. Persist BigInt as decimal strings.

### `runner/run.ts` (CLI)
```
node src/runner/run.ts [--mode shadow] [--interval 10] [--port 8787] [--no-monitor-log] [--once]
```
Each tick:
1. `monitor.collect()` and append the monitor log (unless `--no-monitor-log`).
2. Build a `Snapshot` per asset from the records.
3. Create due DCA children.
4. For each active order, call `decide()` with `createLiveQuoteProvider` pinned to the tick's block.
5. Mode B: for each enabled asset, call `decideAutoGap()`, with `userOrderActive[asset]` set when any active user order uses that asset.
6. Apply the risk gates.
7. Send "trade" decisions to the executor, then apply fills to the order or the mode-B state.
8. Persist state.

Order processing is sequential, with at most one execution per asset per tick. Starting the runner also starts the HTTP server in the same process, so the API reads live in-memory state. `--once` runs one tick and prints a summary, then exits.

### API additions (in `src/api/`)

| Endpoint | Behaviour |
|---|---|
| `GET /api/orders` | Active and recent orders, with progress, threshold now and last decision reason |
| `POST /api/orders/draft` | Validate the input (asset, side, amount, deadline hours, target/worst bps, kind: smart/stop/dca) and return a draft with defaults filled in and an `estimateWait` result (probability, median wait) from the monitor logs, falling back to the research data. **Does not activate.** |
| `POST /api/orders/:id/confirm` | Body `{ "confirm": true }`; activates a draft. Drafts expire after 15 minutes. |
| `POST /api/orders/:id/cancel` | Cancel an order |
| `GET /api/fills` | Recent fills, with `simulated` flags |
| `GET /api/reports/:orderId` | `buildExecutionReport` output |
| `GET /api/scoreboard` | Every fill with its edge vs the exchange reference at fill time, the oracle price and age, and whether it was simulated or live. Totals in bps and USDT. Headline metric: edge vs reference, not savings vs the arrival quote. |
| `GET /api/autogap` | Config and state per asset, including P&L split into edge capture and inventory drift |
| `POST /api/autogap/:asset` | Body `{ enabled, entryEdgeBps?, takeProfitEdgeBps?, clipUsdt?, maxInventoryUsdt? }`, validated against safe ranges |
| `GET /api/risk` | Engine risk state |
| `POST /api/engine/pause`, `POST /api/engine/resume` | Pause or resume the engine |

Existing endpoints keep working. When the server runs without the runner (`node src/api/server.ts`), these new endpoints return 503 `{ error: "runner not running" }`.

### Web additions (`engine/web/`)
Chinese UI; reuse the existing style.
- **订单面板**: a form (asset, buy/sell, USDT amount, deadline, 最多愿意多付 %); submitting shows the draft card with 预计等待 and 成功概率; a 确认 button and a 取消 button; a list of active orders with progress and 下一步 reason text.
- **自动价差面板**: an on/off switch per asset, thresholds, inventory, P&L split into 价差收益 and 持仓涨跌.
- **成交记分牌**: a table of fills with edge vs exchange, simulated/live badges, and explorer links when a `txHash` exists.
- A banner showing the mode (影子模式：真实行情、模拟成交).

## Tests (`node:test`, offline)
- Store round-trip and atomic writes.
- A runner tick with a fake monitor and fake quotes:
  - a smart order progresses to completion;
  - a stop triggers;
  - a DCA child is created;
  - mode B steps aside while a user order is active on the same asset;
  - at most one execution per asset per tick.
- The shadow executor result.
- API:
  - the draft → confirm → order flow;
  - an expired draft is rejected;
  - POSTs without `X-HSK-Local` or with a foreign `Origin` are rejected;
  - 503 without the runner.
- The scoreboard math.
- `--mode live` refuses.

## Done when
1. `node --test "test/**/*.test.ts"` passes offline, including all previously existing tests.
2. The runner starts. With network, `node src/runner/run.ts --once` prints a tick summary. If your sandbox has no network, say so explicitly; the reviewer will run it live.
3. README section added: how to run shadow mode and what each panel shows.
4. Your final report lists the files, test output, any changes to existing files and why, and the open questions.
