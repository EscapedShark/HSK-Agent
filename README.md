<img src="docs/brand/nunchi-logo.svg" alt="Nunchi logo" width="96" align="right">

# Nunchi

**HSKSwap prices run hours behind the exchanges. Nunchi times your trades to that lag: it fills your orders when the pool is cheaper than the exchanges, and sells your stop-loss before the pool catches up. Every trade goes through an on-chain contract that enforces hard limits.**

*Nunchi* (눈치) is Korean for knowing the right moment to act.

Built for the HSK Chain Horizon Hackathon (Seoul), Track 1: AI Agent Trading. Pitch deck: `[deck link]` · Demo video: `[video link]`.

> 中文简介：Nunchi（눈치，韩语里"看准时机"的意思）是 HSK Chain 上的 AI 交易 Agent。HSKSwap 主池的价格经常落后于交易所。Nunchi 替你下单，等到池价比交易所划算时再分笔成交；交易所急跌时，它会在池价还没跟上之前替你止损。每笔交易都经过链上合约，受单笔和每日上限、最低回收额、TWAP 价格护栏约束。AI 只能起草订单，必须由你点击确认，它无法签名或发送交易。

---

## The problem: HSKSwap prices lag exchanges

Almost all of HSK Chain's DEX liquidity sits in three HSKSwap V3 pools: WHSK/USDT (about $828k), WBTC/USDT (about $90k) and WETH/USDT (about $83k). These pools trade a few times a day, so their prices drift away from exchange prices.

We sampled the pools every 10 minutes for about 15 days (2,132 samples) and compared them with Binance (WETH, WBTC) and Gate (WHSK):

| Pool | Median gap vs exchange | Share of time gap > 1% | Typical gap when someone finally trades it back |
|---|---|---|---|
| WBTC/USDT | 1.34% | 62% | ~3.5% |
| WETH/USDT | 0.76% | 36% | ~2.4% |
| WHSK/USDT | 0.50% | 8.5% | ~1.9% |

A user who swaps immediately often pays this gap. Waiting a few hours for the pool to be cheaper than the exchange usually removes it, and often turns it into a saving.

## What the agent does

- **Smart execution orders.** "Buy $50 of ETH within 24 hours, paying at most 0.3% over the exchange price." The agent watches the pool and the exchange and fills in clips when the edge is good. Its required edge relaxes as the deadline approaches.
- **Lag-aware stop-loss.** Triggered by the exchange price and executed on the lagging pool. Right after a sharp exchange drop, the pool is typically still about 2% higher, so the stop sells better than one that waits for the pool's own price to fall.
- **Smart DCA.** A daily buy executed at the best moment of the day.
- **Auto-gap mode (optional).** With its own small budget and inventory caps, the agent buys when the pool is cheap and sells when it is rich. It always steps aside while a user order uses that asset.
- **Conversational interface.** An AI chat (OpenAI tool calling) that reads markets, estimates waiting time from data, drafts orders and explains decisions, in English or Chinese, following the user. It cannot confirm, sign or send. The user confirms in the UI.
- **Verifiable scoreboard.** Every fill records its price versus the exchange reference and the APRO oracle at that time. Live fills link to the explorer.
- **Owner panel.** Pause and resume, daily limits, pool caps, deposit and withdraw, each signed by the owner in MetaMask after a review dialog. The dashboard switches between English and Chinese.

## Evidence

Each result is labeled by source: **replay** (historical data through the same decision code), **mainnet live, read-only** (shadow mode: real data, simulated fills), **mainnet live** (real transactions), or **mainnet fork** (local copy of mainnet).

**Smart orders, replay.** Every 4 hours, $100 orders with a 24-hour horizon, all orders forced to complete. "Edge" is the fill price versus the exchange price at fill time, so it is not affected by market direction.

| Asset / side | Agent edge | Immediate swap edge | Improvement |
|---|---|---|---|
| WETH buy | +0.31% | −0.68% | ~+0.99% |
| WETH sell | +0.60% | −0.37% | ~+0.97% |
| WBTC buy | +0.09% | −0.40% | ~+0.49% |
| WBTC sell | +0.09% | −0.60% | ~+0.69% |
| WHSK buy | +0.01% | −0.43% | ~+0.44% |
| WHSK sell | +0.34% | −0.21% | ~+0.55% |

**Lag-aware stop-loss, replay.** Events where the exchange fell more than 1.5% in an hour.

| Asset | Events | Sell on the lagging pool at trigger | Sell after the pool catches up |
|---|---|---|---|
| WETH | 18 | +0.98% | −0.54% |
| WBTC | 13 | +1.25% | −0.32% |

**Auto-gap mode, replay.** $100 budget per asset, 15 days, before about $0.60 of gas:

| | Total P&L | From capturing gaps | From price moves while holding |
|---|---|---|---|
| WETH + WBTC + WHSK | +$17.64 | +$27.80 | −$10.16 |

**Mainnet live, read-only (shadow mode).** Real mainnet prices, simulated fills. First fills: three simulated WBTC buys at +2.33% to +2.44% versus the exchange price. Auto-gap mode (on for WETH and WBTC) bought 80 USDT of WBTC on 2026-11-26 and is still holding it. Marked to the exchange price, the position is up +1.75 USDT: +1.91 from buying below the exchange, −0.16 from price moves since. Nothing has been sold yet, so realized P&L is zero. Running continuously; numbers will be updated.

**Mainnet live.** To be added after deployment: contract address and transaction links.

**Tests.**
- Contract: 34 unit and fuzz tests, plus 8 mainnet-fork tests against real pools and the HSKSwap QuoterV2.
- Engine: 203 offline tests.

**End-to-end rehearsal (mainnet fork).** On a fresh local fork of HSK mainnet (blocks 30,679,016 and 30,687,702), `engine/scripts/anvil-e2e.ps1`:
1. deploys `AgentExecutor` and funds it with 100 USDT;
2. runs the engine in live mode and confirms a 20 USDT WETH buy through the API;
3. the engine sends the transaction (0.011761 WETH received, about 1,700 USDT/ETH);
4. the script checks the receipt, gas, fee, `Executed` event and decision hash against the scoreboard row.

On the second fork the owner panel was then driven in the dashboard. Each step was confirmed on-chain:
- pause, after which the engine refused trades with `CONTRACT_PAUSED`;
- resume;
- deposit of 10 USDT from the owner's wallet;
- withdrawal of 5 USDT back to the owner.

Methodology, sample sizes and caveats: [research/FINDINGS.md](research/FINDINGS.md).

## Architecture

![Architecture](docs/architecture.svg)

The off-chain engine (Node 24 / TypeScript) decides; the on-chain `AgentExecutor` contract enforces; the AI only proposes. Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Safety design

1. **The AI only proposes.** It has no tool to confirm, sign or send, and every number it states must come from a tool result.
2. **The engine validates.** The exchange reference must be fresh and consistent across sources. It also checks for pool price jumps, a daily loss limit, consecutive-failure blocking and a kill switch.
3. **Simulate before sending.** Every transaction is simulated with `eth_call`; failing trades are never sent.
4. **The contract enforces**, and is not upgradeable:
   - whitelisted pools only;
   - per-trade and daily caps;
   - a minimum output;
   - a TWAP deviation guard;
   - pause;
   - funds can only be withdrawn to the owner;
   - no arbitrary calls.
5. **The owner keeps final control.** Pause, limits and withdrawal are signed in MetaMask. A leaked bot key can only trade within the limits and cannot withdraw.

**Finding:** the APRO price feeds on HSK Chain reject reads from contracts that APRO has not allowlisted (`No access`), so the contract's oracle guard is off by default. The engine compares every fill with APRO off-chain instead.

## Contracts

| Network | AgentExecutor | Verified |
|---|---|---|
| HSK Chain mainnet (177) | `[deployed 2026-11-28]` | `[Blockscout link]` |

There is no testnet deployment: HSK testnet has no HSKSwap pools, so every rehearsal runs on a local fork of mainnet instead (see Evidence).

## Run it (Windows PowerShell)

Requirements: Node 24, and Foundry 1.10+ for the contracts.

```powershell
cd engine
npm.cmd install                          # installs viem, the only runtime dependency
node --test "test/**/*.test.ts"          # engine tests, offline
node src/runner/run.ts --mode shadow     # live data, simulated fills; dashboard at http://127.0.0.1:8787/
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\run-forever.ps1   # the same, restarted after crashes, for multi-day runs
node src/replay/run.ts --asset all --side both          # smart-order replay
node src/autogap/replay.ts --asset all                  # auto-gap replay
```

```powershell
cd contracts
forge test --no-match-path "test/fork/*"                # unit tests
$env:HSK_RPC_URL="https://mainnet.hsk.xyz"; forge test --match-path "test/fork/*"   # fork tests
```

Live trading, key generation and deployment runbooks: `engine/README.md` and `contracts/README.md`.

## Limitations

- Replays assume our own fills do not move later pool prices. They exclude gas and use 10-minute samples. Stop-loss event counts are small.
- Edges depend on other bots leaving gaps open. If competition tightens, savings shrink, though the agent should still do no worse than an immediate swap.
- Pool depth is modest (about $40k per side for WETH and WBTC), so clips are kept to $50–100.
- The TWAP guard rejects trades while a pool sits more than 300 ticks (about 3%) from its 10-minute average. Right after someone else moves a pool that far, the agent waits a few minutes, including a stop-loss. These rejections happen in simulation, so they cost no gas and do not count as failures.

## Roadmap

- Execution layer for other agents: an API/MCP so any trading agent can route orders through us.
- Internal crossing between auto-gap inventory and user orders.
- Hedged gap capture.
- APRO allowlisting to enable the on-chain oracle guard.
- More assets.
- Multi-user vaults.

## Team

TBD
