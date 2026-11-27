# 演示视频脚本（定稿草案）

**目标**：3 分 30 秒左右的英文视频。评委来自各国，网页用右上角的 **EN** 切成英文。旁白约 470 词，按每分钟 140 词的语速正好。

**演示文稿**（10 页，英文）：https://claude.ai/artifact/L9447yLTsaF6MiF8f5YKwD
- 方括号里的占位要在上线后填好：团队名、GitHub、视频、合约地址、交易链接。
- 打开链接后，右上角可以导出 PDF 或 PowerPoint。

## 录制前准备

- [ ] 主网合约已部署并验证，记分牌上至少有 1–3 笔主网成交（带 Blockscout 链接）。
- [ ] 引擎在跑：实盘一个窗口、影子模式一个窗口（见 `docs/LAUNCH_CHECKLIST.md` 第 11 步）。
- [ ] 网页切到英文（右上角 EN）。浏览器只开需要的标签页，隐藏书签栏，打开 Windows 的"专注助手"，避免弹出通知。
- [ ] MetaMask 切到所有者账户和 HSKChain 网络。**录屏时不要打开任何显示助记词或私钥的页面。**
- [ ] 录屏工具：Windows 自带的 Xbox Game Bar（`Win + Alt + R` 开始/停止录制当前窗口），或者 OBS。分辨率 1920×1080。
- [ ] 旁白可以边录边说，也可以先录画面、再用手机或 Audacity 单独录音后合成。

## 分镜与旁白

把旁白里的实时数字换成录制当天屏幕上的数字。

### 1. 开场（0:00–0:20）· 画面：实时行情卡片

> This is Nunchi, an AI trading agent on HSK Chain. Nunchi is Korean for knowing the right moment to act, and on HSK Chain that moment can be measured: HSKSwap’s main pools lag the big exchanges. Right now the WBTC pool is about **[2.6]** percent cheaper than Binance, and over fifteen days it was more than one percent off sixty-two percent of the time.

### 2. 问题与思路（0:20–0:45）· 画面：24 小时偏离曲线，然后架构图 `docs/architecture.svg`

> Most people swap at whatever price the pool shows. Our agent turns that lag into better execution. It waits for the moments when the pool is on your side of the exchange price, and after a crash it sells into the pool before the pool catches up. An off-chain engine decides, an on-chain contract enforces hard limits, and the AI only proposes.

### 3. 对话下单（0:45–1:40）· 画面：Chat 面板

在对话框输入：`Buy 50 USDT of ETH within 24 hours, paying at most 0.3% over the exchange.` 等回复和订单卡片出来，点 **Confirm**，然后切到 Orders 面板看进度和"最近决策"。

> I just tell the agent what I want. It drafts the order and, from real market data, estimates how likely it is to fill and how long that usually takes. Nothing happens until I click Confirm: the AI has no tool to confirm, sign or send anything. Now the engine checks the pool and the exchange every few seconds, and records why it waits or trades.

### 4. 成交记分牌（1:40–2:10）· 画面：Fill scoreboard，点开一笔主网成交的 Blockscout 链接

> Every fill lands on a scoreboard, with its price compared with the exchange and with the APRO oracle at that moment. Live fills link straight to the HSK Chain explorer, so anyone can check them.

### 5. 回放结果（2:10–2:40）· 画面：演示文稿第 6 页（回放表）

> To know whether this beats swapping right away, we replayed fifteen days through exactly the code that runs live. The agent did better on every asset and in both directions, by roughly half a percent to one percent per order. And after sharp drops, selling into the lagging pool beat waiting by more than one percent.

### 6. 安全与所有者控制（2:40–3:10）· 画面：Owner panel

依次：点 **Connect MetaMask** → **Pause trading** → 核对对话框 → MetaMask 确认 → 状态变成 Paused → 订单的决策显示 `CONTRACT_PAUSED` → **Resume trading**。最后切到 Blockscout 上已验证的合约页面。

> Safety is layered. The contract is not upgradeable. It only trades whitelisted pools, within per-trade and daily caps, with a minimum output and a TWAP price guard. As the owner I can pause, change limits or withdraw from MetaMask, and funds can only go back to the owner. Even a leaked bot key cannot take them.

### 7. 自动价差（3:10–3:30）· 画面：Auto-gap 面板

> Optionally, auto-gap mode trades its own small budget: it buys when the pool is cheap and sells when it is rich. We split its profit into gap capture and price drift, so you can see what is skill and what is market.

### 8. 收尾（3:30–3:45）· 画面：演示文稿最后一页

> Next, we want to open this execution layer to other agents through an API and an MCP server. Better fills, verifiable on-chain. Thank you.

## 上传

- YouTube，可见性选"公开"或"不公开列出"。标题：`Nunchi: an AI agent that trades HSKSwap's lag — HSK Chain Horizon Hackathon Seoul (Track 1)`。
- 字幕：YouTube 会自动生成英文字幕，检查一遍即可。需要中文字幕时，把上面的旁白翻译后上传。
- 把链接填进 DoraHacks 的 Build（见 `docs/SUBMISSION.md`）、README 和演示文稿第 1 页、第 10 页。
