# DoraHacks 提交材料：Nunchi（可直接复制）

比赛页：`https://dorahacks.io/hackathon/hskchainseoul`。截止时间：**太平洋时间 12/2 20:00**（韩国时间 12/3 13:00）。到点系统自动关闭，迟交一律不收。

## 分两步

1. **建 Build**：比赛页点 **Submit Build** → **Create new Build**，按下面逐项填写，最后点右上角 **Create**。Build 建好以后可以随时修改，所以现在先建，视频和合约地址以后再补。
2. **提交**：回到比赛页点 **Submit Build**，选 Nunchi：
   - Track 选 **AI Agent Trading**；
   - Looking for teammates 选 No；
   - 勾选同意条款，点 **Submit for Review**。

## 左栏，从上到下

| 位置 | 填什么 |
|---|---|
| Logo | 点 **Upload Logo**，选 `docs/brand/nunchi-logo.png` |
| Name | `Nunchi` |
| Brief description | `HSKSwap runs hours behind the exchanges. Nunchi times your trades to that lag, and sells your stop-loss before the pool catches up.` |
| Tags | `AI Agent`、`Trading`、`Execution`、`Stop-loss`、`HSKSwap`、`HSK Chain` |
| Team Info | 邀请队友，并给每个人写一句具体分工（见下方） |
| 网址栏（https://your-project.com） | 先空着。周六部署后填合约的 Blockscout 页面：`https://hsk.blockscout.com/address/<合约地址>` |
| + GitHub Repo | `https://github.com/WaydeWan/HSK-Agent`（仓库改名后换成新地址） |
| + Video | 视频录好后填 YouTube 链接 |
| + Website | 不填 |
| + X、+ LinkedIn | 不填。以后有项目的 X 账号再补 |
| + Other | 演示文稿的分享链接或 PDF |
| Contact Info | 你的邮箱或 Telegram。只有主办方能看到 |

**Team Info**
- 邀请队友：按 handle、昵称或邮箱搜索。例如 yigel124 的 handle 是 `u_861e7dd4a18ddb`。Build 建好后邀请才会发出，对方要在通知里点接受。
- 每个人写清楚**具体做了什么**，不要只写 developer。格式参考：
  - `Wayde — trading engine, smart contract and the 15-day HSKSwap lag study`
  - `[名字] — [具体负责的部分]`

## 右栏：Build 详情（整段复制到编辑器）

```markdown
## Nunchi (눈치)
In Korean, *nunchi* is knowing the right moment to act. On HSK Chain that moment can be measured: **HSKSwap prices run hours behind the exchanges.** Nunchi times your trades to that lag.

## The problem: HSKSwap lags the exchanges
Almost all DEX liquidity on HSK Chain sits in three HSKSwap pools (WHSK, WBTC and WETH against USDT), and they trade only a few times a day. We sampled them every 10 minutes for 15 days (2,132 samples):
- the WBTC pool was more than 1% away from Binance **62% of the time** (WETH 36%, WHSK 8.5%);
- other traders closed the gap only once it reached about 3.5% (WBTC) and 2.4% (WETH).

Whoever swaps at the wrong moment pays that gap.

## What Nunchi does
The exchange moves first; HSKSwap follows hours later. Nunchi trades in between.
- **Smart orders.** "Buy $50 of ETH within 24 hours, at most 0.3% over the exchange." Nunchi waits until the pool is cheaper than the exchange, then fills in clips. Its required edge relaxes as the deadline nears.
- **Lag-aware stop-loss.** Triggered by the exchange price, sold into the lagging pool before it catches up.
- **Smart DCA**, and an optional **auto-gap mode** that trades its own small budget on pool-versus-exchange gaps.
- **Chat in English or Chinese** (OpenAI tool calling). It reads markets, estimates from data how long a target price takes, and drafts orders. It cannot confirm, sign or send: you confirm in the dashboard.
- **Verifiable scoreboard.** Every fill shows its price against the exchange and the APRO oracle; live fills link to the explorer.

## Evidence, labelled by type
- **Replay** (same decision code as live, 15 days): Nunchi beat an immediate swap on every asset and side, by about 0.4% to 1.0% per order. The stop-loss gained +0.98% (WETH, 18 events) and +1.25% (WBTC, 13 events) over waiting for the pool to catch up.
- **Mainnet, read-only (shadow mode)**: live prices, simulated fills. First WBTC fills at +2.33% to +2.44% against the exchange.
- **Mainnet fork**: deploy, fund and trade in live mode; receipt, gas, event and decision hash match the scoreboard. The owner panel (pause, resume, deposit, withdraw) was exercised end to end.
- **Mainnet live**: contract `[0x…]` (verified), first trades `[tx links]`.
- **Tests**: 34 unit and fuzz plus 8 mainnet-fork contract tests; 203 engine tests.

## Safety
The AI proposes, the engine validates and simulates every trade, and a non-upgradeable `AgentExecutor` contract enforces whitelisted pools, per-trade and daily caps, a minimum output and a TWAP guard. The owner pauses, changes limits and withdraws in MetaMask; a leaked bot key cannot withdraw.

Finding: HSK Chain's APRO feeds reject reads from contracts APRO has not allowlisted ("No access"), so the on-chain oracle guard is off by default and the engine compares every fill with APRO off-chain.

## Built with
HSK Chain mainnet, HSKSwap V3 pools and QuoterV2, APRO price feeds, Solidity 0.8.26 and Foundry, Node 24 and TypeScript, viem, OpenAI.

## What's next
An execution API and MCP server that other agents can route orders through; internal crossing between auto-gap inventory and user orders; hedged gap capture; APRO allowlisting; more assets; multi-user vaults.
```

## 提交前核对

- [ ] GitHub 仓库是公开的，README 里填好了合约地址、验证链接、第一批交易哈希和团队。
- [ ] 视频已上传 YouTube（"公开"或"不公开列出"都行），在无痕窗口里能打开。
- [ ] 演示文稿已导出 PDF，或者分享链接设成了任何人可看。
- [ ] Build 详情里的 `[0x…]` 和 `[tx links]` 换成了真实链接。
- [ ] 队友都已接受邀请。
- [ ] 最晚**太平洋时间 12/2 18:00** 提交，留两小时余量。
