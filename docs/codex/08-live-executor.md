# Codex task 08: real contract executor, bot key generation and live mode (engine/)

> **Update (second run).** A previous attempt created only `engine/src/exec/agentExecutorAbi.ts`, then stopped to ask about a test. Answers:
> 1. You may update `engine/test/runner/engine.test.ts`, but only the assertion that live mode prints "contract executor not implemented yet". It should now assert the new refusal, for example the missing-configuration or missing `--confirm-mainnet` messages.
> 2. Continue from the current state of the repository: keep or improve `agentExecutorAbi.ts` and build everything else below.
> 3. **Do not stop to ask questions.** Make the most reasonable choice consistent with this brief, and list every such choice in your final report.

## Goal
Make the engine able to execute real trades through the deployed `AgentExecutor` contract, safely, on three chains:
- a local Anvil fork;
- HSK testnet;
- HSK mainnet.

Deliver:
1. a bot-key generator;
2. a `ContractExecutor` that implements the existing `Executor` interface using **viem** (installed: `viem@2.58.7` in `engine/node_modules`);
3. `--mode live` in the runner, with strict pre-flight checks;
4. ops scripts to check the contract and balances.

Mainnet transactions will be launched by the human user, never automatically. Your code must make it hard to do anything by accident.

## Context
- Read first:
  - `E:\HSK\docs\ARCHITECTURE.md` (sections "一笔交易怎么走", "安全设计", "谁持有什么");
  - `E:\HSK\contracts\README.md`;
  - `E:\HSK\contracts\src\AgentExecutor.sol` (the `execute` signature, the `Executed` event, custom errors, owner/operator roles);
  - `engine/src/exec/types.ts` and `shadow.ts`;
  - `engine/src/runner/run.ts` and `engine.ts`;
  - `engine/src/orders/README.md`.
- Facts:
  - Forge artifacts are at `E:\HSK\contracts\out\AgentExecutor.sol\AgentExecutor.json`, which contains the ABI. Copy the ABI into `engine/src/exec/agentExecutorAbi.ts` as a `const` (`as const`) so the engine does not depend on the contracts build output at runtime. Note the source in a comment.
  - Mainnet: chain id 177, RPC `https://mainnet.hsk.xyz`, about 2 s blocks, gas price about 500 gwei. The JSON-RPC batch limit is about 50.
  - Testnet: chain id 133, RPC `https://testnet.hsk.xyz`.
  - Anvil: chain id from the fork (177), RPC `http://127.0.0.1:8545`.
- **APRO oracles refuse contract reads**, so the contract's oracle check is off by default. The engine, as an EOA, can read them. Keep recording them per fill, as shadow mode already does.
- **File ownership.** Another Codex job is changing `engine/src/api/` and `engine/web/` in parallel.
  - You may create or modify files under `engine/src/exec/`, `engine/src/runner/`, `engine/scripts/` and `engine/test/exec/`.
  - You may add scripts to `engine/package.json`, and add one section to `engine/README.md`.
  - Do not touch `src/api/`, `web/`, `orders/`, `autogap/`, `agent/` or `contracts/`.

## Hard constraints
- **Never print, log or return a private key.** Read `OPERATOR_PRIVATE_KEY` from the repo-root `E:\HSK\.env`, or from the process env, at the moment of creating the account. Redact any 64-hex string from errors.
- **Mainnet safety**: when the connected chain id is 177, `--mode live` requires the flag `--confirm-mainnet`, and prints a pre-flight summary first:
  - chain;
  - executor address;
  - owner and operator read from the contract;
  - the operator address derived from the key, which must equal the contract's `operator()`;
  - operator HSK balance;
  - contract balances and pool configs read from chain;
  - paused state;
  - daily limits.
  
  Abort on any mismatch.
- A per-process notional cap `--max-notional-usdt` (default 100) on top of the contract limits. Track it in the runner and refuse once exceeded.
- **Every send is preceded by a `simulateContract`** of `execute(...)` against the latest block. If simulation reverts, decode the custom error name (for example `InsufficientOutput`, `DailySwapLimit`, `TwapDeviation`), record it, and do not send.
- Only one transaction in flight. Manage the nonce explicitly. Set the gas limit to the estimate × 1.3, capped at 600,000. Wait up to 60 s for the receipt.
- Parse the `Executed` event from the receipt for the actual `amountOut`. Record `txHash`, block, gas used and fee.
- Three consecutive failed sends (reverts or timeouts) set the risk state to blocked and stop live trading until restart.
- Zero new npm dependencies beyond viem. Node 24 type stripping rules: erasable syntax only, `import type`, `.ts` extensions.

## Deliverables

### `scripts/keygen.ts`
Run as `node scripts/keygen.ts`.
- Generates a fresh private key with viem (`generatePrivateKey`, `privateKeyToAccount`).
- Writes `OPERATOR_PRIVATE_KEY=0x…` into `E:\HSK\.env`. Create `.env` from `.env.example` if it is missing.
- Prints only the address.
- Refuses to overwrite an existing non-empty key unless `--force`, in which case it moves the old line into a commented backup line `# OLD_OPERATOR_PRIVATE_KEY_<timestamp>=...`, so nothing is lost silently.
- Prints a reminder: fund this address with HSK only; never send USDT here; never share `.env`.

### `src/exec/contract.ts`
`createContractExecutor({ rpcUrl, chainId, executorAddress, privateKeySource, maxNotionalUsdt, ... }): Executor`
- Maps the engine's order side and asset to `zeroForOne`:
  - every pool has asset = token0 and USDT = token1;
  - a buy (USDT in) is `zeroForOne = false`;
  - a sell is `true`.
  
  Verify this against `POOLS` in `src/config.ts` and the contract.
- `deadline` = now + 120 s.
- `orderId` = keccak256 of the engine order id; `reasonHash` = the decision hash already computed by the runner.
- Results go through the same fill-recording path as shadow fills, with `simulated: false`, `txHash`, and evidence `"mainnet live"` / `"testnet"` / `"anvil fork"` according to the chain.

### `src/exec/preflight.ts`
Reusable checks used by the runner and by the next script.

### `scripts/check-executor.ts`
Run as `node scripts/check-executor.ts [--rpc ...] [--executor 0x...]`.
- Prints contract state: owner, operator, paused, daily usage and limits, pool configs, token balances of the executor, and the operator's HSK balance.
- Read-only.

### Runner: `--mode live`
Flags: `--rpc <url>` (default from `HSK_RPC_URL` or mainnet), `--executor <address>` (default `EXECUTOR_ADDRESS` from `.env`), `--confirm-mainnet`, `--max-notional-usdt`.
- Live mode uses the `ContractExecutor`. Everything else (monitor, decisions, state, API) stays the same.
- Mode B and user orders share the contract balance. Before each trade, check that the contract's actual token balance covers `amountIn`; otherwise skip with reason `INSUFFICIENT_CONTRACT_BALANCE`.

### `scripts/anvil-e2e.ps1` (PowerShell) and `docs`-style instructions in the README
A step-by-step local end-to-end rehearsal:
1. Start `anvil --fork-url https://mainnet.hsk.xyz`. The Foundry binaries are at `%USERPROFILE%\.foundry\bin\`.
2. Deploy with `forge script` using Anvil's default key #0 as the operator, with the owner set to Anvil key #1's address.
3. Fund the executor with USDT by `anvil_impersonateAccount` on the WETH/USDT pool and transferring 100 USDT. This works only on the local fork.
4. Run the runner in live mode against Anvil.
5. Draft and confirm an order through the API.
6. Check that a real (fork) transaction happened and the scoreboard shows it.

You cannot run Anvil in your sandbox (no network). Write it carefully; the reviewer will run it.

## Tests (`node:test`, offline)
Use a fake viem transport, or `custom()` transport stubs.
- zeroForOne mapping; deadline; orderId hashing;
- simulation revert → no send, and error decoding by name;
- the nonce and single-in-flight rule; receipt parsing of `Executed` (build a log with viem `encodeEventTopics` / `encodeAbiParameters`);
- the notional cap; three failures block;
- pre-flight mismatches abort: wrong chain, wrong operator, paused, missing code;
- mainnet without `--confirm-mainnet` refuses;
- keygen never prints the key, and `--force` backup behaviour (use a temp directory);
- secrets are redacted in error messages.

## Done when
1. `node --test "test/**/*.test.ts"` passes offline: all existing tests plus yours.
2. `engine/README.md` has a "真实交易（live mode）" section covering keygen, check-executor, testnet and mainnet runbooks with the exact commands, and the anvil e2e rehearsal.
3. Your final report lists the files, test output, every safety check implemented, and anything you could not verify.
