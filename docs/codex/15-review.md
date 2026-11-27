# Task 15: read-only review of the latest Nunchi changes

## Context

Nunchi is an entry in the HSK Chain Horizon Hackathon, Track 1 (AI agent trading). The parts:

- `engine/`: a deterministic execution engine in TypeScript that node runs directly, with no build step.
- `contracts/`: the Solidity contract. It is unchanged in this range.
- `research/`: data and findings.
- An AI layer on top: OpenAI chat with tool calling, a background AI review, an opportunity radar and an MCP server.

Live mode trades real money on HSK Chain mainnet from Nov 28. Until then the engine runs in shadow mode: real prices, simulated fills.

## What to review

The commit range is `6fc3ac9..9020570` on `main`, four commits:

- `dc13edd`: rename, logo and submission text.
- `271db2e`: data only, in `research/data/extended`. Only skim its `README.md` and `cex/intervals.json`.
- `ce95925`: engine code and tests. See it with `git diff 6fc3ac9..9020570 -- engine`.
- `9020570`: docs.

Focus areas, in this order:

1. **Money and safety paths.** Look for anything that could:
   - place, size or execute an order the user did not approve;
   - exceed a limit;
   - let the autopilot change a setting outside its allowed ranges.

   Files: `engine/src/agent/review.ts` (autopilot and replay gate), `engine/src/agent/tools.ts` (draft validation), `engine/src/api/drafts.ts`, `engine/src/api/rebalance.ts`, `engine/src/orders/{decide,types,config}.ts` (new kinds: take_profit, buy_dip, trailing_stop), `engine/src/runner/engine.ts`, `engine/src/autogap/config.ts`.

2. **Security of the local API and the MCP server.**
   - `engine/src/api/server.ts` and the new or changed routes (`api/radar.ts`, `api/review.ts`, `api/rebalance.ts`, `api/runner.ts`, `api/drafts.ts`). Every state-changing route must require the `X-HSK-Local: 1` header and a same-origin `Origin`.
   - `engine/src/mcp/server.ts`: which tools are exposed, the deny list, and input validation.
   - The OpenAI key must never appear in errors, logs or responses.
   - Find where untrusted chain or exchange data reaches LLM prompts: token symbols, pool data, review inputs. Files: `engine/src/agent/{prompt,openai,index}.ts`, `engine/src/radar/*`.

3. **Replay correctness.**
   - `engine/src/replay/segments.ts`: the rule for which samples are usable.
   - `engine/src/replay/data.ts`: references taken from the manifest.
   - `engine/src/replay/{simulate,run}.ts`:
     - the paired comparison (mean, median, beat/tie/worse shares with a 0.5 bps tie band);
     - the monthly table;
     - segment handling: orders and stops must never span the Oct 10–16 outage.
   - `engine/src/autogap/{replay,backtest}.ts`: the window starting at the first usable sample, and cache invalidation.
   - `engine/scripts/backfill-history.ts`: resume logic and the manifest rewrite.

   Look for off-by-one errors at segment edges, look-ahead bias (a decision using later samples), and zero-liquidity samples reaching the quote math.

4. **Docs against reality.** Files: `README.md`, `README.zh-CN.md`, `README.ko.md`, `docs/SUBMISSION.md`, `docs/ARCHITECTURE.md`, `docs/DEMO_SCRIPT.md`, and section 13 of `research/FINDINGS.md`.

   Every number in the extended-replay section should be reproducible. Run these from `engine/`:

   ```
   node src/replay/run.ts --asset all --side both --data-dir ../research/data/extended --usable-only --worst-bps -1000 --force-at-deadline --lag-stats
   node src/autogap/replay.ts --asset all --data-dir ../research/data/extended --usable-only
   ```

   The 15-day numbers come from:

   ```
   node src/replay/run.ts --asset all --side both --data-dir ../research/data --worst-bps -1000 --force-at-deadline
   node src/autogap/replay.ts --asset all --data-dir ../research/data
   ```

   Also check:
   - The three READMEs state the same numbers.
   - Every feature claim matches the code. Watch for features described that do not exist, and for limits or defaults that differ from the code.

## Constraints

- **Read-only.** Do not edit, create or delete files, and do not run git commands that change state.
- **No network** in your sandbox. Do not start the engine server: port 8787 is taken by a running shadow engine.
- **Replays are safe to run.** The commands above only read files and print to stdout.
- **Tests are optional.** `npm test` in `engine/` runs `node --test` and writes temp files; skip it if the sandbox blocks writes.
- **Out of scope:** `research/data/extended-cex/` and `docs/FUNDING_STEPS.md`. Both are untracked; ignore them.

## What to report

For each finding, give:

- **Severity:**
  - high: can lose money, trade without approval, leak a secret, or makes a headline number wrong;
  - medium: wrong behaviour in a realistic case;
  - low: minor.
- **Location:** file and line.
- **Scenario:** a concrete input or state, and the wrong result it produces.
- **Fix:** one or two sentences.

How to write the report:

- Only report findings you verified, in the code or by running something. Mark anything unverified.
- List doc and number mismatches separately. For each, give the doc line, the value it states and the value you got.
- For an area where you found nothing, say so in one line.
- Keep the report under about 800 words.
