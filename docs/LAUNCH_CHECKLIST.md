# 主网上线清单（目标：周六 11/28）

主网上的每一步都**由你自己执行**：部署、转账、启动实盘。Claude 只准备命令，并在本地复制的主网上演练。命令的详细说明见：
- `engine/README.md` 的"真实交易（live mode）"一节；
- `contracts/README.md` 的 Deploy 一节。

**分工**：你持有合约的所有者钱包（MetaMask），并运行引擎。出资队友按 `docs/TEAMMATE_WALLET_GUIDE.md` 把资金转到你的所有者地址。双方都不发送助记词或私钥。

## 0. 前提（周五晚前）

### 0.1 新建所有者账户（你）

1. MetaMask → 账户列表 → 添加账户 → 新建账户，命名为 `HSK Owner`。
   - 前提：这个 MetaMask 的助记词是你自己的、从没给任何人看过。
   - **不要**导入队友在群里发过的那组助记词，也不要在那组助记词下面新建账户。那组助记词下的每个账户都不安全。
2. 添加 HSK Chain 网络。**不需要充值，也不需要 SSN。** MetaMask 首页弹出的"购买"或"充值"是它自带的买币服务，直接关掉。添加方法任选一种：
   - 打开 `http://127.0.0.1:8787/`，点"添加 HSK 主网"；
   - 或在 MetaMask 里手动添加：

| 字段 | 值 |
|---|---|
| 网络名称 | HSKChain |
| RPC URL | `https://mainnet.hsk.xyz` |
| 链 ID | 177 |
| 货币符号 | HSK |
| 区块浏览器 | `https://hsk.blockscout.com` |

3. 导入代币：切到 HSKChain，点"导入代币"，填 USDT 合约 `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029`（6 位小数）。需要的话再导入 WETH `0xefd4bC9afD210517803f293ABABd701CaeeCdfd0` 和 WBTC `0x6119CA49a79f5825C8B345F8d7aC36B272565b14`。
4. 复制这个账户的地址，填进 `E:\HSK\.env` 的 `OWNER_ADDRESS=`，并发给帮你入金的朋友。
5. 网页的所有者面板只能连接**这台电脑**浏览器里的 MetaMask。如果所有者账户建在手机上：
   - 在电脑 MetaMask 里：账户列表 → 添加钱包 → 导入钱包，输入你自己的助记词。导入后，电脑和手机上是同一个地址，原来的钱包也还在。
   - 换币、给机器人转 Gas、往合约存 USDT，在手机上也能做。
   - 第 12 步的暂停、恢复、提取演练，以及演示视频，要在电脑上做。

### 0.2 资金到账（朋友 → 你）

- [ ] 按 [FUNDING_JAPAN.md](FUNDING_JAPAN.md)：朋友在日本国内交易所买约 120 美元的 ETH，经自己的 MetaMask 发到你的地址（以太坊主网）。你在以太坊上换出约 100 USDT、买约 60 HSK，再用官方桥 `https://bridge.hashkeychain.net` 转到 HSK Chain。在 `https://hsk.blockscout.com` 搜你的地址确认。
- [ ] 核对 HSK Chain 上的余额：约 100 USDT（合约 `0xF1B5…9029`）和约 60 HSK。HSK 不够，就在 `https://app.hskswap.com` 用少量 USDT 换。20 HSK 转给机器人，所有者至少留 5 个。
  - `app.hskswap.com` 这个网址取自比赛官方页面。

### 0.3 机器人钱包（你）

- [ ] 生成机器人钱包。命令只打印机器人地址，私钥只写进 `.env`：

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
node scripts/keygen.ts
```

- [ ] 用所有者账户给机器人地址转 HSK：先转 1 个，在 Blockscout 上确认到账后，再转 19 个。

### 0.4 已完成

- [x] `.env` 里的 OpenAI key 有效，对话功能已实测（2026-11-26）。
- [x] 本地复制主网的完整演练已通过：部署 → 存入 → 实盘模式下成交 → 回执与记分牌一致。

## 1. 部署合约（你）

在 `E:\HSK\contracts` 目录下执行。

> forge **不会**自动读取上一层目录的 `E:\HSK\.env`（已实测），所以要先把两个变量读进当前 PowerShell 窗口。下面这条命令只读取，不打印任何值：

```powershell
Set-Location -LiteralPath 'E:\HSK\contracts'
Get-Content -LiteralPath 'E:\HSK\.env' | Where-Object { $_ -match '^\s*(OWNER_ADDRESS|OPERATOR_PRIVATE_KEY)\s*=' } | ForEach-Object { $k, $v = $_ -split '=', 2; Set-Item -Path ("Env:" + $k.Trim()) -Value $v.Trim().Trim('"', "'") }
```

1. **先预演，不加 `--broadcast`，什么都不会发出。** 看到 `Script ran successfully` 才继续。

```powershell
& "$env:USERPROFILE\.foundry\bin\forge.exe" script script/Deploy.s.sol:Deploy --rpc-url https://mainnet.hsk.xyz
```

2. **正式部署，同时验证源码**。Gas 由机器人钱包支付：按现在 500 gwei 的 Gas 价，约 1.5 HSK：

```powershell
& "$env:USERPROFILE\.foundry\bin\forge.exe" script script/Deploy.s.sol:Deploy --rpc-url https://mainnet.hsk.xyz --broadcast --verify --verifier blockscout --verifier-url 'https://hsk.blockscout.com/api/'
```

   部署完成后，把私钥从当前窗口的环境里清掉：

```powershell
Remove-Item Env:OPERATOR_PRIVATE_KEY
```

3. 把部署得到的合约地址填进 `.env` 的 `EXECUTOR_ADDRESS=`。地址在部署输出里，也在 `broadcast/Deploy.s.sol/177/run-latest.json` 里。
4. 在 Blockscout 上确认源码已验证（合约页的 Contract 标签有绿色对勾）。没有验证成功时：
   - 先用 `contracts/README.md` 的 Verify 一节里的命令重试；
   - 还不行，就在网页上手动上传 `contracts/verify/AgentExecutor.standard-input.json`，步骤写在同一节。
5. 只读核对，确认以下几点：
   - owner 是你的所有者地址；
   - operator 是机器人地址；
   - 没有暂停；
   - 三个池子的配置正确；
   - 预言机一项显示关闭（这是预期的）。

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
node scripts/check-executor.ts
```

## 2. 存入资金（你）

6. 在 `https://hsk.blockscout.com` 上打开合约，确认三件事：合约名是 AgentExecutor、源码已验证、owner 是你的地址。
7. 往合约存 USDT：先存 **5 USDT** 试一下，到账后再补到约 100 USDT。两种方法任选：
   - 网页所有者面板的"存入"；
   - MetaMask 里选 USDT，点"发送"，收款地址填合约地址。

## 3. 第一笔真实成交（你）

8. 启动实盘。单次运行的成交额上限设成 20 USDT：

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
node src/runner/run.ts --mode live --confirm-mainnet --max-notional-usdt 20 --port 8787
```

9. 打开 `http://127.0.0.1:8787/`，下一笔 10–20 美元的订单并点确认。成交后，记分牌上会出现 Blockscout 链接。
10. 自动价差 B 先保持关闭。确认单笔订单一切正常后，再小额打开。
11. **第一笔确认无误后，换成长期运行**。`--max-notional-usdt 20` 是这一次运行的总额度：用完之后，引擎会跳过新的成交（原因显示为 `PROCESS_NOTIONAL_LIMIT`），直到重启。
    - 在第 8 步的窗口按 Ctrl+C 停掉引擎；
    - 用守护脚本重启。引擎崩溃时，脚本等 30 秒后自动重启；脚本窗口开着时，电脑不会睡眠。

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\run-forever.ps1 -Mode live -ConfirmMainnet -MaxNotionalUsdt 300
```

    - 想同时继续跑影子模式积累模拟证据，就另开一个窗口，换一个端口：

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\run-forever.ps1 -Port 8788
```

    - 合约本身限制每天最多 50 笔、1,000 USDT；300 只是这个进程的额度。
    - 电脑要一直开着，并插上电源；合盖可能仍会让笔记本睡眠。

## 4. 所有者操作演练（你）

12. 在网页的所有者面板连接 MetaMask（所有者账户），依次操作：
    - 点"暂停"，确认引擎停止交易（订单的决策原因显示 `CONTRACT_PAUSED`）；
    - 再点"恢复"。
    - 这一套操作（连接、暂停、恢复、存入、提取）已在本地复制的主网上用测试账户完整跑过，2026-11-26。
13. 演示用：调低每日上限，看到超过上限的订单被拒绝。

## 5. 记录证据（你）

14. 把以下信息写进 `README.md` 的 Contracts 表和 Evidence 部分：
    - 合约地址；
    - 验证链接；
    - 第一批成交的交易哈希。
15. 影子模式要一直开着，继续积累"真实行情、模拟成交"的证据。

## 出问题时

- **任何异常**：先在所有者面板点暂停，再排查原因。
- **引擎自己停了**（连续失败或广播结果不确定）：先运行 `check-executor.ts`，并在 Blockscout 上核对最近的交易，确认没问题后再重启。
- **需要撤资**：所有者面板的"提取"，资金只会回到所有者地址。
