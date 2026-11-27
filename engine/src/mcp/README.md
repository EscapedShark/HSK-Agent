# Nunchi MCP server

This server lets other AI agents (Claude Desktop, Cursor, Claude Code, other trading agents) use Nunchi's market and drafting tools through the [Model Context Protocol](https://modelcontextprotocol.io). It exposes the same tools as the dashboard chat, and the same code validates their arguments. Calls go to the local engine API at `http://127.0.0.1:8787`.

The agent can read markets, orders, fills and strategy state, and it can prepare drafts and proposals. It cannot place, confirm or cancel an order, apply a setting, sign or send a transaction. A human does those in the Nunchi dashboard.

## Run it

Use Node 24. Start the engine first, from `E:\HSK\engine`:

```powershell
node src/runner/run.ts --mode shadow --interval 10 --port 8787
```

Then start the MCP server. An MCP client normally starts it for you with the command below:

```powershell
node src/mcp/server.ts
```

The server reads JSON-RPC messages on stdin and writes responses on stdout. Logs go to stderr with a `[nunchi-mcp]` prefix. It needs no build step, npm install or API key, and it opens no network port. The working directory does not matter.

`get_market` also works when only the dashboard server (`node src/api/server.ts`) is running, and `estimate_wait`, `safety_check` and `propose_limit_change` run locally. Most other tools need the runner and return an engine error without it.

## Connect a client

**Claude Desktop.** Open Settings > Developer > Edit Config. Add the server to `claude_desktop_config.json`, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "nunchi": {
      "command": "node",
      "args": ["E:/HSK/engine/src/mcp/server.ts"]
    }
  }
}
```

`node` must be Node 24 on the PATH that Claude Desktop sees. If it is not, put the full path to `node.exe` in `command`.

**Cursor.** Add the same `mcpServers` entry to `~/.cursor/mcp.json`, or to `.cursor/mcp.json` in a project.

**Claude Code.**

```powershell
claude mcp add nunchi -- node E:/HSK/engine/src/mcp/server.ts
```

Any other MCP client that can start a stdio server works the same way.

## Tools

| Tool | What it does | Effect |
| --- | --- | --- |
| `get_market` | Pool mid price, exchange reference and its reliability, gap, buy and sell edge for a 100 USDT quote, oracle price and age | Read only |
| `estimate_wait` | Probability and median wait to reach a target edge, from seven days of monitor history or from replay data | Read only |
| `draft_order` | Draft of a smart, stop, take-profit, buy-the-dip, trailing-stop or DCA order | Creates a draft that expires. A human confirms it. |
| `draft_rebalance` | Smart-order drafts that move holdings toward target weights, sells first | Creates drafts that expire. A human confirms them. |
| `list_orders` | Active and recent orders, fill progress and the latest decision reasons | Read only |
| `get_report` | Execution report for one order, compared with the arrival reference and an immediate swap | Read only |
| `get_scoreboard` | Each fill's edge versus the exchange reference, simulated or live | Read only |
| `get_autogap` | Auto-gap settings, position, P&L split and what the strategy is waiting for | Read only |
| `backtest_autogap` | Historical current and proposed total P&L before gas, sell counts and the replay period | Read only |
| `get_opportunities` | Ranked main-pool edges, watch-only cross-DEX routes by size, new pools and the scan time | Read only |
| `propose_autogap_change` | Current settings, proposed changes and their backtest when available | None. A human applies them. |
| `propose_limit_change` | Description of an on-chain limit change | None. The owner signs in MetaMask. |
| `get_ai_review` | Latest background AI review: trigger, risk level, observations, suggestions | Read only |
| `safety_check` | Token address checked against the mainnet whitelist, with look-alike warnings | Read only, local |

`cancel_order` is not exposed. Its name is in `DENIED_TOOLS` in [`server.ts`](server.ts). A call to it is refused before it reaches the engine.

The list is built from `TOOL_DEFINITIONS` in [`../agent/tools.ts`](../agent/tools.ts) on every `tools/list` call. A tool added there appears here automatically. It uses its English description from `ENGLISH_DESCRIPTIONS` in `server.ts`, or its original Chinese description if none exists yet. At startup the server logs any tool without an English description. **A new tool that changes engine state must be added to `DENIED_TOOLS`.**

Each `inputSchema` is the chat agent's strict schema, unchanged. Every field is listed as required, and optional fields accept `null`; leaving them out also works. Field descriptions inside the schemas are in Chinese. The English tool descriptions explain the fields. Validation and engine error messages also come from the engine in Chinese.

## Safety: nothing executes without a human click

- `draft_order` and `draft_rebalance` store drafts in the runner's memory. A draft becomes an order only when a human confirms it in the dashboard. Unconfirmed drafts expire after 15 minutes (`expiresAtMs`).
- `propose_autogap_change` and `propose_limit_change` only return a proposal to the calling agent. A human applies auto-gap settings in the dashboard. The contract owner checks a limit change in the owner panel and signs it in MetaMask.
- The server's `instructions` tell the calling agent the same thing, and tell it never to claim that an order was placed.
- The server holds no keys. It only calls the local engine API, with the `X-HSK-Local: 1` header.

Open **Orders → Pending drafts** in the dashboard to review an MCP order or each leg of a rebalance. Choose **Confirm** to activate that draft or **Discard** to remove it. For an MCP auto-gap proposal, enter the proposed values in the dashboard's auto-gap settings.

## Protocol

- Transport: stdio, one JSON-RPC 2.0 message per line.
- `initialize` echoes the client's protocol version if it is `2025-11-25`, `2025-06-18`, `2025-03-26` or `2024-11-05`. For any other version it answers `2025-06-18`. The only capability is `tools`.
- Methods: `initialize`, `ping`, `tools/list` and `tools/call`. Other methods get error `-32601`.
- Notifications, such as `notifications/initialized`, get no response, and a notification never runs a tool. Invalid JSON gets `-32700` with `id: null`. A batch (an array of messages) gets an array of responses.
- Validation errors, engine errors, `cancel_order` and unknown tools come back as a tool result with `isError: true`, so the calling model can read the message and correct its call. An unexpected error shows a generic message, and the details go to stderr.
- Requests run concurrently. Each response carries its request `id`. When stdin closes, the server answers the requests it has already read, then exits.

## Try it by hand

With the engine running, pipe a session into the server. In PowerShell:

```powershell
Set-Location -LiteralPath 'E:\HSK\engine'
@(
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual","version":"0"}}}'
  '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_market","arguments":{"asset":"WETH"}}}'
) | node src/mcp/server.ts
```

In bash:

```bash
cd /e/HSK/engine
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_market","arguments":{"asset":"WETH"}}}' \
  | node src/mcp/server.ts
```

Each response is one line of JSON. Response 3 holds the live WETH market record as JSON text.

## Module interface and tests

```ts
import { createMcpServer } from "./src/mcp/server.ts";

const server = createMcpServer({ backend, input, output, log });
await server.closed; // Resolves when input ends and every request read so far has been answered.
```

`backend` is any `AgentBackend`. `input` and `output` are any readable and writable streams. `log` receives log lines; by default they go to stderr. `listMcpTools()` returns the tool list that `tools/list` sends.

The tests run offline with a fake backend and in-memory streams:

```powershell
node --test "test/mcp/*.test.ts"
```
