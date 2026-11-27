# Nunchi 演示视频脚本（4 分钟）

画面用英文，操作说明用中文。先给观众看同一资产的两个价格，再用 WETH 买单解释等待如何改善成交边际。旁白约 500 词，每分钟约 125 词。

## 录制前准备

- 用英文影子模式面板录行情和下单。保留 **Shadow mode (live data, simulated fills)** 标识。提前完成一次雷达扫描和一次 AI 复盘，分别录下聊天回复，剪掉等待生成的时间。
- 打开 [README 的历史回放表](../README.md#evidence)，备好 2026-11-27 的雷达读数和主网分叉的演练记录。给回放、主网只读、主网分叉分别加英文字幕。已有真实主网交易时才使用其 Blockscout 页面。
- 可用 [英文演示文稿](https://claude.ai/artifact/L9447yLTsaF6MiF8f5YKwD) 作封面和尾页。用 OBS 或 Windows 录屏，分辨率 1920×1080，关闭通知，保持钱包密钥和 API 密钥在画面外。

## 分镜与旁白

### 1. 交易所先动，池子后动（0:00–0:24）

先给 WBTC 行情卡片上的 **Pool price** 和 **Exchange reference** 同一个特写，再拉到 24 小时价差图。叠上研究日期与取样频率，区分屏幕行情和历史统计。

> These are two prices for the same asset. Exchanges can move for hours before the HSKSwap pool catches up. In our fifteen-day study, the WBTC pool was more than one percent away from Binance in 62 percent of ten-minute samples. Nunchi uses that lag to time a trade.

### 2. 等待改善了多少成交边际（0:24–0:50）

切至 README 的 WETH 买单行。字幕用 **15-day intensive study (2026-11-11 → 2026-11-26, 10-minute samples) · Replay, before gas**。依次圈出立即买入的 −0.68%、智能执行的 +0.31%。最后切到扩展回放的改善幅度列，字幕标出 **Six to seven months · +0.22 to +0.37 percentage points per filled order**。

> In our fifteen-day replay, swapping a hundred dollars immediately bought 0.68 percent less WETH than the exchange benchmark on average. Waiting bought 0.31 percent more. Over six to seven months, timing beat immediate swaps on average for every asset, on both buys and sells.

### 3. 让移动止损盯住交易所（0:50–1:24）

在影子模式 **Chat** 输入 `Draft a 5% trailing stop to sell 50 USDT worth of WETH.` 核对草稿，点 **Confirm**，切到 **Orders**，指向最高交易所参考价对应的跟随触发价和最近决策。保留当时实际的等待或执行状态。

> One agent does this in two layers. Every ten seconds the execution layer checks three pools and four exchanges per asset, alongside the latest APRO reading. The AI layer turns my request into this trailing stop. Once I confirm, the trigger tracks five percent below the highest exchange price seen. If the exchange falls through it, the engine tries to sell into the lagging pool. It checks the quote and risk limits on its own.

### 4. 在聊天里智能调仓（1:24–1:51）

输入 `In shadow mode I hold 100 USDT and 0.5 WETH. Draft a rebalance to 50% USDT and 50% WBTC over 24 hours.` 在 **Rebalance plan** 依次指向持仓来源、卖出 WETH、买入 WBTC。转到 **Pending drafts** 展示两笔草稿。

> Here I want half in cash and half in wrapped Bitcoin. In shadow mode I supply my holdings. In live mode Nunchi reads the contract balances. It lists the WETH sale first, then the WBTC buy. Once confirmed, each leg is a smart order that can fill in clips as its price threshold relaxes toward the deadline.

### 5. 机会雷达检查其他交易场所（1:51–2:20）

展示 **Opportunity radar** 的 **Executable** 行，指一下主池边际的计价说明。切到标有 **2026-11-27 · Mainnet live, read-only** 的扫描结果，展开按深度排列的池子，再指向四个场所及扣除 Gas 后的最佳往返路径。若录制当天读数已变，历史数字配当日记录画面。

> Could another venue do better? The radar ranks executable main-pool quotes and checks WHSK on four venues. On November 27 it found eighteen HSKSwap pools, only three with substantial depth. At the tested sizes from one to twenty USDT, no cross-DEX round trip covered fees and gas. These routes are watch-only. The contract trades one approved HSKSwap pool per call.

### 6. 先看回测，再决定是否改参数（2:20–2:48）

在 **Chat** 输入 `Backtest a 30-minute WBTC auto-gap cooldown against my current settings and propose that change.` 先确认当前值与拟议值不同。放大建议卡，依次指向两组盈亏、卖出次数和 **Apply**。读数按实际回测展示，不为镜头预设改善。

> Should the agent wait longer between WBTC trades? Before I apply this change, it replays both cooldown settings through the same auto-gap decision code. Here are the two profit and loss totals before gas, and the sell count under each setting. I can see whether waiting longer helped in this history before changing how the agent trades.

### 7. 复盘与有界自动调参（2:48–3:20）

切到 **AI review**：风险等级、观察，再到本次建议或 **No change suggested**。展示输入哈希；切换中文、한국어，再切回英文。指向默认关闭的 **Autopilot within limits**。

> Every hour the AI reviews positions, decisions and market conditions. Sharp moves, large gaps, new fills or a position held for a day can also trigger a review. Here is the same assessment in English, Chinese and Korean. Each review logs a hash of its input. Optional autopilot stays within fixed ranges. A replay loss of more than half a USDT relative to the current settings blocks a change.

### 8. 到哪里核对成交与权限（3:20–4:00）

在 **Auto-gap** 卡片指向等待原因、按池价立即卖出的估值，然后切至 **Fill scoreboard**，指向 **Simulated**、相对交易所边际和 APRO 列。切到有 **Mainnet fork** 字幕的 20 USDT 买入演练记录，看回执与记分牌的核对结果。结尾停在 **Owner panel** 的限额和暂停操作。

> Auto-gap has its own budget. Its card tells me why it is waiting and the estimated profit or loss if it sold into the pool now. The scoreboard compares each fill with the exchange and APRO. These shadow fills are simulated. On a mainnet fork we checked a twenty-USDT WETH buy against its receipt. Live fills link to Blockscout. The AI cannot confirm, sign or send. The engine simulates before sending. The contract enforces caps, minimum output and a TWAP guard. The owner signs limit changes in MetaMask.

## 上传

- 上传 YouTube，可见性选“公开”或“不公开列出”。标题可用 `Nunchi trades the lag on HSKSwap | HSK Chain Horizon Hackathon Seoul, Track 1`。
- 校对英文字幕的资产名、正负号和小数。将视频链接填入 [DoraHacks 提交文案](SUBMISSION.md)、README 和演示文稿。
