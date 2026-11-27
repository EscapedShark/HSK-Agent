# Codex task 04: local HTTP API + zero-dependency web dashboard (engine/)

## Goal
Build two things with no npm packages, no build step and no CDN:
- a local HTTP server on `node:http` that serves a read-only JSON API from the monitor's logs;
- a static single-page dashboard in vanilla HTML, CSS and ES-module JavaScript.

The dashboard shows the live pool-vs-exchange gaps and lets the user connect MetaMask, add the HSK Chain networks and see their balances.

## Context
- Hackathon project, HSK Chain Horizon Hackathon, AI Agent Trading track. Read first:
  - `E:\HSK\docs\PLAN.md` sections 0, 5.8 and 7;
  - `E:\HSK\research\FINDINGS.md` sections 2 and 6;
  - `E:\HSK\engine\README.md` for the monitor and its JSONL record fields.
- The monitor in `engine/src` is finished and tested. Logs are `engine/data/monitor/YYYY-MM-DD.jsonl`: about 3 records every 5 s, about 2 KB each, up to about 100 MB per day.
- Reusable exports, read-only:
  - `src/monitor.ts`: `MonitorRecord`, `formatJsonl`;
  - `src/summary.ts`: `parseMonitorLine`, `summarize`, `readSummarySamples`, `percentile`;
  - `src/config.ts`: `ASSETS`, `POOLS`, `USDT`, `DEFAULT_LOG_DIR`, `ENGINE_DIR`.
- **File ownership.** Another Codex job is building `engine/src/orders/`, `risk/`, `stats/` and `replay/` in parallel.
  - You may create files only under `engine/src/api/`, `engine/web/` and `engine/test/api/`.
  - You may add one `"serve": "node src/api/server.ts"` script to `engine/package.json`, and append one section at the end of `engine/README.md`.
  - Do not edit any other existing file, and never edit `engine/test/fixtures/`.
  - Run your own tests with `node --test "test/api/**/*.test.ts"`. Failures in the other job's folders are not yours to fix.

## Hard constraints
- Zero npm dependencies. Node 24 type stripping for the server: erasable syntax only, `import type`, `.ts` extensions.
- The browser code is plain `.js` ES modules served as static files. Put pure helpers in a module that `node:test` can import without a DOM.
- **Read-only.** The server never holds keys and never sends transactions. The web page may call only these MetaMask methods: `eth_requestAccounts`, `eth_chainId`, `wallet_addEthereumChain`, `wallet_switchEthereumChain`, `wallet_watchAsset`, `eth_getBalance`, and `eth_call` (for `balanceOf`). **No signing, no `eth_sendTransaction`** in this task.
- Bind to `127.0.0.1` by default (flags `--host`, `--port`, default 8787). Protect against path traversal. Return JSON errors. Windows-friendly paths.

## API
| Endpoint | Behaviour |
|---|---|
| `GET /api/health` | `{ ok, uptimeSeconds, logDir }` |
| `GET /api/market` | The latest record per asset from the newest log file (read the file tail efficiently; never read a 100 MB file whole). Add `ageSeconds`, and `stale: true` when older than 30 s. |
| `GET /api/history?asset=WETH&hours=24&maxPoints=500` | A downsampled series `[{ t, poolMid, refMid, gapBps, buyEdgeBps, sellEdgeBps }]` for the 100-USDT size. Stream lines, skip lines older than the window cheaply, and cache results for 10 s. |
| `GET /api/summary?days=1` | The summary over the last N UTC days, using the summary exports. |
| `GET /api/network` | `wallet_addEthereumChain` parameters (below) and the token list for `wallet_watchAsset`. |
| `GET /api/orders`, `POST /api/orders/draft`, `POST /api/agent/chat` | Placeholders returning HTTP 501 `{ error: "not implemented yet" }`. They will be wired to the order engine later. |
| Static | `GET /` serves `engine/web/index.html`; other paths serve files under `engine/web/` with correct content types. |

**Network parameters** for `wallet_addEthereumChain`:
- Mainnet: `chainId "0xb1"` (177), `chainName "HSKChain"`, `nativeCurrency { name: "HSK", symbol: "HSK", decimals: 18 }`, `rpcUrls ["https://mainnet.hsk.xyz"]`, `blockExplorerUrls ["https://hsk.blockscout.com"]`.
- Testnet: `chainId "0x85"` (133), `chainName "HSKChain Testnet"`, RPC `https://testnet.hsk.xyz`, explorer `https://testnet-explorer.hskchain.net`.

**Tokens** for `wallet_watchAsset`:

| Token | Address | Decimals |
|---|---|---|
| USDT | `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029` | 6 |
| WETH | `0xefd4bC9afD210517803f293ABABd701CaeeCdfd0` | 18 |
| WBTC | `0x6119CA49a79f5825C8B345F8d7aC36B272565b14` | 8 |
| WHSK | `0xB210D2120d57b758EE163cFfb43e73728c471Cf1` | 18 |

## Web (`engine/web/`)
`index.html`, `app.js`, `lib.js` (pure helpers), `styles.css`. UI text in Chinese, with short English labels where natural.

**Header**
- Working title "HSK 智能执行 Agent";
- engine status (server reachable, last data age);
- wallet button.

**Three market cards** (WHSK, WETH, WBTC). Each shows:
- pool price and exchange reference;
- gap in bps, colored by size;
- buy and sell edge for 100 USDT, labeled 买入划算度 / 卖出划算度, with a one-line tooltip explaining edge;
- APRO oracle price and age, with a warning when older than 1 h;
- number of sources and the update age.

**Gap chart per asset** (last 24 h): inline SVG built by `lib.js`, with reference lines at ±50 and ±100 bps, and an empty state when there is no data.

**Wallet panel**
- 连接 MetaMask;
- the short address, chain id and network name;
- buttons 添加 HSK 主网, 添加 HSK 测试网, 切换到主网, 切换到测试网, 在 MetaMask 显示 USDT;
- HSK and USDT balances of the connected address on the current chain (USDT only on mainnet);
- clear messages when MetaMask is missing, the user rejects, or the chain is wrong.

**Placeholders**: 订单 (orders) and 对话 (chat) panels saying 即将上线.

**Behaviour**
- auto-refresh every 5 s; a graceful offline state;
- responsive layout, keyboard focus states, sufficient contrast;
- no external fonts, scripts or images.

## Tests (`node:test`, offline)
- Create temporary log directories with synthetic records that use the real `MonitorRecord` shape (`formatJsonl`) for:
  - `/api/market` tail reading across a file boundary, with stale flags;
  - `/api/history` windowing and downsampling;
  - `/api/summary`.
- 404, 501, path traversal blocked, content types.
- `/api/network` values.
- `lib.js` helpers: number and bps formatting, SVG path building, chain-id mapping.
- Start the server on an ephemeral port in tests if the sandbox allows it. Otherwise test the request handler function directly.

## Done when
1. `node --test "test/api/**/*.test.ts"` passes offline.
2. `node src/api/server.ts` starts and serves the dashboard and API. If your sandbox forbids binding a port or reaching the network, say so explicitly.
3. The `engine/README.md` section and the `serve` script are added, and nothing else outside your folders is changed.
4. Your final report lists the files, the test output, how to open the dashboard, and any assumptions or deviations.
