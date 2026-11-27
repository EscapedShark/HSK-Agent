// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {AgentExecutor, IAggregatorV3, IERC20, IUniswapV3Pool} from "../../src/AgentExecutor.sol";
import {TestAssertions, Vm} from "../utils/Vm.sol";

interface IForkToken is IERC20 {
    /// @notice Returns the token balance at the account.
    function balanceOf(address account) external view returns (uint256);
}

interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    /// @notice Simulates the swap and returns its exact-input output.
    function quoteExactInputSingle(QuoteExactInputSingleParams calldata params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

contract AgentExecutorForkTest is TestAssertions {
    uint256 private constant FIXTURE_BLOCK = 30646775;
    uint256 private constant WETH_GAP_BLOCK = 30182039;
    uint256 private constant WBTC_GAP_BLOCK = 30459839;
    uint256 private constant BUY_AMOUNT = 100e6;
    uint32 private constant TWAP_WINDOW = 600;
    address private constant OPERATOR = address(0xA11CE);
    address private constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    address private constant QUOTER = 0x1095A23A4812185344D9abd5143191D8a3A7E36f;
    address private constant USDT_ORACLE = 0x823d7f90f7A3498DB6595886b6B5dC95E6B0B7f3;
    address private constant WHSK_POOL = 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC;
    address private constant WETH_POOL = 0xb92b79ed6b370D5cFee2E14B1D0983C258304C16;
    address private constant WBTC_POOL = 0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A;
    address private constant HSK_ORACLE = 0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b;
    address private constant ETH_ORACLE = 0xbB091f3b515059b7A887eDcC73dC2a2Fa65E0242;
    address private constant BTC_ORACLE = 0x204ED500ab56A2E19B051561258E3A45c850360F;
    bytes32 private constant EXECUTED_TOPIC =
        keccak256("Executed(bytes32,address,bool,uint256,uint256,uint256,uint256,bool,int24,bytes32)");

    struct ExecutedData {
        bool zeroForOne;
        uint256 amountIn;
        uint256 amountOut;
        uint256 execPriceE18;
        uint256 oraclePriceE18;
        bool oracleUsed;
        int24 tickAfter;
        bytes32 reasonHash;
    }

    function testForkFixtureWhskQuotes() public {
        if (!_selectFork(FIXTURE_BLOCK)) return;
        _checkRoundTrip(WHSK_POOL, 0xB210D2120d57b758EE163cFfb43e73728c471Cf1);
    }

    function testForkFixtureWethQuotes() public {
        if (!_selectFork(FIXTURE_BLOCK)) return;
        _checkRoundTrip(WETH_POOL, 0xefd4bC9afD210517803f293ABABd701CaeeCdfd0);
    }

    function testForkFixtureWbtcQuotes() public {
        if (!_selectFork(FIXTURE_BLOCK)) return;
        _checkRoundTrip(WBTC_POOL, 0x6119CA49a79f5825C8B345F8d7aC36B272565b14);
    }

    function testForkFixtureRealWhskAndUsdtOracles() public {
        if (!_selectFork(FIXTURE_BLOCK)) return;
        _checkOracle(WHSK_POOL, HSK_ORACLE);
    }

    function testForkHistoricalWethBuyAndOracle() public {
        if (!_selectFork(WETH_GAP_BLOCK)) return;
        _checkOracle(WETH_POOL, ETH_ORACLE);
    }

    function testForkHistoricalWbtcBuyAndOracle() public {
        if (!_selectFork(WBTC_GAP_BLOCK)) return;
        _checkOracle(WBTC_POOL, BTC_ORACLE);
    }

    /// Documents real mainnet behaviour: APRO refuses contract reads ("No access"), so with the
    /// oracle configured and an impossibly strict 0 bps band, the trade still succeeds and the
    /// Executed event records oracleUsed = false. The guard fails open; TWAP and minAmountOut still apply.
    function testForkAproDeniesExecutorReadsSoGuardIsSkipped() public {
        if (!_selectFork(FIXTURE_BLOCK)) return;
        (bool directOk,) = ETH_ORACLE.staticcall(abi.encodeWithSelector(IAggregatorV3.latestRoundData.selector));
        assertFalse(directOk); // this test contract is not allowlisted either
        AgentExecutor executor = _deploy(WETH_POOL);
        _fundUsdt(WETH_POOL, executor, BUY_AMOUNT);
        address asset = IUniswapV3Pool(WETH_POOL).token0();
        uint256 buyQuote = _quote(WETH_POOL, USDT, asset, BUY_AMOUNT);
        _setPool(executor, WETH_POOL, ETH_ORACLE, type(uint32).max, 0, 0, 0);
        vm.recordLogs();
        assertEq(_execute(executor, WETH_POOL, false, BUY_AMOUNT, buyQuote), buyQuote);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(executor) || logs[i].topics[0] != EXECUTED_TOPIC) continue;
            ExecutedData memory entry = abi.decode(logs[i].data, (ExecutedData));
            assertFalse(entry.oracleUsed);
            assertEq(entry.oraclePriceE18, 0);
            found = true;
        }
        assertTrue(found);
    }

    function testForkFixtureTwapRejectsSameBlockMove() public {
        if (!_selectFork(FIXTURE_BLOCK)) return;
        AgentExecutor executor = _deploy(WETH_POOL);
        _fundUsdt(WETH_POOL, executor, 2 * BUY_AMOUNT);
        address asset = IUniswapV3Pool(WETH_POOL).token0();
        int24 tickBefore = _spotTick(WETH_POOL);
        uint256 buyQuote = _quote(WETH_POOL, USDT, asset, BUY_AMOUNT);
        assertEq(_execute(executor, WETH_POOL, false, BUY_AMOUNT, buyQuote), buyQuote);
        int24 movedTick = _spotTick(WETH_POOL);
        assertTrue(movedTick > tickBefore);

        // Sell if the first buy left the spot below TWAP; otherwise continue buying.
        // Both trades use the same fork timestamp, so the first trade adds no time to the TWAP.
        bool sell = movedTick < _twapTick(WETH_POOL);
        uint256 amountIn = sell ? buyQuote : BUY_AMOUNT;
        uint256 nextQuote = _quote(WETH_POOL, sell ? asset : USDT, sell ? USDT : asset, amountIn);
        _setPool(executor, WETH_POOL, address(0), 0, 0, TWAP_WINDOW, 0);
        vm.expectRevert(AgentExecutor.TwapDeviation.selector);
        _execute(executor, WETH_POOL, sell, amountIn, nextQuote);
        assertEq(int256(_spotTick(WETH_POOL)), int256(movedTick));

        _setPool(executor, WETH_POOL, address(0), 0, 0, TWAP_WINDOW, type(int24).max);
        assertEq(_execute(executor, WETH_POOL, sell, amountIn, nextQuote), nextQuote);
    }

    function _selectFork(uint256 blockNumber) private returns (bool) {
        string memory rpc = vm.envOr("HSK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return false;
        vm.createSelectFork(rpc, blockNumber);
        return true;
    }

    function _checkRoundTrip(address pool, address asset) private {
        assertEq(IUniswapV3Pool(pool).token0(), asset);
        assertEq(IUniswapV3Pool(pool).token1(), USDT);
        AgentExecutor executor = _deploy(pool);
        _fundUsdt(pool, executor, BUY_AMOUNT);

        uint256 buyQuote = _quote(pool, USDT, asset, BUY_AMOUNT);
        assertTrue(buyQuote > 0);
        assertEq(_execute(executor, pool, false, BUY_AMOUNT, buyQuote), buyQuote);
        assertEq(IForkToken(asset).balanceOf(address(executor)), buyQuote);
        assertEq(IForkToken(USDT).balanceOf(address(executor)), 0);

        uint256 sellQuote = _quote(pool, asset, USDT, buyQuote);
        assertTrue(sellQuote >= 95e6 && sellQuote <= 105e6);
        assertEq(_execute(executor, pool, true, buyQuote, sellQuote), sellQuote);
        assertEq(IForkToken(asset).balanceOf(address(executor)), 0);
        assertEq(IForkToken(USDT).balanceOf(address(executor)), sellQuote);
    }

    function _checkOracle(address pool, address assetOracle) private {
        AgentExecutor executor = _deploy(pool);
        _fundUsdt(pool, executor, BUY_AMOUNT);
        (uint256 oraclePrice, uint32 assetAge) = _readReferencePrice(executor, assetOracle);
        address asset = IUniswapV3Pool(pool).token0();
        uint256 assetScale = 1e12 * 10 ** uint256(IForkToken(asset).decimals());
        uint256 buyQuote = _quote(pool, USDT, asset, BUY_AMOUNT);
        assertTrue(buyQuote > 0);
        uint256 buyPrice = BUY_AMOUNT * assetScale / buyQuote;
        uint16 buyDeviation = _requiredBuyDeviation(buyPrice, oraclePrice);

        if (buyDeviation > 0) {
            _setPool(executor, pool, assetOracle, assetAge, buyDeviation - 1, 0, 0);
            vm.expectRevert(AgentExecutor.OracleDeviation.selector);
            _execute(executor, pool, false, BUY_AMOUNT, buyQuote);
        }

        _setPool(executor, pool, assetOracle, assetAge, buyDeviation, 0, 0);
        vm.recordLogs();
        assertEq(_execute(executor, pool, false, BUY_AMOUNT, buyQuote), buyQuote);
        _assertOracleLog(executor, buyPrice, oraclePrice);

        if (buyDeviation == 0) {
            // A buy at or below the reference passes at zero deviation. The round-trip
            // spread makes the reverse sell adverse, so it must fail the same setting.
            uint256 sellQuote = _quote(pool, asset, USDT, buyQuote);
            assertTrue(sellQuote * assetScale / buyQuote < oraclePrice);
            vm.expectRevert(AgentExecutor.OracleDeviation.selector);
            _execute(executor, pool, true, buyQuote, sellQuote);
        }
    }

    function _requiredBuyDeviation(uint256 buyPrice, uint256 oraclePrice) private pure returns (uint16) {
        if (buyPrice <= oraclePrice) return 0;
        uint256 bps = ((buyPrice - oraclePrice) * 10_000 + oraclePrice - 1) / oraclePrice;
        assertTrue(bps <= 10_000);
        return uint16(bps);
    }

    function _readReferencePrice(AgentExecutor executor, address assetOracle)
        private
        returns (uint256 oraclePrice, uint32 assetAge)
    {
        (uint256 assetUsdE18, uint32 age) = _readFeed(assetOracle);
        (uint256 usdtUsdE18, uint32 usdtAge) = _readFeed(USDT_ORACLE);
        executor.setUsdtOracle(USDT_ORACLE, usdtAge);
        return (assetUsdE18 * 1e18 / usdtUsdE18, age);
    }

    /// @dev APRO feeds on HSK Chain are access-controlled: they answer externally owned accounts
    /// (msg.sender == tx.origin) but revert "No access" for contracts that are not allowlisted,
    /// which includes AgentExecutor on mainnet (see testForkAproDeniesExecutorReadsSoGuardIsSkipped).
    /// To exercise the oracle guard with real numbers, the test reads the feed as an EOA and then
    /// mocks the same answer for contract callers, which simulates an allowlisted executor.
    function _readFeed(address feed) private returns (uint256 usdPriceE18, uint32 age) {
        address reader = address(0xBEEF);
        vm.startPrank(reader, reader);
        (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound) =
            IAggregatorV3(feed).latestRoundData();
        uint8 feedDecimals = IAggregatorV3(feed).decimals();
        vm.stopPrank();
        assertTrue(answer > 0 && updatedAt > 0 && updatedAt <= block.timestamp);
        vm.mockCall(
            feed,
            abi.encodeWithSelector(IAggregatorV3.latestRoundData.selector),
            abi.encode(roundId, answer, startedAt, updatedAt, answeredInRound)
        );
        vm.mockCall(feed, abi.encodeWithSelector(IAggregatorV3.decimals.selector), abi.encode(uint256(feedDecimals)));
        usdPriceE18 = uint256(answer) * 1e18 / 10 ** uint256(feedDecimals);
        assertTrue(usdPriceE18 > 0 && block.timestamp - updatedAt <= type(uint32).max);
        // The age sits exactly on the configured freshness boundary at this fork block.
        age = uint32(block.timestamp - updatedAt);
    }

    function _assertOracleLog(AgentExecutor executor, uint256 executionPrice, uint256 oraclePrice) private {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(executor) || logs[i].topics[0] != EXECUTED_TOPIC) continue;
            ExecutedData memory entry = abi.decode(logs[i].data, (ExecutedData));
            assertTrue(entry.oracleUsed);
            assertEq(entry.execPriceE18, executionPrice);
            assertEq(entry.oraclePriceE18, oraclePrice);
            return;
        }
        revert("Executed event missing");
    }

    function _spotTick(address pool) private view returns (int24 tick) {
        (, tick,,,,,) = IUniswapV3Pool(pool).slot0();
    }

    function _twapTick(address pool) private view returns (int24 tick) {
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = TWAP_WINDOW;
        (int56[] memory cumulatives,) = IUniswapV3Pool(pool).observe(secondsAgos);
        int56 delta = cumulatives[1] - cumulatives[0];
        int56 period = int56(uint56(TWAP_WINDOW));
        tick = int24(delta / period);
        if (delta < 0 && delta % period != 0) --tick;
    }

    function _quote(address pool, address tokenIn, address tokenOut, uint256 amountIn)
        private
        returns (uint256 amountOut)
    {
        IQuoterV2.QuoteExactInputSingleParams memory params = IQuoterV2.QuoteExactInputSingleParams({
            tokenIn: tokenIn, tokenOut: tokenOut, amountIn: amountIn, fee: IUniswapV3Pool(pool).fee(), sqrtPriceLimitX96: 0
        });
        (amountOut,,,) = IQuoterV2(QUOTER).quoteExactInputSingle(params);
    }

    function _deploy(address pool) private returns (AgentExecutor executor) {
        AgentExecutor.PoolSettings[] memory pools = new AgentExecutor.PoolSettings[](0);
        executor = new AgentExecutor(address(this), OPERATOR, USDT, pools, 10, 1000e6);
        _setPool(executor, pool, address(0), 0, 0, 0, 0);
    }

    function _setPool(
        AgentExecutor executor,
        address pool,
        address oracle,
        uint32 age,
        uint16 oracleDeviation,
        uint32 twapWindow,
        int24 twapDeviation
    ) private {
        executor.setPool(pool, true, type(uint128).max, BUY_AMOUNT, oracle, age, oracleDeviation, twapWindow, twapDeviation);
    }

    function _fundUsdt(address pool, AgentExecutor executor, uint256 amount) private {
        assertTrue(amount <= 200e6);
        // Debit up to 200 USDT from the pool's own token balance on this local fork.
        // The impersonation only seeds the executor, and the pool's pricing state stays intact.
        vm.prank(pool);
        (bool success, bytes memory result) = USDT.call(abi.encodeCall(IERC20.transfer, (address(executor), amount)));
        assertTrue(success && (result.length == 0 || abi.decode(result, (bool))));
        assertEq(IForkToken(USDT).balanceOf(address(executor)), amount);
    }

    function _execute(
        AgentExecutor executor,
        address pool,
        bool zeroForOne,
        uint256 amountIn,
        uint256 minAmountOut
    ) private returns (uint256) {
        vm.prank(OPERATOR);
        return executor.execute(pool, zeroForOne, amountIn, minAmountOut, block.timestamp, bytes32(0), bytes32(0));
    }
}
