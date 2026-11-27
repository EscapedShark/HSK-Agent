# DoraHacks 提交材料（可直接复制）

比赛页：`https://dorahacks.io/hackathon/hskchainseoul`。截止时间：**太平洋时间 12/2 20:00**（韩国时间 12/3 13:00），到点系统自动关闭，迟交一律不收。

## 先建 Build，并把队友加进来

DoraHacks 的队伍挂在 Build 上，"Join a Team" 页只能发消息，不能直接加入。所以由一个人（建议是你）创建 Build，再邀请其他人。

1. 比赛页点 **Submit Build** → **Create new Build →**。
2. 填下面的字段。头像旁边的 **+** 用来邀请队友：按 handle、昵称或邮箱搜索。例如 yigel124 的 handle 是 `u_861e7dd4a18ddb`。**Build 创建后邀请才会发出**，对方在通知里接受。
3. 回到 Build Submission：选这个 Build，Track 选 **AI Agent Trading**，Looking for teammates 选 No，勾选同意条款，点 **Submit for Review**。
4. 截止前可以随时修改 Build 内容。所以可以先提交一版，周二再补视频和主网链接。

## 字段

**Name**
HSK Smart Execution Agent

**Brief description**（一句话）
An AI trading agent that turns HSKSwap’s price lag into better fills, inside hard on-chain limits.

**Tags**
AI Agent, Trading, DeFi, HSK Chain, HSKSwap, Smart Contract

**Track**
Track 1: AI Agent Trading

**Links**
- GitHub Repo: `[github.com/…]`
- Video: `[YouTube 链接]`
- Website: 不填，或者填合约在 Blockscout 上的页面 `https://hsk.blockscout.com/address/[合约地址]`
- Other: 演示文稿的 PDF 或分享链接

**Introduce your team**
`[名字 · 角色]`，例如：`[A] engine and contract · [B] research and strategy · [C] funding and ops · [D] frontend`

**Contact Info**：只有主办方能看到。填一个邮箱或 Telegram。

## Build 详情（Markdown，粘贴到右侧编辑器）

```markdown
## The problem
HSKSwap’s three main pools (WHSK, WBTC, WETH against USDT) trade a few times a day, so their prices lag the exchanges. Over ~15 days of 10-minute samples, the WBTC pool was more than 1% away from Binance 62% of the time (WETH 36%, WHSK 8.5%). A user who swaps at the wrong moment pays that gap.

## What we built
An AI trading agent whose edge is execution quality:
- **Smart orders**: “buy $50 of ETH within 24 h, at most 0.3% over the exchange”. The agent fills in clips when the pool is cheaper than the exchange; its required edge relaxes toward the deadline.
- **Lag-aware stop-loss**: triggered by the exchange price, executed on the lagging pool before it catches up.
- **Smart DCA** and an optional **auto-gap mode** that trades its own small budget on pool-vs-exchange gaps.
- **AI chat** (OpenAI tool calling): reads markets, drafts orders, estimates the wait from data. It cannot confirm, sign or send. The user confirms in the UI.
- **Verifiable scoreboard**: every fill shows its price versus the exchange reference and the APRO oracle; live fills link to the explorer.

## Evidence (labelled by type)
- **Replay** (same decision code as live, 15 days): the agent beats an immediate swap on every asset and side, by about 0.4% to 1.0% per order. The lag-aware stop-loss gained +0.98% (WETH, 18 events) and +1.25% (WBTC, 13 events) against waiting for the pool to catch up.
- **Mainnet, read-only (shadow mode)**: live prices, simulated fills. First WBTC fills at +2.33% to +2.44% vs the exchange.
- **Mainnet fork**: full rehearsal of deploy → fund → live-mode trade; receipt, gas, event and decision hash match the scoreboard. The owner panel (pause, resume, deposit, withdraw) was exercised end to end.
- **Mainnet live**: contract `[0x…]` (verified), first trades `[tx links]`.
- Tests: 34 unit/fuzz + 8 mainnet-fork contract tests; 198 engine tests.

## Safety
The AI proposes, the engine validates and simulates every trade, and a non-upgradeable `AgentExecutor` contract enforces whitelisted pools, per-trade and daily caps, a minimum output and a TWAP guard. The owner pauses, changes limits and withdraws in MetaMask; a leaked bot key cannot withdraw.
Finding: HSK Chain’s APRO feeds reject reads from contracts APRO has not allowlisted (“No access”), so the on-chain oracle guard is off by default and the engine compares every fill with APRO off-chain.

## Built with
HSK Chain mainnet, HSKSwap V3 pools and QuoterV2, APRO price feeds, Solidity 0.8.26 + Foundry, Node 24 / TypeScript, viem, OpenAI.

## What’s next
An execution API / MCP server that other agents can route orders through; internal crossing between auto-gap inventory and user orders; hedged gap capture; APRO allowlisting; more assets; multi-user vaults.
```

## 提交前核对

- [ ] GitHub 仓库已公开，README 里填好合约地址、验证链接、第一批交易哈希、团队。
- [ ] 视频已上传到 YouTube（公开或"不公开列出"均可），链接能在无痕窗口里打开。
- [ ] 演示文稿已导出为 PDF，或者分享链接已设为任何人可看。
- [ ] Build 里的队友都已接受邀请。
- [ ] 最晚 **太平洋时间 12/2 18:00** 提交，留出两小时余量。
