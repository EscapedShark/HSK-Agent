# 入金步骤：日本的朋友买 ETH 转给你 → 你换成 USDT，用官方桥转到 HSK Chain

总额约 120 美元的 ETH。朋友那边约 10 分钟（不算交易所审核），你这边约 30–60 分钟。

## 先说结论

- **Gate 在日本用不了。** Gate 2024 年 7 月 22 日起不再给日本居民开户，随后关闭了在日本的服务，日本至今仍在它的限制地区里。
- **不需要 Kraken。** Kraken 2023 年起退出了日本，日本居民也注册不了。
- **为什么现在不需要交易所卖 HSK：** 机器人在 HSK Chain 上用的 USDT（`0xF1B5…9029`）就是以太坊上的 USDT 通过官方桥过去的那一种（链上核对过），所以以太坊上的 USDT 能用官方桥直接转过去。只差一点 HSK 当手续费，在以太坊的 Uniswap 上买几美元就够。
- **朋友只要做一件事：** 在日本国内交易所买 ETH，经自己的 MetaMask 转给你。
- **MetaMask 只是中转。** MetaMask 自己收不了日元，里面的刷卡买币由第三方服务商提供，日本能不能用没查到确定的说法。朋友可以打开 MetaMask 的"购买"看看：有能用的服务商，就能省掉交易所那两步，后面一样。

## 朋友的步骤（在日本）

1. 在日本国内交易所（bitFlyer、Coincheck、bitbank、GMO コイン、SBI VC トレード等，已有账户就用已有的）用日元买约 **120 美元的 ETH**（现在约 0.07 ETH）。
2. 装 MetaMask，新建一个钱包，助记词写在纸上自己保管。这个钱包只用来中转。
3. 在交易所提币（"送付"或"出金"）：
   - 币种 **ETH**，网络 **Ethereum（イーサリアム）**。
   - 收款地址填自己 MetaMask 的地址。登记地址时，钱包类型选"個人ウォレット"（或"プライベートウォレット"），收款人选"本人"。
   - 第一次登记地址可能要审核或等待，按页面提示操作。手续费各家不同，从免费到约 0.005 ETH 不等，以页面为准。
4. 到账后，在 MetaMask（Ethereum 网络）点"发送"：
   1. 先发约 **5 美元**的 ETH 到你的地址试一下。
   2. 你确认收到后，再发剩下的，MetaMask 里留约 1 美元的 ETH 付手续费。

也可以不经过 MetaMask，在交易所直接填你的地址，收款人选"本人以外"，并填你的名字和国家。交易所是否允许、要填哪些信息，以它的规定为准。

## 你的步骤（MetaMask，以太坊主网）

1. **确认 ETH 到账**：在 `https://etherscan.io` 搜你的地址。
2. **换出 USDT**：在 MetaMask 点"兑换"（Swap），网络选 Ethereum，用约 **100 美元**的 ETH 换 USDT。
   - 核对 USDT 合约是 `0xdAC17F958D2ee523a2206206994597C13D831ec7`。
   - 剩下约 20 美元的 ETH 先不动，后面付手续费和买 HSK 要用。
3. **买一点 HSK 当手续费**：
   1. 打开 `https://app.uniswap.org`，连接 MetaMask，网络选 Ethereum。
   2. HSK 要按合约地址导入：`0xe7c6bf469e97eeb0bfb74c8dbff5bd47d4c1c98a`。同名的假币很多，只认这个地址。
   3. 用约 **5 美元**的 ETH 买约 60 HSK。这个池子很浅（约 1,100 美元），价格比交易所贵约 8%。页面显示的价格影响超过 3% 就少买，至少买 30 HSK。
4. **用官方桥转到 HSK Chain**：打开 `https://bridge.hashkeychain.net`，连接 MetaMask，方向选 **Ethereum → HashKey Chain**。
   1. 先转 **HSK**（全部）。要确认两笔交易：授权和转账。
   2. 再转 **USDT**（全部），同样是授权和转账。
   3. 等几分钟到十几分钟，在 `https://hsk.blockscout.com` 搜你的地址，看到 HSK 和 USDT 都到账。
   4. 在 MetaMask 里切到 HSKChain，导入 USDT `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029`。网络和代币的设置见 [LAUNCH_CHECKLIST.md](LAUNCH_CHECKLIST.md) 第 0.1 步。
5. **HSK 不够 60 个时**：在 `https://app.hskswap.com` 用几美元 USDT 换 HSK。这个池子很深。
6. 继续 [LAUNCH_CHECKLIST.md](LAUNCH_CHECKLIST.md) 第 0.3 步：转 20 HSK 给机器人，所有者至少留 5 个，USDT 等合约部署后再存进去。

**费用。** 以太坊上大约 6 笔交易，现在每笔约 0.2–1 美元，MetaMask 兑换另收约 0.875%。加上交易所的提币手续费，合计约 5–15 美元。

## 注意

- 每一步都先核对网络。交易所 → MetaMask → 你，全程都是 **Ethereum 主网**，不要选 Arbitrum、Base、Polygon 或 BSC。
- 地址只复制粘贴，不要手打。粘贴后核对前 6 位和后 4 位。
- 代币只认上面写的合约地址。以太坊和 HSK Chain 上都有同名的假币。
- 官方桥从以太坊到 HSK Chain 只要几分钟到十几分钟。反方向（比赛后把钱提回以太坊）要等一个挑战期，OP Stack 默认 7 天，提钱要提前算好时间。
- 如果队友或朋友手里已经有 HSK Chain 上的 HSK，请他转 30 个给你，就可以跳过第 3 步和桥 HSK 那一步。
- 有 SSN 的美国朋友也能走这条路：在 MetaMask 里刷卡买 ETH，直接发给你，你的步骤不变，不需要 Kraken。

---

## For the friend (English)

Thanks for helping! The total is about $120 of ETH, sent to your friend's wallet. Every account stays yours.

1. On a Japanese exchange you already use (bitFlyer, Coincheck, bitbank, GMO Coin, SBI VC Trade…), buy about **$120 of ETH** with yen.
2. Install MetaMask and create a new wallet. Write the recovery phrase on paper and keep it to yourself.
3. Withdraw (送付 / 出金) the ETH to your MetaMask address:
   - Asset **ETH**, network **Ethereum**.
   - When you register the address, choose 個人ウォレット (private wallet) and 本人 (yourself) as the owner.
   - Registering a new address may need approval or a short wait. The fee depends on the exchange.
4. In MetaMask (Ethereum network), tap **Send**:
   1. Send about **$5** of ETH to your friend's address as a test.
   2. After they confirm it arrived, send the rest, keeping about $1 of ETH for the network fee.

Check that the network is Ethereum at every step. After pasting an address, compare its first 6 and last 4 characters.
