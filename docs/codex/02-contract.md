# Codex task 02: AgentExecutor contract + Foundry tests (contracts/)

## Goal
Write the on-chain `AgentExecutor` contract, its Foundry tests and its deploy scripts in `E:\HSK\contracts`.

The contract holds the trading funds. A bot key ("operator") can only swap through it on whitelisted HSKSwap (Uniswap V3 fork) pools, within hard limits that only the owner (the user's MetaMask) can change.

## Context
- Hackathon project, HSK Chain Horizon Hackathon, AI Agent Trading track. The agent fills user orders on HSKSwap at better prices by exploiting HSKSwap's lag behind exchange prices.
- Read first: `E:\HSK\docs\PLAN.md` section 4 (the contract spec; follow it), sections 3 and 9; `E:\HSK\research\FINDINGS.md` sections 1, 5, 6 and 8.
- Other Codex jobs are working in parallel in `E:\HSK\engine\`. **Write only inside `E:\HSK\contracts\`.** Do not touch anything else.

## Hard constraints
1. Solidity 0.8.26. In `foundry.toml`: optimizer on, 200 runs, `evm_version = "shanghai"`.
2. No external libraries: no OpenZeppelin, no forge-std, no git submodules. Write the small pieces you need yourself:
   - safe ERC20 transfer that handles tokens returning no bool;
   - a reentrancy lock;
   - two-step ownership.
   
   Tests use a local minimal cheatcode interface (`test/utils/Vm.sol`, cheatcode address `0x7109709ECfa91a80626fF3989D68f67F5b1DD12D`) plus small assertion helpers. Forge's runner treats `test*` functions as tests and a revert as failure. This keeps the project offline and auditable.
3. Not upgradeable. No `delegatecall`, no arbitrary external calls, no approvals to third parties, no payable functions or `receive`.
4. Keep it readable: NatSpec on every external function, custom errors, events for every state change.

## Chain facts (HSK Chain mainnet, chain id 177)
- RPC `https://mainnet.hsk.xyz`. Public explorer is Blockscout: `https://hsk.blockscout.com`, API `https://hsk.blockscout.com/api/`.
- USDT `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029` (6 decimals). It is token1 in all three pools.

| Pool | Address | token0 | Notes |
|---|---|---|---|
| WHSK/USDT | `0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC` | WHSK `0xB210D2120d57b758EE163cFfb43e73728c471Cf1` (18) | fee 3000, tickSpacing 60 |
| WETH/USDT | `0xb92b79ed6b370D5cFee2E14B1D0983C258304C16` | WETH `0xefd4bC9afD210517803f293ABABd701CaeeCdfd0` (18) | |
| WBTC/USDT | `0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A` | WBTC `0x6119CA49a79f5825C8B345F8d7aC36B272565b14` (8) | |

  All three pools have `observationCardinality` 240, so `observe()` works for TWAP.
- HSKSwap QuoterV2: `0x1095A23A4812185344D9abd5143191D8a3A7E36f`, with `quoteExactInputSingle((tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96))`.
- APRO price feeds (AggregatorV3: `latestRoundData`, `decimals`, all 8 decimals):

| Feed | Address |
|---|---|
| ETH/USD | `0xbB091f3b515059b7A887eDcC73dC2a2Fa65E0242` |
| BTC/USD | `0x204ED500ab56A2E19B051561258E3A45c850360F` |
| HSK/USD | `0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b` |
| USDT/USD | `0x823d7f90f7A3498DB6595886b6B5dC95E6B0B7f3` |

  They are often 3–11 hours stale, so staleness handling matters.

## Contract spec
Follow PLAN section 4. The details below are binding.

**Roles**
- `owner` (two-step transfer) and `operator`.
- Only the owner can: change config, unpause, withdraw (always to `owner`), set the operator.
- The operator can: call `execute`, and `pause`. The owner can also `pause`.

**Storage per pool**
`PoolConfig { bool enabled; address asset; uint8 assetDecimals; bool assetIsToken0; uint256 maxAssetIn; uint256 maxUsdtIn; address oracle; uint32 maxOracleAge; uint16 maxOracleDevBps; uint32 twapWindow; int24 maxTwapDevTicks; }`

`setPool(pool, ...)` reads `token0`/`token1` from the pool, requires that exactly one of them is USDT, and reads `decimals()` from the asset.

**Global storage**
- `usdt` (immutable);
- optional `usdtUsdOracle` with its own max age; when it is stale or unset, treat USDT as $1;
- `maxSwapsPerDay`, `maxNotionalUsdtPerDay`;
- usage counters keyed by `block.timestamp / 1 days`.

**`execute(address pool, bool zeroForOne, uint256 amountIn, uint256 minAmountOut, uint256 deadline, bytes32 orderId, bytes32 reasonHash) returns (uint256 amountOut)`**

Modifiers: operator only, not paused, non-reentrant.

Steps, in order:
1. The pool is enabled.
2. `block.timestamp <= deadline`.
3. `amountIn` does not exceed the per-pool cap for the input token.
4. Daily swap count and daily USDT notional are within limits. Notional is the USDT leg: `amountIn` for a buy, `amountOut` for a sell. Check it after the swap for sells.
5. Call `pool.swap(address(this), zeroForOne, int256(amountIn), limit, abi.encode(pool))`, with `limit = MIN_SQRT_RATIO + 1` or `MAX_SQRT_RATIO - 1`. Set an `activePool` storage variable before the call and clear it after.
6. In `uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes data)`:
   - require `msg.sender == activePool` and that `data` decodes to the same pool;
   - pay exactly the positive delta of the expected input token;
   - require that the paid amount is at most `amountIn`.
7. `amountOut >= minAmountOut`.
8. **TWAP guard** (when `twapWindow > 0`): `observe([twapWindow, 0])` gives the average tick, rounding toward negative infinity as in Uniswap's OracleLibrary. Read `slot0().tick` after the swap and require `|tickAfter - avgTick| <= maxTwapDevTicks`.
9. **Oracle guard**:
   - Compute `execPriceE18` = USDT per whole asset unit, scaled by 1e18, from the actual amounts and decimals.
   - If the oracle is set and `block.timestamp - updatedAt <= maxOracleAge` and `answer > 0`: convert it to a USDT price (divide by USDT/USD when that feed is fresh). For a buy (USDT in), require `execPrice <= oracle * (10000 + dev) / 10000`; for a sell, require `execPrice >= oracle * (10000 - dev) / 10000`.
   - Otherwise skip the check and record `oracleUsed = false`.
10. Emit `Executed(orderId, pool, zeroForOne, amountIn, amountOut, execPriceE18, oraclePriceE18, oracleUsed, tickAfter, reasonHash)`.

**Other functions**
- Owner: `setOperator`, `setPool`, `disablePool`, `setDailyLimits`, `setUsdtOracle`, `unpause`, `withdraw(token, amount)`, `transferOwnership`, `acceptOwnership`.
- Owner or operator: `pause`.
- Views: `dailyUsage()` returns `(day, swaps, notionalUsdt)`.

**Custom errors**: `NotOwner`, `NotOperator`, `IsPaused`, `PoolNotEnabled`, `Expired`, `AmountTooLarge`, `DailySwapLimit`, `DailyNotionalLimit`, `InsufficientOutput`, `OracleDeviation`, `TwapDeviation`, `BadCallback`, `NotUsdtPool`, `ZeroAddress`, `TransferFailed`.

**Constants**: `MIN_SQRT_RATIO = 4295128739`, `MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342`.

## Tests

### `test/AgentExecutor.t.sol` (unit, no network)
Build mocks:
- `MockERC20` with mint and 6/8/18 decimals, plus a variant whose `transfer` returns nothing;
- `MockPool` that implements `token0`, `token1`, `slot0`, `observe`, and `swap` at a settable price and fee, calling back `uniswapV3SwapCallback`, with settable ticks and tick cumulatives;
- `MockAggregator` with settable answer, decimals and `updatedAt`.

Cover:
- happy-path buy and sell, and the event fields;
- `minAmountOut` failure leaves balances unchanged;
- oracle deviation reverts; a stale oracle is skipped with `oracleUsed = false`; the USDT/USD conversion;
- TWAP deviation reverts; `twapWindow = 0` disables the guard;
- access control: the operator cannot withdraw, withdraw always goes to the owner, two-step ownership works, the operator can pause but not unpause;
- paused `execute` reverts;
- per-token caps; daily count and notional limits, and their reset after `warp(+1 day)`;
- disabled or unknown pool; a callback from a non-pool, or outside a swap, reverts; `setPool` rejects a non-USDT pool;
- a fuzz test of `amountIn` within caps.

### `test/fork/AgentExecutor.fork.t.sol` (fork, run only when env `HSK_RPC_URL` is set)
Otherwise return early. Fork with `vm.createSelectFork(rpc, blockNumber)`.

Blocks:
- `30646775` (fixture block);
- `30182039` (WETH pool 2.96% below Binance);
- `30459839` (WBTC pool 4.68% below Binance).

Fund the executor in tests by `vm.prank(<pool address>)` and transferring a small amount of the pool's own USDT or asset to the executor (at most 200 USDT or equivalent). Document this in a comment.

For each of the three pools, buy and sell about 100 USDT through `execute` and assert `amountOut == QuoterV2.quoteExactInputSingle(...)` called in the same test before execution.

Check the TWAP and oracle guards against real pool and feed state. Use the real feed `updatedAt` and pick `maxOracleAge` so that the test is meaningful at each block.

## Scripts and config
- `foundry.toml`: `src = "src"`, `test = "test"`, `script = "script"`, `solc_version = "0.8.26"`, `[rpc_endpoints] hsk = "${HSK_RPC_URL}"`, `hsk_testnet = "${HSK_TESTNET_RPC_URL}"`. Add a commented example of Blockscout verification flags.
- `script/Deploy.s.sol`:
  - reads `OWNER_ADDRESS` and `OPERATOR_PRIVATE_KEY` from env and broadcasts with the operator key;
  - `owner` is set to `OWNER_ADDRESS` in the constructor, so the deployer has no owner powers;
  - configures the three pools with conservative defaults:

| Setting | Default |
|---|---|
| `maxUsdtIn` | 100 USDT |
| `maxAssetIn` | about $100: WETH 0.06e18, WBTC 0.0017e8, WHSK 1300e18 |
| `maxOracleAge` | 24 h |
| `maxOracleDevBps` | 300 |
| `twapWindow` | 600 |
| `maxTwapDevTicks` | 300 |
| `maxSwapsPerDay` | 50 |
| `maxNotionalUsdtPerDay` | 1000 USDT |

- `script/DeployTestnet.s.sol`: the same, with no pools (testnet has no HSKSwap), for rehearsing owner flows.
- `contracts/README.md`:
  - what the contract guarantees and what it does not;
  - every function;
  - PowerShell commands for `forge build`, `forge test`, fork tests (`$env:HSK_RPC_URL="https://mainnet.hsk.xyz"; forge test --match-path "test/fork/*"`), deploy, and verify on Blockscout;
  - a "threat model" section: leaked operator key, stale oracle, manipulated pool, owner key loss.

## Done when
1. All files exist, and the contract follows this spec. Note any deviation and the reason.
2. If `forge` is available in your sandbox, `forge build` and `forge test` (unit tests) pass. If `forge` is missing or cannot download solc offline, say so explicitly. Make sure the code is internally consistent. Do not claim it compiles unless you ran it.
3. Your final report lists the files, the commands run with their exact output, and any assumptions or open questions.
