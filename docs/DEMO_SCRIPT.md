# Nunchi 演示视频脚本（约 3 分 30 秒）

画面用英文，操作说明用中文。全片只讲一件事：同一个资产有两个价格，Nunchi 在这个差里成交，而且谁都能核对。旁白约 430 词，每分钟约 125 词。

## 和上一版的区别

- 上一版分八段，每段讲一个功能。这一版以一笔真实成交为主线，其他功能出现在这笔成交的前后。
- 开头和结尾用公开证据页（`site/`）。它在观众自己的浏览器里从链上重算，评委可以照着打开。
- 调仓、定投、机会雷达不再单独成段，只在片尾字幕里列出。

## 录制前准备

- 主网合约已部署并存入 USDT，引擎以实盘模式运行。公开证据页的 `CONFIG.executor` 已填好，页面能公开访问。
- 第 3 段的成交没法排练。合约里只有 USDT 时只能买，所以要等某个池子比交易所便宜约 1% 以上，WBTC 池最常见。提前下好订单，先录等待状态，成交后补录后半段。
- **没有主网合约时**：第 3 段改在影子模式下录，保留 **Shadow mode (live data, simulated fills)** 标识，旁白里的 "the fill" 改成 "the simulated fill"。这一段停在影子记分牌上，删掉打开 Blockscout 和回到公开证据页的镜头，也删掉旁白的最后三句：影子成交不上链，公开页找不到它。主网分叉的演练记录另起一个镜头，字幕标 **Mainnet fork**。第 6 段的暂停和恢复改在主网分叉上录，字幕同样标 **Mainnet fork**，合约页换成仓库里的合约源码。
- 提前完成一次 AI 复盘。旁白中方括号里的数字按录制时的实际读数念，正负都照实。
- 用 OBS 或系统录屏，分辨率 1920×1080，关闭通知，钱包密钥和 API 密钥不入画。

## 分镜与旁白

### 1. 同一个资产，两个价格（0:00–0:25）

打开公开证据页，停在三张卡片上。特写偏离最大的一张：偏离百分比、池价、交易所价、**Last pool trade**。

> These are two prices for the same asset, right now. One is the HSKSwap pool. The other is the exchange. This page runs in your browser and reads the chain by itself, so you can open it and check. The pool last traded [N] hours ago, and the two prices are [X] percent apart.

### 2. 这不是偶然（0:25–0:50）

下拉到七天走势图，鼠标沿曲线移动，让读数框停在两三处。切到 README 的扩展回放表，圈出 **Improvement** 一列。字幕：**Replay · six to seven months · before gas**。

> It is not a one-off. In the last seven days this pool was more than one percent away from the exchange at [N] percent of the fifteen-minute closes. We replayed six to seven months of history. An order that waits for the pool beat an immediate swap by 0.22 to 0.37 percentage points on average, on every asset, buying and selling.

### 3. 一笔真实成交（0:50–1:50）

切到仪表盘 **Chat**，输入 `Buy 40 USDT of WBTC within 24 hours.`，资产和方向按当时的偏离调整。草稿卡片出现后，指向等待时间的估计，点 **Confirm**。切到 **Orders**，指向 **Next step**。成交后切到 **Fill scoreboard**，指向 **Edge vs. exchange**，点开 Blockscout 上的交易。最后回到公开证据页的 **Nunchi’s fills on mainnet**，指向同一笔成交。

> I ask for a buy in plain words. The AI drafts the order and tells me how long orders like this have usually waited. I confirm once. From here the engine works alone. Every ten seconds it compares the pool quote with several exchanges, and it trades only when the price is good enough. Here is the fill: [X] basis points against the exchange at that moment. This is the transaction on the block explorer. And this is the public page again. It found the same fill on chain and measured it by itself.

### 4. 行情反转时（1:50–2:20）

回到 **Chat**，输入 `Draft a 5% trailing stop to sell 30 USDT worth of WBTC.`，资产与刚买入的一致，数量不超过刚买入的。确认后在 **Orders** 指向跟随的触发价。念到回放数字时叠上字幕：**Replay · quotes after a 1.5% drop in an hour · 42 to 84 events per asset**。

> A stop works the same way. It watches the exchange, not the pool. When the exchange falls through the stop, the pool is usually still at the old price, so Nunchi tries to sell there first. In the replay, after the exchange fell one and a half percent within an hour, a sale quoted on the lagging pool beat waiting for the pool by 0.6 to 0.7 percentage points. Those are quotes, not simulated stop orders.

### 5. 用对话调整，先看回测（2:20–2:50）

输入 `What are my positions and P&L?`，停一秒让回复出现。再输入 `Backtest a 30-minute WBTC auto-gap cooldown against my current settings and propose that change.`，放大建议卡上的两组盈亏和 **Apply**。切到 **AI review**，指向风险等级和输入哈希。

> I can ask for positions and profit in English, Chinese or Korean. When I ask it to trade less often, the agent first replays both settings on history and shows me the two results before I apply anything. Every hour it also reviews the market by itself and logs what it saw.

### 6. 谁能动钱（2:50–3:20）

切到 **Owner panel**，点 **Pause trading**，核对后在钱包里确认。交易确认后，**On-chain trading status** 由 **Active** 变为 **Paused**。再点 **Resume trading**，状态回到 **Active**。打开 Blockscout 上已验证的合约页，停在 **Contract** 标签。

暂停期间可以加一个 **Orders** 的镜头：引擎下一次轮询后，一张等待中的订单的 **Next step** 显示 **Contract paused**。订单要走到向池子询价这一步才会显示这一行：不带条件（或条件已触发）、还没成交完、参考价可靠。第 3 段的买单一旦全部成交就不再评估，第 4 段的止损单在触发前只显示等待触发价。所以要录这个镜头，就在暂停前另下一张小额的 WETH 或 WBTC 买单，选当时池价不便宜的那个，免得它先成交。

> The AI cannot confirm an order, sign or send. The engine’s key can trade three pools only, inside per-trade and daily caps, and it cannot withdraw. Those limits live in this verified contract. Either key can pause it. Only the owner’s wallet can resume it or change the limits.

### 7. 收尾（3:20–3:35）

回到公开证据页顶部。叠上页面网址、GitHub 地址和合约地址，下方一行小字列出片中没有展开的功能：take-profit, buy-the-dip, smart DCA, rebalancing, opportunity radar, MCP server。

> We also tested resting orders in the pool. Small orders did worse than with plain waiting, so we left them out. That test, the data and every other test are in the repository. Nunchi means knowing when to act. Open the page and check.

## 上传

- 上传 YouTube，可见性选“公开”或“不公开列出”。标题可用 `Nunchi trades the lag on HSKSwap | HSK Chain Horizon Hackathon Seoul, Track 1`。
- 校对英文字幕的资产名、正负号和小数。将视频链接填入 [DoraHacks 提交文案](SUBMISSION.md)、README 和演示文稿。
