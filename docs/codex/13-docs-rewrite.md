# Codex task 13: rewrite the public docs around "agent = execution layer + AI layer", in English, Chinese and Korean

## Goal
Nunchi is an AI trading agent on HSK Chain, entered in the HSK Chain Horizon Hackathon (Seoul), Track 1: AI Agent Trading. The judges read the GitHub README (English, Chinese and Korean versions) and the DoraHacks page. Today the docs undersell the agent. They say "trades follow fixed rules … the AI works around them", which reads as if the agent does not trade. Many features added today are also missing.

Rewrite the docs so a judge sees within 30 seconds:
1. **The core idea**, which must stay the headline. HSKSwap's pools lag the exchanges by hours, and Nunchi turns that lag into better execution. This is measured, not claimed.
2. **One agent with two layers**:
   - **Execution layer.** Autonomous, every 10 s. It monitors pools, the exchanges and the oracle, finds the edge, and executes. It does not wait for a human.
   - **AI layer.** It chats in three languages, reviews the market every hour, tests its ideas on history before proposing them, watches for new opportunities, and can tune the strategy within fixed bounds.
3. **The complete feature list.**
4. **Safety.** The AI never confirms orders, signs or sends; the contract enforces hard limits.
5. **Honest, labelled evidence.**

## Read first (all in `E:\HSK`)
- `README.md`, `README.zh-CN.md`, `README.ko.md` (the current versions; keep the line-by-line parallel structure across the three languages).
- `docs/SUBMISSION.md` (the DoraHacks Build text), `docs/DEMO_SCRIPT.md`, `docs/ARCHITECTURE.md`.
- `engine/README.md` (API table, already updated) and `engine/src/mcp/README.md`.
- `engine/src/radar/`, `engine/src/api/radar.ts`, `engine/src/agent/review.ts`, `engine/src/agent/tools.ts`, `engine/src/api/rebalance.ts`, `engine/src/orders/types.ts` and `engine/src/autogap/backtest.ts`, so every claim matches the code.

## The complete feature list (verify each against the code; describe only what exists)
### Execution layer (autonomous)
- **Market monitor.** It reads the three HSKSwap V3 main pools through QuoterV2 every 10 s and compares them with six exchanges (four per asset) and the APRO oracle.
- **Smart execution orders.** They fill in clips when the pool is on the user's side of the exchange price, and the required edge relaxes toward the deadline.
- **Lag-aware stop-loss.** It triggers on the exchange price and sells into the lagging pool.
- **Conditional orders, new:**
  - **Take-profit**: arms when the exchange rises to a price, then waits for the lagging pool.
  - **Buy-the-dip**: arms when the exchange falls to a price, then waits for the pool to follow.
  - **Trailing stop**: the trigger follows the highest exchange price; it sells urgently into the lagging pool.
- **Smart DCA.**
- **Smart rebalancing, new.** Given target weights, it plans sell-first legs as smart orders. Each leg still waits for a good pool price. Live mode reads the contract balances; shadow mode uses holdings the user states.
- **Auto-gap mode.** It trades its own small budget on pool-versus-exchange gaps. Each card shows exactly what it is waiting for, and the value if sold into the pool now.
- **Risk controls.** Reference freshness and consistency, pool jump checks, a daily loss limit, consecutive-failure blocking, a kill switch, and an `eth_call` simulation before every send.
- **On-chain `AgentExecutor`.** Whitelisted pools, per-trade and daily caps, a minimum output, a TWAP guard, pause, withdrawal only to the owner, not upgradeable.
- **Verifiable scoreboard** with the oracle comparison and explorer links.

### AI layer
- **Chat in English, Chinese and Korean** (OpenAI tool calling). It shows positions and P&L, explains why the engine is waiting, estimates waiting time from data, and drafts all order types including rebalancing. It proposes setting changes (position size, trade frequency, risk appetite, target assets) as cards the user applies with one click. On-chain limit changes go to the owner panel for a MetaMask signature.
- **AI backtests before it proposes, new.** Every setting proposal is replayed on history through the same decision code. The card shows current vs. proposed P&L and sell counts. Users can also ask for a what-if backtest in chat.
- **AI review, new.** It runs hourly and after sharp moves, large gaps, new fills, or a position held 24 h. It writes a risk level, observations and up to three suggestions in three languages, each backtested. Every review is logged with the SHA-256 of its input.
- **Autopilot within limits.** Optional and off by default. The AI may apply its own suggestions only inside fixed ranges, only if the replay does not show the change doing worse (by more than 0.5 USDT), and it may switch an asset off but never on.
- **Opportunity radar, new.**
  - It ranks the main-pool edges, which are executable.
  - It quotes WHSK/USDT on four venues (HSKSwap, DODO, WoofSwap, HyperIndex) and evaluates every cross-DEX round trip after fees and gas. These are watch-only, because the contract trades one whitelisted HSKSwap pool per call.
  - It maps all HSKSwap V3 pools by depth and flags pools created in the last 24 h.
  - Live result, 2026-11-27: 18 HSKSwap V3 pools, only three with real depth (WHSK ~$835k, WBTC ~$91k, WETH ~$85k). No cross-DEX route is profitable after gas at 1–20 USDT, because the small venues hold only ~$70–$490. State this honestly; it explains why Nunchi focuses on execution against the exchange lag.
- **MCP server for other agents, new.** Claude Desktop, Cursor or any MCP client can use Nunchi's market, wait-estimate, drafting, backtest and opportunity tools. Drafts appear in the dashboard's "Pending drafts" list for a human to confirm; `cancel_order` is not exposed.
- **Dashboard** in three languages: markets, the 24 h gap chart, orders and pending drafts, auto-gap, the scoreboard, AI review, the opportunity radar, chat, wallet and the owner panel.

## Evidence section
Keep the current 15-day study numbers exactly as they are. Label them "15-day intensive study (2026-11-11 → 2026-11-26, 10-minute samples)".

Add a section "Extended replay (since each pool's creation: WHSK from 2026-01-30, WETH/WBTC from 2026-04-21, to 2026-11-27)". Use **placeholder tables that Claude will fill in**, written exactly as `⟦EXT-SMART⟧`, `⟦EXT-STOP⟧`, `⟦EXT-AUTOGAP⟧` and `⟦EXT-NOTES⟧`, each on its own line where the table or notes go. Do not invent numbers. Keep the shadow-mode, mainnet-fork and test sections. Write the engine test count as `⟦TESTS⟧`.

## Deliverables
1. `README.md` (English): restructure as described. Keep the logo line, the language bar, the run instructions, Contracts, Limitations, Roadmap, Team and License. Update the "How Nunchi meets Track 1" table so every Track 1 phrase maps to concrete features, including the radar and rebalancing. Update the roadmap: remove anything now built, such as the MCP execution layer for other agents, and keep only real next steps.
2. `README.zh-CN.md` and `README.ko.md`: full translations of the new English README, with the same structure line by line, the same placeholders, and the language bars as they are now. Use the dashboard's own terms in `engine/web/i18n.js` and `engine/web/i18n-ko.js`. For example:
   - edge: 边际 / 엣지
   - gap: 价差 / 괴리
   - auto-gap mode: 自动价差模式 / 자동 갭 모드
   - AI review: AI 复盘 / AI 리뷰
   - opportunity radar: 机会雷达 / 기회 레이더
   - take-profit: 止盈 / 익절
   - buy-the-dip: 抄底 / 저점 매수
   - trailing stop: 移动止损 / 트레일링 손절
   - rebalancing: 智能调仓 / 리밸런싱
3. `docs/SUBMISSION.md`: update the English Build text in the code block to the same story and feature list, shorter than the README. Keep its sections, and update the Korean and Chinese summaries at the end. The Chinese instructions around the block stay in Chinese. Mark any number that depends on the extended replay with the same placeholders.
4. `docs/DEMO_SCRIPT.md` (Chinese instructions, English narration, ~4 minutes). Add short scenes for the opportunity radar, a take-profit or trailing stop, a rebalance in chat, and the AI backtest line on a proposal; trim elsewhere to stay near 4 minutes. Keep the core story first: the lag, then the measured execution edge.
5. `docs/ARCHITECTURE.md` (Chinese): add the new modules to the component table (conditional orders, rebalancing, AI backtests, opportunity radar, MCP, pending drafts) and update the order-type table.

## Rules
- Plain, specific language. No hype words: revolutionary, cutting-edge, seamless, powerful, etc.
- Every claim must match the code. When unsure, leave it out.
- Keep the honest labels: replay, mainnet live read-only (shadow), mainnet fork, mainnet live (still placeholders `[deployed 2026-11-28]` / `[Blockscout link]`).
- Edit only the files listed in Deliverables. Do not touch code, tests or `docs/codex/`. Do not commit. You have no network.

## Done means
- All five deliverables are updated.
- The three READMEs have the same headings and the same number of table rows; check it with a small script.
- Your final message lists the files changed and every placeholder you left, with the file and line.
