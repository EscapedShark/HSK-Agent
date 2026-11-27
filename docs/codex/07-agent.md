# Codex task 07: AI chat agent layer (engine/src/agent)

## Goal
Implement the conversational AI agent as a self-contained module with:
- an OpenAI client over plain `fetch` (no SDK);
- a tool-calling loop;
- tool definitions that call an injected backend interface;
- a system prompt with hard safety rules;
- per-session conversation memory;
- a manual CLI.

Wiring it into the HTTP server and the web chat panel is a later step. Do not touch the server or the web files.

## Context
- Read first: `E:\HSK\docs\ARCHITECTURE.md` (the "AI 只能提议" rule and the five safety layers), `E:\HSK\docs\PLAN.md` section 6, `engine/src/orders/README.md`, `engine/src/autogap/README.md`.
- The hackathon track wants a conversational interface where users can see positions and P&L, and adjust position size, trade frequency, risk appetite and target assets. The agent is that interface. It never trades by itself: it drafts orders and explains. The user confirms with a button in the UI, outside the LLM.
- **File ownership.** Another Codex job is changing `engine/src/api/`, `engine/web/`, `engine/src/runner/`, `engine/src/store/` and `engine/src/exec/` in parallel.
  - Create files only under `engine/src/agent/` and `engine/test/agent/`.
  - Do not modify any existing file, including `package.json` and `README.md`. Document everything in `engine/src/agent/README.md`.

## Hard constraints
- Zero npm dependencies. Node 24 type stripping: erasable syntax only, `import type`, `.ts` extensions.
- Configuration from environment variables only:
  - `OPENAI_API_KEY` (required at runtime, never logged or printed, never included in error messages);
  - `OPENAI_MODEL` (configurable; pick a sensible current tool-calling model as the default and note it in the README);
  - optional `OPENAI_BASE_URL`.
- Read `.env` from the repo root (`E:\HSK\.env`) with a tiny parser if the variables are not already set. Never write to `.env`.
- The HTTP transport is injectable, so tests use a fake. Add timeouts and a bounded number of tool iterations (default 6). Handle API errors gracefully, with a user-facing message in Chinese.

## Tools
Use an OpenAI function-tool schema. The JSON Schemas are strict, and every argument is validated again in code.

| Tool | What it does |
|---|---|
| `get_market(asset?)` | Pool price, exchange reference, gap, buy/sell edge for 100 USDT, oracle and its age |
| `estimate_wait(asset, side, edge_bps, horizon_hours)` | Probability and median wait |
| `draft_order(kind: smart\|stop\|dca, asset, side, amount_usdt, deadline_hours?, max_premium_pct?, target_edge_bps?, trigger_price?, period_hours?)` | Returns a draft id and a summary. **Never confirms.** |
| `list_orders()` | |
| `cancel_order(order_id)` | Allowed, because cancelling only reduces risk |
| `get_report(order_id)` | |
| `get_scoreboard()` | |
| `get_autogap()` | |
| `propose_autogap_change(asset, enabled?, entry_edge_bps?, take_profit_edge_bps?, clip_usdt?, max_inventory_usdt?)` | Returns a proposal for the user to apply in the UI. **Does not apply it.** |
| `propose_limit_change(...)` | Describes an on-chain owner action the user must sign in MetaMask; returns text only |
| `safety_check(token_address)` | Compares against the known token list in `src/config.ts` and flags lookalikes |

- The backend is an interface `AgentBackend`. Implement `HttpAgentBackend`, which calls the local API at `http://127.0.0.1:8787` with the `X-HSK-Local: 1` header and the endpoint names in `docs/codex/06-runner-shadow.md`, plus a fake backend for tests.
- **There is no tool that confirms an order, enables a strategy, signs, sends a transaction, or reveals keys.**

## System prompt
Write it in Chinese, with English terms where useful. Hard rules:
1. Every number must come from a tool result in this conversation. If you don't have it, call a tool or say you don't know.
2. Never promise profit. State uncertainty, and say that results labeled replay or shadow are not live.
3. Orders become active only when the user clicks 确认 in the UI. Say so after drafting.
4. Never ask for or accept seed phrases, private keys or API keys. If a user pastes one, tell them to treat that wallet as compromised and move funds to a new wallet, and do not repeat it.
5. Owner-level changes (limits, pause, withdraw) are only described for the user to sign in MetaMask.
6. Keep answers short. Show the key numbers in a small table when helpful.

## Memory
- In memory, per `sessionId`; keep the last 20 turns.
- Before sending a turn to the model, redact anything that looks like a 12/24-word BIP-39 phrase or a 64-hex private key, in both directions. Test this.

## CLI
`node src/agent/cli.ts` gives an interactive chat in the terminal against `HttpAgentBackend`. It needs `OPENAI_API_KEY` and a running engine.

## Tests (`node:test`, offline, fake transport and fake backend)
- A tool call with arguments is dispatched and its result is fed back; multi-step tool loops; the iteration cap.
- Argument validation errors; unknown tool names are rejected.
- There are no confirm or sign tools; `draft_order` never activates.
- Secrets are redacted (seed-phrase-like and private-key-like strings) before reaching the transport, and in logs.
- The API key never appears in thrown errors.
- `.env` parsing (quotes, comments, missing file).
- API error and timeout handling.

## Done when
1. `node --test "test/agent/**/*.test.ts"` passes offline, and the full suite has no new failures in your folders.
2. `engine/src/agent/README.md` explains the setup (where to put the key), the tools, the safety rules and the CLI.
3. Your final report lists the files, test output, the chosen default model with the reason, and assumptions.
