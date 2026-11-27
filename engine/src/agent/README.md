# HSKSwap 对话 Agent

对话助手读取行情、订单、自动价差持仓和盈亏，解释成交结果，并生成订单草稿及设置提议。用户在界面点击 **确认** 后，草稿才会生效。撤单工具可以执行用户明确要求的撤单。链上所有者操作由所有者在 MetaMask 签名。

## 启动 CLI

使用 Node.js 24。将 `OPENAI_API_KEY` 写入仓库根目录 `E:\HSK\.env`，或通过运行进程的环境变量提供。`.env` 支持单引号、双引号和 `#` 注释，进程中已设置的同名变量优先。Agent 只读取配置文件。请在本机填写密钥。

| 环境变量 | 用途 |
| --- | --- |
| `OPENAI_API_KEY` | 必填。只用于 API 的 `Authorization` 请求头。 |
| `OPENAI_MODEL` | 默认 `gpt-5.4-mini`。它支持 Chat Completions 和函数调用，并面向快速、较低成本的高频请求。可指定支持 Chat Completions 严格函数工具的模型。 |
| `OPENAI_BASE_URL` | 默认 `https://api.openai.com/v1`。可填兼容 API 的基础地址，客户端会追加 `/chat/completions`。自定义地址会收到 API 密钥和脱敏后的对话。 |

默认模型能力见 [OpenAI 模型文档](https://developers.openai.com/api/docs/models/gpt-5.4-mini)。

从 `engine` 目录启动影子引擎，再在另一个终端启动对话。

```powershell
node src/runner/run.ts --mode shadow
node src/agent/cli.ts
```

每条消息占一行。回车发送，输入 `/exit` 或按 Ctrl+C 退出。交互终端隐藏输入回显。可以试试「看一下 WETH 的行情和预言机更新时间」或「显示自动价差的持仓和盈亏」。默认本地接口为 `http://127.0.0.1:8787`，只有运行 runner 才能使用订单和自动价差接口。

## 工具

| 工具 | 操作 |
| --- | --- |
| `get_market(asset?)` | `GET /api/market`。读取池价、交易所参考价和可靠性、价差、100 USDT 的买卖报价边际、预言机价格及采样时的年龄。省略资产时读取所有可用主池。 |
| `estimate_wait(asset, side, edge_bps, horizon_hours)` | 用最近七天的监控记录估计达标概率和中位等待时间，数据不足时使用研究 CSV。返回 `monitor_history` 或 `replay`、样本时间范围与报价规模。 |
| `draft_order(kind, asset, side, amount_usdt, …)` | `POST /api/orders/draft`。支持智能执行、止损和定投。返回草稿 ID、引擎提供的参数、等待估计和说明。止损需要触发价。买卖方向分别按引擎的边际公式把最多可接受的不利价格换算为整 bps，向更严格一侧取整。 |
| `list_orders()` / `cancel_order(order_id)` | `GET /api/orders` / `POST /api/orders/:id/cancel`。查看订单或按用户明确要求取消指定订单。 |
| `get_report(order_id)` / `get_scoreboard()` | `GET /api/reports/:orderId` / `GET /api/scoreboard`。读取订单报告、成交质量与模拟标记。 |
| `get_autogap()` | `GET /api/autogap`。查看每项资产的策略设置、仓位、价差收益与持仓涨跌。当前 runner 产生的是影子成交。 |
| `propose_autogap_change(asset, …)` | 生成界面可展示的设置提议，支持开关、入场与止盈边际、单次金额和仓位上限。应用设置由用户在界面完成。 |
| `propose_limit_change(…)` | 返回每日笔数、每日成交额或指定池的单笔限额变更说明。所有者核对后用 MetaMask 签名。 |
| `safety_check(token_address)` | 在本地核对 [`src/config.ts`](../config.ts) 的主网代币地址，标记单字符差异或简称显示相同的可疑地址。 |

本地请求都带 `X-HSK-Local: 1`。路由以 [Task 06 runner 说明](../../../docs/codex/06-runner-shadow.md) 为准。当前 runner 固定使用每日定投，HTTP 后端会拒绝其他 `period_hours`，并说明当前支持的周期。注入的后端可以支持自定义周期。

## 安全与会话

- 中文系统提示要求答复中的数字来自本次会话的工具结果，说明不确定性，并区分历史回放、影子成交与实盘成交。每份草稿都附有界面确认提示。
- 工具采用严格的 OpenAI 函数 Schema，代码再次校验每个入参。工具清单只开放上表中的操作。确认、应用策略变更、签名、广播和读取密钥不在清单上。
- 发送前和输出前都脱敏。过滤器识别 BIP-39 助记词形态、64 位十六进制字符串、常见 API 密钥格式和当前配置的密钥。公开交易哈希也可能被遮盖。脱敏基于文本形态，分散在多个消息里的片段及任意编码形式不在检测范围内。检测到用户提交的疑似凭证时，CLI 会显示钱包迁移和密钥更换提示。[BIP-39 英文词表来源](https://github.com/trezor/python-mnemonic/blob/master/src/mnemonic/wordlist/english.txt)
- 每个 `sessionId` 在内存中保留最近 20 轮完整对话及工具记录。同一会话串行处理，进程退出后会话消失。
- OpenAI 请求默认超时为 30 秒，本地 HTTP 请求默认超时为 10 秒。每轮最多执行六次工具调用，达到上限后只请求最后的文字答复。API 失败时显示中文提示。

## 模块接口与测试

```ts
import { createAgent, HttpAgentBackend } from "./src/agent/index.ts";

const agent = createAgent({ backend: new HttpAgentBackend() });
const { reply, artifacts } = await agent.chat("example-session", "查一下 WETH 行情");
```

`reply` 可直接呈现为聊天文本。`artifacts` 携带本轮创建的 `order_draft` 和 `autogap_proposal`，供后续 UI 使用。`AgentBackend` 可替换本地接口。`createAgent` 和 `HttpAgentBackend` 都支持注入 `fetch`，离线测试使用假传输和假后端。

```powershell
node --test "test/agent/**/*.test.ts"
node --test "test/**/*.test.ts"
```
