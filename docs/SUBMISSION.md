# DoraHacks 提交材料：Nunchi（可直接复制）

比赛页：`https://dorahacks.io/hackathon/hskchainseoul`。截止时间：**太平洋时间 12/2 20:00**（韩国时间 12/3 13:00）。到点系统自动关闭，迟交一律不收。

## 当前状态

- Build 已于 2026-11-26 创建并提交到 **AI Agent Trading** 赛道：`https://dorahacks.io/build/52076`。成员：Wayde（所有者）、yigel124、Yiping-Yin、peidongliu。
- 截止前可以随时修改：登录后打开 Build 页面，点编辑，改完保存即可，不需要重新提交。
- 2026-11-27 已完成：右栏的 Build 详情换成了下方文案；GitHub 仓库的 About 填好了简介、网址和标签。
- 比赛规则（比赛页 Submission Requirements）：
  - 提交时要求提供演示视频和 Git 链接，没有部署要求。
  - 入选 Demo 的队伍必须把合约部署到 HSK Chain 主网；获奖队伍也要部署到主网才能领奖。
  - 能去首尔现场讲的队伍优先入选 Demo，海外队伍可以线上讲。
- 还要补的内容：
  - **+ Video**：按 [DEMO_SCRIPT.md](DEMO_SCRIPT.md) 录好后填 YouTube 链接。
  - **+ Other**：演示文稿的分享链接或 PDF。
  - **网址栏**：合约部署并验证后填 Blockscout 合约页面。
  - 主网部署后，把详情里的 Mainnet live 一行换成合约地址和首批成交的交易链接。
  - **公开证据页**：把 `site/` 发布到公开地址后，把网址填进 Build 的网址栏，并在详情的 Mainnet live 一行里加上链接。发布前先在 `site/app.js` 里填好合约地址和部署区块。

## 右栏：Build 详情（整段复制到编辑器，替换原来的内容）

````markdown
## Nunchi (눈치)

**HSKSwap pools trail the exchanges by hours. Nunchi uses that lag to get better fills.** In a 15-day replay, timing a $100 WETH buy improved its average execution edge from −0.68% for an immediate swap to +0.31%. Each fill was measured against the exchange price at the time. Across about six months for WETH and WBTC and seven months for WHSK, timing beat an immediate swap on every asset and side by an average of 0.22–0.37 percentage points per filled order.

Built for the HSK Chain Horizon Hackathon (Seoul), Track 1 — AI Agent Trading. Nunchi is one agent with two layers. Every 10 seconds its execution layer looks for an edge and can trade autonomously. Its AI layer explains the wait, reviews the market hourly, checks ideas against history and can tune the strategy within fixed bounds. In Korean, *nunchi* means knowing when to act.

## The problem: HSKSwap lags the exchanges

In 2,132 ten-minute samples, WBTC/USDT was more than 1% away from Binance 62% of the time. The corresponding shares were 36% for WETH against Binance and 8.5% for WHSK against Gate. The typical gap when traders corrected it was about 3.5% for WBTC and 2.4% for WETH.

## What Nunchi does

- **Monitor and execute.** The runner quotes the three HSKSwap V3 main pools through QuoterV2 every 10 seconds, checks six exchanges (four per asset) and reads APRO on its own refresh cycle. Once a user confirms an order, the agent watches, decides and executes without another click.
- **Smart execution and DCA.** Buy or sell in clips when the pool quote meets the required edge against the exchange. The required edge relaxes toward the deadline. Smart DCA schedules a daily smart buy.
- **Stops and conditional orders.** A lag-aware stop-loss starts an urgent sale when the exchange falls to the stop. A trailing stop tracks the highest exchange price seen and sells on a pullback. Take-profit arms a smart sell when the exchange rises to the target. Buy-the-dip arms a smart buy when it falls to the target. Both then wait for a suitable pool quote.
- **Smart rebalancing.** Give target weights. Nunchi reads contract balances in live mode or uses the holdings you enter in shadow mode. It drafts sells first, then buys. You confirm each leg, and each smart order waits for its own price.
- **Auto-gap mode and scoreboard.** With a separate small budget, auto-gap buys when the pool is cheap and sells its own inventory when the rules allow. Each card shows the wait reason and estimated P&L if sold into the pool now. The fill scoreboard compares execution with the exchange and available APRO prices. Live fills link to Blockscout.

## How the AI works

- **Chat and backtests.** In English, Chinese or Korean, ask for positions, P&L, why an order is waiting, a historical wait estimate or a what-if backtest. OpenAI tool calling drafts every order type, including rebalance legs. Change position size, trade frequency, risk appetite or target assets through one-click proposal cards. Before presenting numeric auto-gap changes, the agent requests a replay through the live decision code. When history is available the card compares current and proposed P&L before gas and sell counts. Simple on/off switches skip replay. On-chain limit proposals go to the owner panel for a MetaMask signature.
- **AI review and autopilot.** Hourly, and after sharp exchange moves, large gaps, new fills or a 24-hour hold, the AI records a risk level, observations and up to three suggestions in all three languages. Numeric suggestions use the same replay check. Each review logs the SHA-256 of its input. Optional autopilot starts off. It can apply changes only within fixed bounds and can disable an asset but never enable one. A disabled asset opens no new positions, and open inventory keeps its exit rules. All suggestions for an asset are replayed together against the current settings, and a combined loss of more than 0.5 USDT blocks them all. An unavailable replay alone does not block a single suggestion.
- **Opportunity radar.** It ranks executable main-pool edges, maps HSKSwap V3 pools by depth and flags pools created in the last 24 hours. It quotes WHSK/USDT on HSKSwap, DODO, WoofSwap and HyperIndex and checks each pair of venues in both directions after fees and estimated gas. These round trips are watch-only because the contract trades one whitelisted HSKSwap pool per call.
- **MCP and dashboard.** Claude Desktop, Cursor and other MCP clients can check markets, wait estimates, backtests and opportunities, and draft orders. Humans confirm them in **Orders → Pending drafts**. MCP excludes `cancel_order`. The dashboard has English, Chinese and Korean views for markets, the 24-hour gap chart, orders and pending drafts, auto-gap, the scoreboard, AI review, radar, chat, wallet and owner controls.

## Evidence, labelled by type

**15-day intensive study (2026-11-11 → 2026-11-26, 10-minute samples).** In replay, we started $100 smart orders every four hours with a 24-hour deadline and a final attempt enabled. Every order had a fill. Mean execution edge improved by about 0.4 to 1.0 percentage points across all three assets and both sides. After exchange drops of more than 1.5% in an hour, selling at the trigger gave an average edge of +0.98% for WETH (18 events) and +1.25% for WBTC (13 events). Waiting for the pool gave −0.54% and −0.32%, respectively. Both use the exchange price at the trigger. Auto-gap replay with $100 per asset returned +$17.64 before gas, comprising +$27.80 from execution and −$10.16 from price moves while holding. Replays assume our fills leave subsequent pool prices unchanged.

**Extended replay (WHSK 2026-04-20 → 2026-11-27; WETH and WBTC 2026-06-05 → 2026-11-27; 10-minute samples)**

The history starts at pool creation on 2026-01-30 for WHSK and 2026-04-21 for WETH and WBTC. Before the replay start dates above, a $100 swap often cost more than 1% of the pool mid in fees and price impact. Smart orders and stops also exclude the week of 2026-10-10 to 2026-10-16, when all three pools lost most of their liquidity.

| Pool | Median gap vs exchange | Median absolute gap | Samples with absolute gap > 1% | Pool-mid changes per day |
| --- | --- | --- | --- | --- |
| WETH | −0.09% | 0.28% | 23.5% | 16.3 |
| WBTC | −1.57% | 2.16% | 68.5% | 1.8 |
| WHSK (MEXC) | +0.04% | 0.31% | 3.9% | 17.0 |

We count pool-mid changes between consecutive samples within each usable segment and divide by the elapsed days from the first usable sample to the last, including the October outage.

**Smart orders**

We started a $100 order every four hours within each usable segment, with a 24-hour horizon and a final attempt at the deadline. Edges are compared only for orders with a fill.

| Asset / side | Orders (with a fill) | Nunchi edge | Immediate swap edge | Improvement | Months positive |
| --- | --- | --- | --- | --- | --- |
| WHSK buy | 1,279 (1,279) | −0.17% | −0.47% | +0.30 pp | 8/8 |
| WHSK sell | 1,279 (1,278) | −0.08% | −0.45% | +0.37 pp | 8/8 |
| WETH buy | 1,004 (1,004) | +0.69% | +0.32% | +0.37 pp | 6/6 |
| WETH sell | 1,004 (969) | −0.53% | −0.85% | +0.32 pp | 6/6 |
| WBTC buy | 1,004 (1,004) | +3.32% | +3.10% | +0.22 pp | 5/6 |
| WBTC sell | 1,004 (921) | −1.86% | −2.14% | +0.28 pp | 5/6 |

Comparing the same orders, timing beat an immediate swap on average for every asset and side, and in 38 of 40 asset-side-months.

WBTC traded at a persistent discount to Binance (median 1.6%), and its pool mid changed about twice a day. Most WBTC buys filled immediately at the same price as the immediate swap (54% ties), so the buy edges mostly reflect that discount.

**Lag-aware stop-loss**

| Asset | Events | Sell on the lagging pool at trigger | Wait for the pool |
| --- | --- | --- | --- |
| WHSK | 84 | +0.23% | −0.35% |
| WETH | 71 | −0.46% | −1.14% |
| WBTC | 42 | −1.24% | −1.97% |

When the exchange fell 1.5% in an hour, a sale quoted on the lagging pool at the trigger beat waiting for the pool by 0.6–0.7 percentage points on all three assets. Both edges use the exchange price at the trigger. These are quotes, not simulated stop orders: a live stop sells only while the pool's bid is within its price limit (by default no more than 1% below the exchange) and expires after a 15-minute window.

**Auto-gap mode**

Each asset started flat with 100 USDT, a 50 USDT clip and 80 bps entry and take-profit thresholds. Auto-gap ran continuously through the October outage. Amounts are in USDT.

| Asset | Period (2026) | Buys / sells | Total P&L | From capturing gaps | From price moves while holding | Max drawdown |
| --- | --- | --- | --- | --- | --- | --- |
| WHSK | 04-20 → 11-27 | 55 / 62 | +$14.26 | +$32.03 | −$17.77 | $15.45 |
| WETH | 06-05 → 11-27 | 72 / 70 | +$47.61 | +$35.72 | +$11.89 | $9.32 |
| WBTC | 06-05 → 11-27 | 48 / 51 | +$29.67 | +$14.78 | +$14.89 | $9.08 |
| Combined | — | 175 / 183 | +$91.54 | +$82.53 | +$9.01 | — |

Gap capture was positive on every asset. WHSK made +$14.26 while HSK fell 51%. The totals are before about $2.90 in estimated gas for 358 fills at about $0.008 each, the rate used in the 15-day study.

**Coverage and replay assumptions**

- We used five-minute Binance closes for ETH and BTC and five-minute MEXC closes for HSK. Gate’s archived HSK bars were hourly until 2026-10-24 11:00 UTC. A reference up to an hour old made the WHSK pool look cheap during HSK’s decline, and auto-gap lost $45.11 with Gate. With Gate, smart-order improvements rose to 0.58 pp on both sides. A sale quoted at the stop trigger still beat waiting (+0.31% vs −0.02%). The live engine requires exchange quotes no older than 15 seconds.
- The replay uses the engine’s decision code and the active liquidity recorded at each block. Quotes include the 0.3% fee and price impact. Simulated fills leave the historical pool price path unchanged. Results are before gas.
- The default settings came from the 15-day November study, which falls within this window. The results show the historical direction of the effect and have limited value as a forecast.
- The 15-day November study showed larger timing gains, with larger median absolute gaps for WETH and WHSK. Gains varied by month, which is why AI review and chat backtests recheck settings through the latest sample in the selected history. See the monthly table in `research/FINDINGS.md`.

Run from `engine/`. To repeat either comparison with Gate, append `--whsk-reference gate`.

```powershell
node src/replay/run.ts --asset all --side both --data-dir ../research/data/extended --usable-only --worst-bps -1000 --force-at-deadline --lag-stats
node src/autogap/replay.ts --asset all --data-dir ../research/data/extended --usable-only
```

- **Mainnet live read-only (radar, 2026-11-27).** Of 18 HSKSwap V3 pools, only three had substantial depth (WHSK ~$835k, WBTC ~$91k, WETH ~$85k). The smaller WHSK venues held only ~$70–$490 each. Across the sizes tested from 1–20 USDT, no cross-DEX round trip covered fees and estimated gas. This is why Nunchi trades the main pools against the exchange lag.
- **Mainnet live read-only (shadow).** Auto-gap completed one simulated round trip each on WBTC and WETH. The buys filled at +2.36% and +2.44% (WBTC) and +1.14% and +1.00% (WETH) against the exchange. When ETH fell, WETH's stop-loss sold into the lagging pool at +1.49% and +1.35%, and WBTC unwound after 24 hours at −0.11% and −0.27%. Edge captured: +3.76 USDT. Inventory drift: −6.17 USDT. Realized: −2.41 USDT before gas.
- **Mainnet fork.** A local deployment funded with 100 USDT bought WETH with 20 USDT. The receipt, gas, event and decision hash matched the scoreboard. The owner panel exercised pause, resume, deposit and withdrawal on the fork.
- **Mainnet live.** Deployment pending. The contract and the first transactions will be linked here.
- **Tests.** 34 unit and fuzz contract tests, 8 mainnet-fork contract tests and 339 offline engine tests.
- **Tested and dropped.** We replayed resting the unfilled part of an order in the pool as a range order. It left 100 USDT orders worse off than plain waiting, and helped 500 USDT orders by a few basis points only under an optimistic fill model, so the executor stays swap-only. The replay is in `research/FINDINGS.md`, section 14.

## Safety

The AI cannot confirm orders, sign or send transactions. The execution layer checks reference freshness and agreement, pool price jumps, daily loss and consecutive failures, and has a kill switch. It simulates every swap with `eth_call` before sending. The non-upgradeable `AgentExecutor` enforces whitelisted pools, per-trade and daily caps, a minimum output, a TWAP guard and a pause. Withdrawals can go only to the owner.

APRO restricts contract reads on HSK Chain. The on-chain oracle guard is off by default pending allowlisting. The engine reads APRO off-chain for the scoreboard.

## Built with

HSK Chain, HSKSwap V3 and QuoterV2, APRO, Solidity 0.8.26 and Foundry, Node 24 and TypeScript, viem, OpenAI.

## What's next

Seek APRO allowlisting for the contract. Research internal crossing between user orders and auto-gap inventory, and hedging for open inventory.

## 한국어 요약

HSKSwap 풀 가격은 거래소보다 몇 시간씩 늦게 움직입니다. Nunchi는 이 시차를 이용해 15일 리플레이에서 WETH 100달러 매수 주문의 평균 체결 엣지를 즉시 스왑의 −0.68%에서 +0.31%로 높였습니다. WETH·WBTC 약 6개월, WHSK 약 7개월을 재현한 결과, 모든 자산의 매수와 매도에서 체결 시점을 고르면 즉시 스왑보다 체결된 주문당 평균 엣지가 0.22–0.37%p 높았습니다. 실행 계층은 10초마다 호가를 확인하고, 주문이 활성화되면 추가 확인 없이 분할 체결합니다. 익절·저점 매수·트레일링 손절과 목표 비중 리밸런싱을 지원합니다. AI 계층은 세 언어로 대화하고 매시간 시장을 리뷰하며, 자동 갭 모드의 수치 변경을 제안할 때 과거 데이터로 검증을 시도합니다. 기회 레이더에서 확인한 1–20 USDT 규모의 DEX 간 왕복 경로는 수수료와 예상 가스비를 차감하면 수익이 나는 경로가 없었습니다. AI는 주문을 확정하거나 거래에 서명·전송할 수 없으며 온체인 컨트랙트가 거래 한도를 강제합니다. 자세한 내용은 README.ko.md를 확인하세요.

## 中文简介

HSKSwap 池价经常比交易所慢几个小时。在 15 天回放里，100 美元 WETH 买单立即兑换的平均成交边际是 −0.68%，Nunchi 择时成交后为 +0.31%。在约六个月（WETH、WBTC）至七个月（WHSK）的回放中，三种资产的买卖两侧均受益于择时，每笔有成交的订单比立即兑换平均多出 0.22–0.37 个百分点的边际。执行层每 10 秒看一次报价，订单生效后自主分笔成交，支持止盈、抄底、移动止损和按目标权重智能调仓。AI 层支持三语对话，每小时复盘，提出自动价差模式的数值调整时先尝试历史回放。机会雷达测过的 1–20 USDT 跨 DEX 往返路线扣除手续费和预计 Gas 后都没有盈利。AI 无权确认订单、签名或发送交易，链上合约强制执行限额。详见 README.zh-CN.md。
````

## 提交前核对

- [ ] GitHub 仓库是公开的，README 里填好了合约地址、验证链接和第一批交易哈希。
- [ ] 视频已上传 YouTube（"公开"或"不公开列出"都行），在无痕窗口里能打开。
- [ ] 演示文稿已导出 PDF，或者分享链接设成了任何人可看。
- [ ] Build 详情中的回放表、口径说明、测试数与最终记录一致，主网部署和交易链接可打开。
- [ ] 四位成员都已在比赛页报名。
- [ ] 最晚**太平洋时间 12/2 18:00** 改完，留两小时余量。
