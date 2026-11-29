# HSK market monitor

The monitor reads WHSK/USDT, WETH/USDT and WBTC/USDT on HSK Chain mainnet. It uses Node 24's built-in TypeScript support and has zero npm dependencies. The RPC client allows `eth_blockNumber` and `eth_call`. All pool, quote and scheduled oracle calls in a tick use the same block.

## Run in PowerShell

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
node --version
node src/monitor.ts --once
node src/monitor.ts
```

`--once` appends one tick and prints its three records as a JSON array. The continuous command starts immediately, then aims for one tick every five seconds. A slow tick finishes before the next starts. Keep it running in its own PowerShell window and run summaries from a second window. Press Ctrl+C to cancel in-flight requests and exit. Restarting appends to the existing daily log.

Log volume: each tick writes three records of about 2 KB each. At the default 5-second cadence that is about 100 MB per day. For a week-long evidence run, `--interval 10` (about 50 MB per day) is enough. Prevent the computer from sleeping while it runs, or the gaps will show up as missing samples.

```powershell
node src/monitor.ts --interval 10 --out '.\data\monitor-10s'
node src/summary.ts
node src/summary.ts --days 7 --dir '.\data\monitor-10s' --json
node --test "test/**/*.test.ts"
```

`--interval` accepts positive seconds with up to three decimal places. A relative `--out` or `--dir` is resolved against the current working directory. Monitor output must stay under `engine/` and outside `test/fixtures/`. The default is `engine/data/monitor/`. Both commands resolve the default independently of the working directory.

The same entry points are available as `npm.cmd run monitor`, `npm.cmd run monitor:once`, `npm.cmd run summary`, and `npm.cmd test` in PowerShell. No install or build is needed. The tests replay the recorded chain and ticker fixtures and use synthetic samples for aggregation.

## What the monitor collects

Each tick reads the block number and polls all configured exchange endpoints in parallel. The chain then reads pool state and obtains exact QuoterV2 amounts using `eth_call`. The default buy spends 100 USDT. The sell input is the greatest whole number of asset base units whose value at the pool mid is at most 100 USDT. Set `MONITOR_CONFIG.orderSizesUsdt` in `src/config.ts` to `[100, 500]` to add a 500-USDT tier. APRO is polled on the first tick with an available block. Each subsequent poll runs on the first tick with a block at least 60 seconds after the preceding attempt.

Each exchange endpoint has a three-second timeout and a separate retry schedule. Failures start a five-second backoff that doubles up to 60 seconds and resets on success. For the reference, the monitor takes the median of at least two distinct exchange mids received in the preceding 15 seconds, including the boundary. A cached ticker can qualify during a poll failure or backoff. An exchange whose latest quote has a bid-ask spread wider than 100 bps of its mid is left out of the median, the disagreement check and the count of sources, so a wide quote cannot move the reference or trip the disagreement check. At least two other exchanges must still qualify. `REFERENCE_CONFIG.maxQuoteSpreadBps` sets that limit. Disagreement is `(highest - lowest) / median × 10,000` and is flagged above 40 bps. Coinbase quotes stay visible as USD. Setting `REFERENCE_CONFIG.includeUsd` to `true` includes USD mids directly at assumed USD/USDT parity. Oracle prices are logged for comparison. The reference uses exchange mids only.

## JSONL fields

Each UTC date has a `YYYY-MM-DD.jsonl` file with one JSON object per asset per tick. A `null` measurement means the inputs for that value were unavailable or unusable. Decimal strings preserve on-chain integers exactly.

| Field | Meaning |
| --- | --- |
| `timestamp` | Tick completion time in ISO 8601 UTC. |
| `intervalMs` | Configured tick cadence in milliseconds. |
| `asset`, `pool` | Wrapped asset symbol and HSKSwap pool address. |
| `block` | Hex block number used for this tick's chain calls, or `null` if the block lookup failed. |
| `sqrtPriceX96`, `poolTick`, `liquidity` | Raw pool square-root price, signed tick and active liquidity, as decimal strings. |
| `poolMid`, `refMid` | Pool mid in USDT per asset and exchange reference mid. The compact terminal status appends `?` to an unreliable reference. |
| `disagreementBps` | Eligible exchange mid dispersion around the reference median in basis points. |
| `gapBps` | `(poolMid / refMid - 1) × 10,000`. A positive gap means the pool mid is higher than the reference. |
| `quotes[].sizeUsdt` | Target buy and sell notional in USDT. |
| `quotes[].buy`, `quotes[].sell` | QuoterV2 results for each direction, or `null` if unavailable. |
| `quotes[].buyEdgeBps` | `(refMid / buy.effectivePrice - 1) × 10,000`. A positive buy edge means buying in the pool is cheaper than the reference. |
| `quotes[].sellEdgeBps` | `(sell.effectivePrice / refMid - 1) × 10,000`. A positive sell edge means selling in the pool pays more than the reference. |
| `oracle`, `usdtOracle` | Latest successful APRO readings for the asset/USD and USDT/USD feeds. Readings are cached between polls and after failed refreshes. |
| `oracleDeviationBps` | `((oracle.priceUsd / usdtOracle.priceUsd) / refMid - 1) × 10,000`, available with positive prices from both feeds and a reference. Read the feed ages alongside this diagnostic. |
| `sources[]` | One entry per configured exchange endpoint for the asset. |
| `flags.noReference` | Fewer than two exchanges qualified for the reference. |
| `flags.unreliableReference` | The available reference exceeded the disagreement threshold. The mid, gap and edges remain recorded when computable. |
| `flags.rpcError`, `rpcErrors[]` | Whether a relevant chain read or decode failed on this tick, and the associated messages. Individual successful reads are preserved. |
| `flags.sourceErrors[]` | `source`, `symbol`, `status` and `error` for endpoints in failure or backoff on this tick. |

Each buy or sell quote contains the following fields.

| Field | Meaning |
| --- | --- |
| `amountInRaw`, `amountOutRaw` | Exact inputs and outputs in token base units. Buy units are USDT in and asset out. Sell units are asset in and USDT out. |
| `sqrtPriceX96After` | QuoterV2 square-root price after the simulated swap. |
| `initializedTicksCrossed` | Initialized ticks crossed by the quote. |
| `gasEstimate` | QuoterV2 gas estimate in gas units. |
| `effectivePrice` | USDT paid or received per whole asset unit, using the exact amounts. |

Each oracle object contains the following fields.

| Field | Meaning |
| --- | --- |
| `feed`, `block` | APRO pair name and block of the successful read. The block may precede the current tick. |
| `priceUsd`, `answerRaw`, `decimals` | Scaled USD price, signed oracle integer and feed precision. |
| `updatedAt`, `ageSeconds` | Feed update time as Unix seconds and elapsed whole seconds at tick completion. Age grows on every tick and is floored at zero for future timestamps. |

Each source object contains the following fields.

| Field | Meaning |
| --- | --- |
| `source`, `symbol`, `quote` | Exchange, exchange instrument, and currency (`USD` or `USDT`). |
| `bid`, `ask`, `mid` | Latest successful best bid, best ask and arithmetic mid, in the indicated currency. |
| `fetchedAtMs` | Local Unix millisecond time of the last successful fetch and parse. |
| `status`, `error` | `ok` for a successful poll, `error` for a failed attempt, or `backoff` when an attempt was deferred. The associated error is `null` on success. |

## Read the summary

The default table shows one column per asset. `--days N` selects the current UTC date and the preceding `N - 1` UTC dates. Omitting it reads all dated logs in the directory. `--json` emits `files`, `skippedLines`, `edgeSizeUsdt` and `assets`, with shares on a 0–1 scale. Unavailable statistics are `null` in JSON. Invalid nonblank log lines, including incomplete writes, are counted and skipped.

- The sample span is the elapsed time between the first and last records. Gap and edge percentiles linearly interpolate ranks over available values. Computable values with unreliable references are included. The reference-health rows show how common those flags are.
- Gap exposure uses the time until the next tick for that asset if the separation is at most 1.5 times the current tick's configured interval. A final tick or the tick before a longer pause contributes one nominal interval. Ticks with missing gaps and the rest of any long pauses contribute zero observed gap time. Thresholds use strict `>`.
- A gap episode is a continuous run above the indicated threshold. A missing value, a tick at or below the threshold, or a long pause ends the run. Its duration uses the same observed tick times as gap exposure.
- Buy and sell edge distributions use the 100-USDT tier. Shares are fractions of ticks with a computable edge in that direction. Source uptime divides the number of successful current polls by the number of asset ticks. Backoff ticks appear in the denominator even when they have a cached ticker. Reference-health shares also use all asset ticks.
- Oracle p50 and max summarize the logged asset/USD age at each tick with a reading, including cached readings. The JSON output gives these as exact decimal strings, with a fractional `.5` possible for the median.

## Local dashboard and HTTP API

Run the monitor in one PowerShell window and start the dashboard in another. Both use Node 24 with no install or build step.

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
node src/api/server.ts
node --test "test/api/**/*.test.ts"  # Run separately from the server
```

Open [http://127.0.0.1:8787/](http://127.0.0.1:8787/). `npm.cmd run serve` starts the same server. Override the listener with `--host HOST` and `--port PORT`. The dashboard refreshes every five seconds from the default `data/monitor/` directory. It also works with existing logs and shows their age when the monitor is stopped.

| Request | Response |
| --- | --- |
| `GET /api/health` | Server status, uptime and the log directory. |
| `GET /api/market` | Latest records keyed by asset with `ageSeconds` and `stale`. A record is stale after 30 seconds. The reader checks up to 1 MiB at the end of each UTC file, newest first, to handle missing assets during midnight rollover. |
| `GET /api/history?asset=WETH&hours=24&maxPoints=500` | A chronological rolling window across UTC files, limited to `maxPoints`. Each point has an ISO `t`, pool and reference mids, gap, and the 100-USDT edges. Results are cached for ten seconds per query. |
| `GET /api/summary?days=1` | The same fields as the JSON summary CLI. The window includes today and the preceding `days - 1` UTC dates. |
| `GET /api/network` | HSK mainnet and testnet parameters plus the mainnet token list for MetaMask. |
| `GET /api/contract` | The deployed executor's state read from chain (owner, operator, pause, limits, pools), or `{ address: null }` before `EXECUTOR_ADDRESS` is set. |
| `GET /api/orders`, `POST /api/orders/draft`, order confirm/cancel, auto-gap, risk and scoreboard routes | Served by the runner (next section). The standalone server answers 503 `runner not running`. |
| `GET /api/orders/drafts` | Unexpired pending drafts, newest first, including size, trigger, wait estimate and source when supplied. The Orders panel can confirm or discard each ID, including MCP and chat drafts. |
| `POST /api/orders/rebalance/draft` | Creates one pending smart-order draft per rebalance leg. Each leg needs human confirmation. |
| `POST /api/autogap/<asset>/backtest` | Replays current and proposed settings over the same history. Returns both total P&Ls before gas, sell counts, the delta and period. |
| `GET /api/radar` | Latest scan, scan status and opportunities ranked by edge. Main-pool edges are executable subject to strategy and risk checks. Cross-DEX routes and new pools are watch-only. |
| `POST /api/radar/scan` | Requests a local rescan and returns the refreshed radar overview. Concurrent requests share a scan. The continuous shadow and mainnet-live runners scan every ten minutes. The radar routes return 503 when the mainnet radar is unavailable. |
| `POST /api/agent/chat` | The AI chat. Needs `OPENAI_API_KEY` in the repo-root `.env`; the key is read on every request, so a new key works without a restart. Replies follow the language of the user's message (English, Chinese or Korean); a message without letters follows the optional `language` field. Artifacts include `order_draft`, `rebalance_plan`, `autogap_proposal` and `limit_proposal`. |
| `GET /api/agent/reviews/latest`, `GET /api/agent/reviews` | The AI review: status (schedule, last failure, autopilot and its bounds) and the latest review, or the last 20. Each review has a risk level, a headline, observations and proposals in `en`, `zh` and `ko`, the model and the SHA-256 of its input. Runner only; otherwise 503. |
| `POST /api/agent/reviews/run` | Runs a review now. |
| `POST /api/agent/reviews/<id>/proposals/<n>/apply` or `/dismiss` | Applies a pending proposal through the same validation as `POST /api/autogap/<asset>`, or dismisses it. 409 if it is no longer pending. |
| `POST /api/agent/autopilot` `{ "enabled": true }` | Opts into bounded auto-gap changes. Each asset's suggestions are replayed together against the current settings. A combined delta below −0.50 USDT leaves them all pending, and so does an unavailable combined replay for several suggestions. A single suggestion with an unavailable replay still applies within the bounds. Autopilot can disable an asset: new entries stop, and open inventory keeps its exits. Autopilot starts off by default. Settings are saved in `data/state/autopilot.json`. |

The JSON API reads local files. The wallet panel uses MetaMask for the account, network selection, token display, and balance reads. It shows HSK on either HSK network and USDT on mainnet. The header buttons switch the dashboard between English, Chinese and Korean and remember the choice.

The owner panel signs owner transactions in MetaMask after a review dialog: pause and resume, daily limits, pool caps, **deposit** (an ERC-20 transfer from the owner's wallet to the executor) and withdraw (only to the owner). The whole panel was exercised on a mainnet fork on 2026-11-26.

## Shadow engine and dashboard

From `engine/`, use Node 24. The runner collects mainnet market data and prices simulated fills at the exact QuoterV2 amounts from each decision's block. The evidence label is **mainnet live, read-only**. The dashboard reads the engine's in-memory state at `http://127.0.0.1:8787/`.

```powershell
node src/runner/run.ts --mode shadow --interval 10 --port 8787
node src/runner/run.ts --once --no-monitor-log  # A single tick with a JSON summary
npm.cmd run shadow
npm.cmd run shadow:once
```

For runs that last days, start the runner through the watchdog. It restarts the engine 30 seconds after a crash (at most six times an hour), does not retry a failure in the first two minutes (that needs a person), and keeps Windows awake while its window is open:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\run-forever.ps1                       # shadow mode on 8787
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\run-forever.ps1 -Mode live -ConfirmMainnet -MaxNotionalUsdt 300
```

Use one runner per state directory. It appends monitor records to `data/monitor/` by default. `--no-monitor-log` leaves the live market panel available and omits new monitor history. Orders, DCA plans, Mode B positions, risk state, decisions and fill evidence persist under `data/state/`. Drafts expire after 15 minutes and are held in memory until confirmed. The standalone dashboard still reads market logs, while runner routes return HTTP 503. JSON writes from the dashboard require its exact origin and `X-HSK-Local: 1`. A CLI client can omit `Origin`.

- **订单面板** drafts smart orders, stop sells and recurring DCA buys. The draft shows a historical hit probability and median wait. A sell draft fixes the asset units using the available exchange reference. Confirmation activates the order, and the active list shows progress and the latest reason.
- **自动价差面板** shows per-asset settings, inventory, 价差收益 and 持仓涨跌. Mode B starts disabled and gives active orders priority on the same asset.
- **成交记分牌** shows each fill's edge against the exchange reference at execution, oracle price and age, and a 模拟 or 实盘 badge. USDT edge is the value gained versus that reference. Aggregate bps divide summed edge by the comparison notional. The separate order report includes the arrival and time-series benchmarks when evidence is available.

Shadow risk uses a 10-USDT UTC-day loss limit on Mode B's marked synthetic portfolio, a 100-USDT clip cap, and engine-wide limits of 50 fills and 1,000 USDT per UTC day. Simulated user orders use independent input amounts. The pause and resume API controls the persisted manual kill switch. The replay and runner results represent different evidence sources.

## 真实交易（live mode）

在 Windows PowerShell 中从 `E:\HSK\engine` 运行以下命令。需要 Node 24 和项目已锁定的 viem。每次启动 live runner 都授权它为这个合约执行符合规则的已确认订单，以及已经启用的 Mode B 策略。主网 runner 由操作人手动启动。使用一个专用 operator，每个 operator 同时仅运行一个交易进程。

### 建立 operator，与合约核对

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
node scripts/keygen.ts
```

标准输出只有新地址。私钥保存在仓库根目录的 `E:\HSK\.env`。文件缺失时按 `.env.example` 创建。operator 地址只接收支付 Gas 用的 HSK，交易用的 USDT、WETH 等 ERC-20 转入已核对的 **AgentExecutor 合约地址**。owner 是独立钱包，只在自己的钱包里签署管理员操作。不要共享或提交 `.env`。

已有非空 key 会使生成命令退出。轮换时先停用旧 runner，再执行 `node scripts/keygen.ts --force`，旧行按时间戳注释保留在同一文件中。owner 通过 `setOperator` 登记新地址，给新 operator 补足 Gas 并重新检查。进程中的同名环境变量优先于文件。如果要使用文件里的 key，可先执行 `Remove-Item Env:OPERATOR_PRIVATE_KEY -ErrorAction SilentlyContinue`。

把部署回执中的公开合约地址填入根目录 `.env` 的 `EXECUTOR_ADDRESS`，把预期 owner 地址填入 `OWNER_ADDRESS`。可随时查询合约，无需签名。

```powershell
node scripts/check-executor.ts
```

检查输出中的 chain ID、executor、owner、operator、暂停状态、当天已用次数及 USDT 名义金额与相应上限、各池的代币顺序、限额和保护参数、合约各币余额及 operator 的 HSK 余额。比对部署记录和 keygen 打印的地址。runner 启动时还派生签名地址并核对；operator 至少需要 0.5 HSK。HSK 主网和本地分叉都使用 chain ID 177，启动 live 一律需要 `--confirm-mainnet`。

### 本地 Anvil 分叉演练

安装 Foundry 到 `%USERPROFILE%\.foundry\bin\`，准备 Solidity 0.8.26，留出本机 8545 和 18787 端口。运行机器需要访问上游 HSK RPC 和交易所行情。

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
.\scripts\anvil-e2e.ps1
```

1. 脚本启动 `anvil --fork-url https://mainnet.hsk.xyz --host 127.0.0.1 --port 8545 --chain-id 177 --quiet`，核对监听进程、客户端和本地账户。上游提供分叉数据，所有写请求均发往 `http://127.0.0.1:8545`。
2. 在临时目录复制合约源码，执行 `forge script script/Deploy.s.sol:Deploy --rpc-url http://127.0.0.1:8545 --broadcast`。operator 使用 Anvil 默认账户 #0，owner 使用 #1。账户 #0 仅在演练子进程中派生，项目 `.env` 无需添加演练 key。
3. 在本地调用 `anvil_impersonateAccount`，由 WETH/USDT 池向新合约转入 100 USDT，然后结束模拟身份并核对余额。
4. 运行只读检查，再在 `http://127.0.0.1:18787` 启动 live runner，使用独立临时状态目录、`--confirm-mainnet` 和 20 USDT 进程额度。
5. 脚本向 `POST /api/orders/draft` 提交 20 USDT 的 WETH 买单，在 `POST /api/orders/<id>/confirm` 显式确认。演练用 15 分钟时限和 −1,000 bps 的到期边界，持续轮询最多 17 分钟。行情、报价或合约保护可能使订单到期；脚本会报告最后的决策原因。
6. 脚本从 `GET /api/scoreboard` 找到同一订单的实盘行，按其交易哈希读取分叉回执，核对成功状态、发件人、合约、区块、Gas 用量与费用，以及 `Executed` 的池、订单标识、方向、金额与决策哈希。临时目录保留 `scoreboard-fill.json`、`receipt.json`、runner 日志和状态。结束时脚本关闭自己启动的两个进程。证据标记为 `anvil fork`。
7. 加 `-KeepRunning` 时，演练成功后分叉和 live 网页保持运行，脚本打印两个进程号和关闭命令。这样可以在网页上继续演练所有者面板：Anvil 默认账户 #1 是所有者，未加锁，可以直接发送交易。`-ApiPort` 可换掉 18787。

### HSK 测试网（133）

仓库的 `DeployTestnet.s.sol` 默认使用占位 USDT 且没有交易池，可先查看 owner、operator 和空配置。要实际换币，部署时须指定真实的六位小数测试 USDT，owner 需依次启用三个测试池。每池 token0 是对应的 WHSK/WETH/WBTC 测试代币（分别 18/18/8 位），token1 是同一测试 USDT；使用与引擎一致的 0.3% 费率、可用流动性及兼容的 QuoterV2。给 operator 测试 HSK，并把测试交易资金转入 executor。部署说明见 [contracts/README.md](../contracts/README.md)。

取得部署方核对过的市场地址 JSON。根对象包含 `usdt`、`quoter`、`pools` 和 `oracles`。`pools` 的三个键为 `WHSK`、`WETH`、`WBTC`，每项包含池地址 `address` 和 token0 地址 `asset`。`oracles` 的四个键为 `HSK/USD`、`ETH/USD`、`BTC/USD`、`USDT/USD`。值使用对应网络的公开地址。下列命令分别检查并启动已配置的测试部署。

```powershell
$testRpc = 'https://testnet.hsk.xyz'
$env:HSK_CHAIN_ID = '133'
$testExecutor = Read-Host 'Testnet executor address'
$testMarket = Read-Host 'Path to verified testnet market JSON'
$env:OWNER_ADDRESS = Read-Host 'Expected testnet owner address'
node scripts/check-executor.ts --rpc $testRpc --executor $testExecutor --market-config $testMarket
node src/runner/run.ts --mode live --rpc $testRpc --executor $testExecutor --market-config $testMarket --max-notional-usdt 20 --port 8787
```

打开 `http://127.0.0.1:8787/` 起草并确认订单。在另一个 PowerShell 窗口读取成交记录，核对测试网回执的交易哈希、区块，以及记录中的 `testnet` 标记。记分牌按成交的 `evidence` 显示主网、测试网或本地分叉成交，风险接口也返回同一证据标签。缺少测试网交易池时，可先完成上述 Anvil 演练。

```powershell
(Invoke-RestMethod 'http://127.0.0.1:8787/api/scoreboard').fills |
    Select-Object orderId, simulated, evidence, txHash, block, gasUsed, feeWei
```

### HSK 主网（177）

首先执行只读检查。核对公开地址、资金和限额，确认要恢复的订单、DCA 和 Mode B 设置。每次使用同一 live 状态目录续跑；切换部署时使用相应的状态目录。默认 live 状态按网络证据类型及合约地址与 shadow 隔离。

```powershell
$mainRpc = 'https://mainnet.hsk.xyz'
$mainExecutor = Read-Host 'Mainnet executor address from deployment receipt'
$env:OWNER_ADDRESS = Read-Host 'Expected mainnet owner address'
$env:HSK_CHAIN_ID = '177'
node scripts/check-executor.ts --rpc $mainRpc --executor $mainExecutor
```

核对完成后，由操作人单独执行以下启动命令。示例将整个进程的共享额度设为 20 USDT，默认值为 100 USDT，最多支持六位小数。通过网页确认订单。首次运行时 Mode B 默认关闭。按 Ctrl+C 停止 runner，已广播的交易仍需核对回执。

```powershell
node src/runner/run.ts --mode live --rpc $mainRpc --executor $mainExecutor --max-notional-usdt 20 --confirm-mainnet
```

买单按请求的 USDT 输入占用额度。卖单在发送前取报价和模拟所得 USDT 的较大值检查额度，成交后按报价、模拟、实际输出三者的最大值占用额度。若成交价改善使实际收入高于进程剩余额度，随后进程拒绝新发送。用户订单和 Mode B 共用额度与合约余额，每笔检查实际输入币余额。合约的每日限额跨进程，设置或重启引擎不会重置当天的链上用量。

每次发送前模拟最新区块，模拟回滚会记录合约错误名。每次仅允许一笔交易在途，显式使用 nonce，Gas 上限按估算的 1.3 倍设置，最多 600,000。收到成功回执后才按 `Executed` 的实际输出记分，保留交易哈希、区块、Gas、手续费及链下 APRO 读数。主网成交标记为 `mainnet live`。合约的 APRO 检查默认关闭，因为 APRO 限制合约读取。

连续三次失败会锁住本次 live 进程。广播结果不确定、60 秒内未确认或成交记账中断时，先停交易，在当前状态目录的 `orders.json` 检查 `risk.pendingLiveExecution`，按保存的哈希和 nonce 查询回执及 operator 的 pending/latest nonce。与 `fills.jsonl`、订单状态和合约余额对账并保留证据，再决定是否恢复。未处理的待确认记录会阻止启动。提前触发的安全暂停会保留原因，对账后还需解除暂停。进程额度随启动重置；重启前需重新核对剩余可用额度。

live 风控用合约实际代币余额和交易所参考价计算账户价值。日内入金或提款会影响日亏损指标。成交的时间戳取自收到回执时，报价、预言机和参考价保留决策时的读数。
