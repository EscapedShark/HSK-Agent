# Codex task 09: wire the AI chat into the API and web UI, and add the owner panel (engine/)

## Goal
1. Expose the finished AI agent (`engine/src/agent/`) through `POST /api/agent/chat` and add the **对话** panel to the dashboard.
2. Add an **所有者面板** (owner panel) to the dashboard. The owner connects MetaMask and, after reviewing a clear summary, sends owner-only transactions to the deployed `AgentExecutor` from their own wallet:
   - pause / unpause;
   - change daily limits;
   - enable or disable a pool, or change per-pool caps;
   - withdraw a token to the owner.
   
   The page builds the transaction; MetaMask asks the owner to approve it. The server never holds or sees the owner's key.

## Context
- Read first:
  - `E:\HSK\docs\ARCHITECTURE.md`;
  - `engine/src/agent/README.md` (the agent API, tools, safety rules, `HttpAgentBackend`, redaction);
  - `engine/README.md` (API and web sections);
  - `engine/src/api/` and `engine/web/` (existing server, request guards `X-HSK-Local` and `Origin`, panels, `lib.js` helpers);
  - `E:\HSK\contracts\src\AgentExecutor.sol` (owner functions and their exact signatures, custom errors).
- Forge artifacts with the ABI: `E:\HSK\contracts\out\AgentExecutor.sol\AgentExecutor.json`. Put the owner-function subset of the ABI in `engine/web/executor-abi.js` with a source comment.
- The browser has no npm packages. Encode calldata in `lib.js` with a small, tested ABI encoder, covering only the types needed (address, bool, uint256, uint16, uint32, int24). Hardcode the function selectors, and verify each one in tests against keccak computed in the test. The `node:crypto` module lacks keccak, so use the selector values from the forge artifact's `methodIdentifiers`.
- The executor address comes from `EXECUTOR_ADDRESS` in the repo-root `.env`, exposed through a new read-only endpoint `GET /api/contract`. It returns `{ address, chainId, owner, operator, paused, dailyLimits, pools[] }`, read with plain JSON-RPC `eth_call` through the existing RPC client. It returns `{ address: null }` when unset.
- **File ownership.** Another Codex job is working in `engine/src/exec/`, `engine/src/runner/` and `engine/scripts/` in parallel.
  - You may modify `engine/src/api/**` and `engine/web/**`, and add tests under `engine/test/api/`.
  - You may add one section to `engine/README.md`.
  - Do not touch any other folder. In particular, do not modify `engine/src/agent/` (use its exported API) or `package.json` scripts.

## Hard constraints
- Zero npm dependencies. Node 24 type stripping for the server. Plain ES modules in the browser.
- **Chat endpoint** `POST /api/agent/chat`:
  - body `{ sessionId, message }`;
  - same POST guards as the other endpoints (`X-HSK-Local: 1`, same `Origin`);
  - if `OPENAI_API_KEY` is missing, return 503 `{ error: "OPENAI_API_KEY not set" }` with Chinese guidance text;
  - never echo the key; rely on the agent's redaction and add a server-side redaction pass on the response as defence in depth;
  - give the agent an in-process backend that calls the runner directly when the runner is running, or `HttpAgentBackend` against the same server otherwise. Pick the simplest correct option and explain why.
- **Chat panel**:
  - message list; input box; a "起草的订单" card rendered from tool results, with a **确认** button that calls the existing confirm endpoint (the LLM never confirms);
  - a visible notice: "AI 只能起草，确认必须由你点击";
  - a warning banner if the user pastes something that looks like a seed phrase or private key: block sending and tell them not to share it.
- **Owner panel**, allowed MetaMask methods: `eth_requestAccounts`, `eth_chainId`, `wallet_switchEthereumChain`, `wallet_addEthereumChain`, `eth_call`, `eth_sendTransaction`.
  - Before sending, verify all of:
    1. the connected account equals the contract `owner()`; otherwise show 你不是所有者 and disable buttons;
    2. the chain id matches the contract's chain;
    3. a confirmation dialog in the page shows the function, the human-readable parameters, the contract address, the network and the expected effect.
  - Withdraw defaults to the full balance shown, with an editable amount.
  - Show the transaction hash with an explorer link (`https://hsk.blockscout.com/tx/<hash>` on mainnet, `https://testnet-explorer.hskchain.net/tx/<hash>` on testnet). Refresh the contract state after confirmation, polling `eth_getTransactionReceipt` via MetaMask.
  - Never send without the in-page confirmation.

## Tests (`node:test`, offline)
- The ABI encoder against known vectors: compute expected calldata for each owner function with fixed arguments and compare. Selectors must match the forge artifact's `methodIdentifiers`.
- `/api/contract` with a fake RPC transport: unset address; decoded owner, operator and paused values.
- `/api/agent/chat`:
  - 503 without a key;
  - the guard rejects missing headers;
  - a fake agent returns a reply, and a draft from tool results is passed through for the confirm card;
  - a response containing a seed-phrase-like string is redacted.
- `lib.js` helpers for owner-panel validation: amount parsing with decimals, owner match, chain mismatch.

## Done when
1. `node --test "test/**/*.test.ts"` passes offline: all existing tests plus yours.
2. The README section "对话与所有者面板" explains setup (`OPENAI_API_KEY` in `.env`, `EXECUTOR_ADDRESS` after deploy) and how to use both panels.
3. Your final report lists the files, test output, and what you could not verify (live OpenAI, live MetaMask).
