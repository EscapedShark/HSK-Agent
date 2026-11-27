// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {AgentExecutor} from "../src/AgentExecutor.sol";
import {MockAggregator, MockERC20, MockNoReturnERC20, MockPool} from "./mocks/Mocks.sol";
import {TestAssertions} from "./utils/Vm.sol";

abstract contract AgentExecutorFixture is TestAssertions {
    address internal constant OWNER = address(0xA11CE);
    address internal constant OPERATOR = address(0xB07);
    address internal constant NEXT_OWNER = address(0xB0B);
    uint256 internal constant MAX_USDT_IN = 100e6;
    uint256 internal constant MAX_ASSET_IN = 50e18;
    uint256 internal constant DAILY_NOTIONAL = 1_000e6;
    uint32 internal constant ORACLE_AGE = 24 hours;
    uint16 internal constant ORACLE_DEV = 300;
    uint32 internal constant TWAP_WINDOW = 600;
    int24 internal constant TWAP_DEV = 10;
    bytes32 internal constant ORDER_ID = keccak256("order-1");
    bytes32 internal constant REASON_HASH = keccak256("price target reached");

    AgentExecutor internal executor;
    MockERC20 internal usdt;
    MockERC20 internal asset;
    MockAggregator internal oracle;
    MockPool internal pool;

    function setUp() public {
        vm.warp(10 days);
        usdt = new MockERC20(6);
        asset = new MockERC20(18);
        oracle = new MockAggregator(8);
        oracle.setRound(2e8, block.timestamp);
        pool = new MockPool(address(asset), address(usdt), true);
        pool.setMarket(2e18, 3_000, 82);
        pool.setTickCumulatives(0, 48_000);

        AgentExecutor.PoolSettings[] memory pools = new AgentExecutor.PoolSettings[](1);
        pools[0] = AgentExecutor.PoolSettings({
            pool: address(pool),
            enabled: true,
            maxAssetIn: MAX_ASSET_IN,
            maxUsdtIn: MAX_USDT_IN,
            oracle: address(oracle),
            maxOracleAge: ORACLE_AGE,
            maxOracleDevBps: ORACLE_DEV,
            twapWindow: TWAP_WINDOW,
            maxTwapDevTicks: TWAP_DEV
        });
        executor = new AgentExecutor(OWNER, OPERATOR, address(usdt), pools, 50, DAILY_NOTIONAL);
        usdt.mint(address(executor), DAILY_NOTIONAL);
        asset.mint(address(executor), 500e18);
        usdt.mint(address(pool), 10_000e6);
        asset.mint(address(pool), 5_000e18);
    }

    function _execute(MockPool target, bool zeroForOne, uint256 amountIn, uint256 minAmountOut)
        internal
        returns (uint256)
    {
        vm.prank(OPERATOR);
        return executor.execute(address(target), zeroForOne, amountIn, minAmountOut, type(uint256).max, ORDER_ID, REASON_HASH);
    }

    function _configureGuards(address priceFeed, uint32 twapWindow, int24 maxTwapDevTicks) internal {
        vm.prank(OWNER);
        executor.setPool(
            address(pool), true, MAX_ASSET_IN, MAX_USDT_IN, priceFeed, ORACLE_AGE, ORACLE_DEV, twapWindow, maxTwapDevTicks
        );
    }

    function _setDailyLimits(uint256 swaps, uint256 notional) internal {
        vm.prank(OWNER);
        executor.setDailyLimits(swaps, notional);
    }

    function _assertUsage(uint256 expectedDay, uint256 expectedSwaps, uint256 expectedNotional) internal view {
        (uint256 day, uint256 swaps, uint256 notional) = executor.dailyUsage();
        assertEq(day, expectedDay);
        assertEq(swaps, expectedSwaps);
        assertEq(notional, expectedNotional);
    }
}

contract AgentExecutorExecutionTest is AgentExecutorFixture {
    struct ExpectedExecution {
        bool zeroForOne;
        uint256 amountIn;
        uint256 amountOut;
        uint256 execPrice;
        uint256 oraclePrice;
        bool oracleUsed;
        int24 tick;
    }

    event Executed(
        bytes32 indexed orderId,
        address indexed pool,
        bool zeroForOne,
        uint256 amountIn,
        uint256 amountOut,
        uint256 execPriceE18,
        uint256 oraclePriceE18,
        bool oracleUsed,
        int24 tickAfter,
        bytes32 reasonHash
    );

    function testBuyAndSellEmitExecutionDetails() external {
        uint256 bought = 49.85e18;
        _expectExecution(pool, ExpectedExecution(false, 100e6, bought, 100e6 * uint256(1e30) / bought, 2e18, true, 82));
        assertEq(_execute(pool, false, 100e6, bought), bought);
        assertEq(usdt.balanceOf(address(executor)), 900e6);
        assertEq(asset.balanceOf(address(executor)), 500e18 + bought);
        assertEq(usdt.balanceOf(address(pool)), 10_100e6);

        uint256 sold = 99.7e6;
        _expectExecution(pool, ExpectedExecution(true, 50e18, sold, sold * 1e30 / 50e18, 2e18, true, 82));
        assertEq(_execute(pool, true, 50e18, sold), sold);
        assertEq(usdt.balanceOf(address(executor)), 900e6 + sold);
        assertEq(asset.balanceOf(address(executor)), 450e18 + bought);
        assertEq(asset.balanceOf(address(pool)), 5_050e18 - bought);
        _assertUsage(10, 2, 100e6 + sold);
    }

    function testMinOutputRevertsWithoutChangingBalancesOrUsage() external {
        vm.expectRevert(AgentExecutor.InsufficientOutput.selector);
        _execute(pool, false, 100e6, 49.85e18 + 1);

        assertEq(usdt.balanceOf(address(executor)), DAILY_NOTIONAL);
        assertEq(asset.balanceOf(address(executor)), 500e18);
        assertEq(usdt.balanceOf(address(pool)), 10_000e6);
        assertEq(asset.balanceOf(address(pool)), 5_000e18);
        _assertUsage(10, 0, 0);
    }

    function testPartialBuyUsesPaidInputForPriceAndRequestedInputForUsage() external {
        pool.setFillBps(5_000);
        uint256 bought = 24.925e18;
        _expectExecution(pool, ExpectedExecution(false, 100e6, bought, 50e6 * uint256(1e30) / bought, 2e18, true, 82));
        assertEq(_execute(pool, false, 100e6, bought), bought);
        assertEq(usdt.balanceOf(address(executor)), 950e6);
        _assertUsage(10, 1, 100e6);
    }

    function testEightDecimalAssetWithUsdtAsTokenZero() external {
        MockERC20 bitcoin = new MockERC20(8);
        MockPool reversedPool = new MockPool(address(usdt), address(bitcoin), false);
        reversedPool.setMarket(50_000e18, 3_000, -170);
        bitcoin.mint(address(reversedPool), 1e8);
        usdt.mint(address(reversedPool), 10_000e6);
        oracle.setRound(50_000e8, block.timestamp);
        vm.prank(OWNER);
        executor.setPool(address(reversedPool), true, 1e8, 100e6, address(oracle), ORACLE_AGE, ORACLE_DEV, 0, 0);

        uint256 bought = 199_400;
        _expectExecution(
            reversedPool, ExpectedExecution(true, 100e6, bought, 100e6 * uint256(1e20) / bought, 50_000e18, true, -170)
        );
        assertEq(_execute(reversedPool, true, 100e6, bought), bought);
        uint256 sold = reversedPool.quote(false, bought);
        assertEq(_execute(reversedPool, false, bought, sold), sold);
        assertEq(bitcoin.balanceOf(address(executor)), 0);
        _assertUsage(10, 2, 100e6 + sold);
    }

    function testStaleOracleIsSkippedAndRecorded() external {
        oracle.setRound(1e8, block.timestamp - ORACLE_AGE - 1);
        uint256 bought = 49.85e18;
        _expectExecution(pool, ExpectedExecution(false, 100e6, bought, 100e6 * uint256(1e30) / bought, 0, false, 82));
        assertEq(_execute(pool, false, 100e6, bought), bought);
    }

    function testFreshUsdtOracleConvertsUsdPriceAndStaleFeedFallsBackToPeg() external {
        MockAggregator peg = new MockAggregator(6);
        peg.setRound(800_000, block.timestamp);
        vm.prank(OWNER);
        executor.setUsdtOracle(address(peg), 1 hours);
        pool.setMarket(2.45e18, 3_000, 82);

        uint256 quote = pool.quote(false, 100e6);
        assertTrue(quote > 0);
        _expectExecution(pool, ExpectedExecution(false, 100e6, quote, 100e6 * uint256(1e30) / quote, 2.5e18, true, 82));
        assertEq(_execute(pool, false, 100e6, quote), quote);

        peg.setRound(800_000, block.timestamp - 1 hours - 1);
        vm.expectRevert(AgentExecutor.OracleDeviation.selector);
        _execute(pool, false, 100e6, quote);
    }

    function _expectExecution(MockPool target, ExpectedExecution memory expected) private {
        vm.expectEmit(true, true, false, true, address(executor));
        emit Executed(
            ORDER_ID,
            address(target),
            expected.zeroForOne,
            expected.amountIn,
            expected.amountOut,
            expected.execPrice,
            expected.oraclePrice,
            expected.oracleUsed,
            expected.tick,
            REASON_HASH
        );
    }
}

contract AgentExecutorGuardTest is AgentExecutorFixture {
    function testOracleRejectsExpensiveBuysAndCheapSells() external {
        pool.setMarket(3e18, 3_000, 82);
        vm.expectRevert(AgentExecutor.OracleDeviation.selector);
        _execute(pool, false, 100e6, 0);

        pool.setMarket(1e18, 3_000, 82);
        vm.expectRevert(AgentExecutor.OracleDeviation.selector);
        _execute(pool, true, 50e18, 0);
        _assertUsage(10, 0, 0);
    }

    function testOracleAllowsBetterBuyAndSellPrices() external {
        pool.setMarket(1e18, 3_000, 82);
        assertEq(_execute(pool, false, 100e6, 0), 99.7e18);

        pool.setMarket(3e18, 3_000, 82);
        assertEq(_execute(pool, true, 50e18, 0), 149.55e6);
    }

    function testOracleIsFreshAtMaxAge() external {
        oracle.setRound(1e8, block.timestamp - ORACLE_AGE);
        vm.expectRevert(AgentExecutor.OracleDeviation.selector);
        _execute(pool, false, 100e6, 0);
    }

    function testTwapDeviationAndDisabledWindow() external {
        pool.setMarket(2e18, 3_000, 91);
        vm.expectRevert(AgentExecutor.TwapDeviation.selector);
        _execute(pool, false, 100e6, 0);

        _configureGuards(address(oracle), 0, 0);
        assertEq(_execute(pool, false, 100e6, 0), 49.85e18);
    }

    function testTwapRoundsNegativeTicksDown() external {
        pool.setTickCumulatives(0, -601);
        pool.setMarket(2e18, 3_000, -1);
        _configureGuards(address(oracle), 600, 0);
        vm.expectRevert(AgentExecutor.TwapDeviation.selector);
        _execute(pool, false, 100e6, 0);

        pool.setMarket(2e18, 3_000, -2);
        assertEq(_execute(pool, false, 100e6, 0), 49.85e18);
    }

    function testExpiredDeadline() external {
        vm.expectRevert(AgentExecutor.Expired.selector);
        vm.prank(OPERATOR);
        executor.execute(address(pool), false, 100e6, 0, block.timestamp - 1, ORDER_ID, REASON_HASH);
    }

    function testDeadlineAllowsTimestampEquality() external {
        vm.prank(OPERATOR);
        uint256 amountOut = executor.execute(address(pool), false, 100e6, 0, block.timestamp, ORDER_ID, REASON_HASH);
        assertEq(amountOut, 49.85e18);
    }

    function testPerTokenCaps() external {
        vm.expectRevert(AgentExecutor.AmountTooLarge.selector);
        _execute(pool, false, MAX_USDT_IN + 1, 0);

        vm.expectRevert(AgentExecutor.AmountTooLarge.selector);
        _execute(pool, true, MAX_ASSET_IN + 1, 0);
    }

    function testDailySwapLimitAndReset() external {
        _setDailyLimits(1, DAILY_NOTIONAL);
        _execute(pool, false, 10e6, 0);
        vm.expectRevert(AgentExecutor.DailySwapLimit.selector);
        _execute(pool, false, 10e6, 0);
        _assertUsage(10, 1, 10e6);

        vm.warp(block.timestamp + 1 days);
        _assertUsage(11, 0, 0);
        _execute(pool, false, 10e6, 0);
        _assertUsage(11, 1, 10e6);
    }

    function testDailyBuyNotionalLimitAndReset() external {
        _setDailyLimits(50, 60e6);
        _execute(pool, false, 50e6, 0);
        vm.expectRevert(AgentExecutor.DailyNotionalLimit.selector);
        _execute(pool, false, 11e6, 0);
        _assertUsage(10, 1, 50e6);

        vm.warp(block.timestamp + 1 days);
        _assertUsage(11, 0, 0);
        _execute(pool, false, 60e6, 0);
        _assertUsage(11, 1, 60e6);
    }

    function testDailySellNotionalLimitUsesOutputAndRevertsEntireSwap() external {
        _setDailyLimits(50, 99e6);
        vm.expectRevert(AgentExecutor.DailyNotionalLimit.selector);
        _execute(pool, true, 50e18, 0);
        assertEq(usdt.balanceOf(address(executor)), DAILY_NOTIONAL);
        assertEq(asset.balanceOf(address(executor)), 500e18);
        assertEq(usdt.balanceOf(address(pool)), 10_000e6);
        assertEq(asset.balanceOf(address(pool)), 5_000e18);
        _assertUsage(10, 0, 0);

        _setDailyLimits(50, 99.7e6);
        assertEq(_execute(pool, true, 50e18, 0), 99.7e6);
        _assertUsage(10, 1, 99.7e6);
    }

    function testFuzzBuyWithinCap(uint256 seed) external {
        _configureGuards(address(0), 0, 0);
        uint256 amountIn = 2 + seed % (MAX_USDT_IN - 1);
        uint256 expectedOut = pool.quote(false, amountIn);

        assertEq(_execute(pool, false, amountIn, expectedOut), expectedOut);
        assertEq(usdt.balanceOf(address(executor)), DAILY_NOTIONAL - amountIn);
        assertEq(asset.balanceOf(address(executor)), 500e18 + expectedOut);
        _assertUsage(10, 1, amountIn);
    }

    function testFuzzSellWithinCap(uint256 seed) external {
        _configureGuards(address(0), 0, 0);
        uint256 amountIn = 1e12 + seed % (MAX_ASSET_IN - 1e12 + 1);
        uint256 expectedOut = pool.quote(true, amountIn);

        assertEq(_execute(pool, true, amountIn, expectedOut), expectedOut);
        assertEq(usdt.balanceOf(address(executor)), DAILY_NOTIONAL + expectedOut);
        assertEq(asset.balanceOf(address(executor)), 500e18 - amountIn);
        _assertUsage(10, 1, expectedOut);
    }
}

contract AgentExecutorAccessTest is AgentExecutorFixture {
    function testOwnerAndOperatorHaveSeparatePermissions() external {
        vm.expectRevert(AgentExecutor.NotOperator.selector);
        vm.prank(OWNER);
        executor.execute(address(pool), false, 10e6, 0, block.timestamp, ORDER_ID, REASON_HASH);

        vm.expectRevert(AgentExecutor.NotOwner.selector);
        vm.prank(OPERATOR);
        executor.withdraw(address(usdt), 10e6);

        vm.expectRevert(AgentExecutor.NotOwner.selector);
        vm.prank(OPERATOR);
        executor.setDailyLimits(1, 1);

        vm.prank(OWNER);
        executor.withdraw(address(usdt), 10e6);
        assertEq(usdt.balanceOf(OWNER), 10e6);
        assertEq(usdt.balanceOf(OPERATOR), 0);
        assertEq(usdt.balanceOf(address(executor)), DAILY_NOTIONAL - 10e6);
    }

    function testTwoStepOwnership() external {
        vm.prank(OWNER);
        executor.transferOwnership(NEXT_OWNER);
        assertEq(executor.owner(), OWNER);
        assertEq(executor.pendingOwner(), NEXT_OWNER);

        vm.expectRevert(AgentExecutor.NotOwner.selector);
        vm.prank(OPERATOR);
        executor.acceptOwnership();

        vm.expectRevert(AgentExecutor.NotOwner.selector);
        vm.prank(NEXT_OWNER);
        executor.setOperator(address(0x1337));

        vm.prank(NEXT_OWNER);
        executor.acceptOwnership();
        assertEq(executor.owner(), NEXT_OWNER);
        assertEq(executor.pendingOwner(), address(0));

        vm.expectRevert(AgentExecutor.NotOwner.selector);
        vm.prank(OWNER);
        executor.withdraw(address(usdt), 1);

        vm.prank(NEXT_OWNER);
        executor.setOperator(address(0x1337));
        assertEq(executor.operator(), address(0x1337));
        vm.prank(NEXT_OWNER);
        executor.withdraw(address(usdt), 1);
        assertEq(usdt.balanceOf(NEXT_OWNER), 1);
    }

    function testOperatorCanPauseAndOnlyOwnerCanUnpause() external {
        vm.prank(OPERATOR);
        executor.pause();
        assertTrue(executor.paused());

        vm.expectRevert(AgentExecutor.IsPaused.selector);
        _execute(pool, false, 10e6, 0);
        vm.expectRevert(AgentExecutor.NotOwner.selector);
        vm.prank(OPERATOR);
        executor.unpause();

        vm.prank(OWNER);
        executor.unpause();
        assertFalse(executor.paused());
        assertEq(_execute(pool, false, 10e6, 0), 4.985e18);

        vm.prank(OWNER);
        executor.pause();
        assertTrue(executor.paused());
    }

    function testDisabledAndUnknownPoolsAreRejected() external {
        vm.expectRevert(AgentExecutor.PoolNotEnabled.selector);
        _execute(MockPool(address(0xBAD)), false, 10e6, 0);

        vm.prank(OWNER);
        executor.disablePool(address(pool));
        vm.expectRevert(AgentExecutor.PoolNotEnabled.selector);
        _execute(pool, false, 10e6, 0);
    }

    function testSetPoolRequiresUsdtOnExactlyOneSide() external {
        MockERC20 other = new MockERC20(8);
        MockPool noUsdt = new MockPool(address(asset), address(other), true);
        MockPool bothUsdt = new MockPool(address(usdt), address(usdt), true);

        vm.expectRevert(AgentExecutor.NotUsdtPool.selector);
        vm.prank(OWNER);
        executor.setPool(address(noUsdt), true, MAX_ASSET_IN, MAX_USDT_IN, address(0), 0, 0, 0, 0);

        vm.expectRevert(AgentExecutor.NotUsdtPool.selector);
        vm.prank(OWNER);
        executor.setPool(address(bothUsdt), true, MAX_ASSET_IN, MAX_USDT_IN, address(0), 0, 0, 0, 0);
    }
}

contract AgentExecutorCallbackTest is AgentExecutorFixture {
    function testCallbackFromNonPoolAndOutsideSwap() external {
        vm.expectRevert(AgentExecutor.BadCallback.selector);
        executor.uniswapV3SwapCallback(-1, 1, abi.encode(address(pool)));

        _execute(pool, false, 10e6, 0);
        vm.expectRevert(AgentExecutor.BadCallback.selector);
        vm.prank(address(pool));
        executor.uniswapV3SwapCallback(-1, 1, abi.encode(address(pool)));
    }

    function testCallbackRejectsWrongPoolData() external {
        _assertBadCallback(MockPool.CallbackMode.WrongData);
    }

    function testCallbackRejectsPaymentInWrongToken() external {
        _assertBadCallback(MockPool.CallbackMode.WrongInput);
    }

    function testCallbackRejectsExcessPayment() external {
        _assertBadCallback(MockPool.CallbackMode.ExcessInput);
    }

    function testCallbackRejectsSecondPayment() external {
        _assertBadCallback(MockPool.CallbackMode.Duplicate);
    }

    function testCallbackRejectsForeignCallerDuringSwap() external {
        _assertBadCallback(MockPool.CallbackMode.ForeignCaller);
    }

    function testSwapRejectsInputDeltaInconsistentWithCallbackPayment() external {
        _assertBadCallback(MockPool.CallbackMode.BadReportedInput);
    }

    function testSwapRejectsReentrantExecute() external {
        vm.prank(OWNER);
        executor.setOperator(address(pool));
        pool.setCallbackMode(MockPool.CallbackMode.Reenter);

        vm.expectRevert(AgentExecutor.Reentrancy.selector);
        pool.executeAsOperator(address(executor), 10e6);
        _assertUsage(10, 0, 0);

        pool.setCallbackMode(MockPool.CallbackMode.Normal);
        assertEq(pool.executeAsOperator(address(executor), 10e6), 4.985e18);
    }

    function testNoReturnTokenWorksForSwapPaymentAndWithdraw() external {
        MockNoReturnERC20 noReturnAsset = new MockNoReturnERC20(18);
        MockPool optionalReturnPool = new MockPool(address(noReturnAsset), address(usdt), true);
        optionalReturnPool.setMarket(2e18, 3_000, 82);
        noReturnAsset.mint(address(executor), 25e18);
        usdt.mint(address(optionalReturnPool), 200e6);
        vm.prank(OWNER);
        executor.setPool(address(optionalReturnPool), true, MAX_ASSET_IN, MAX_USDT_IN, address(0), 0, 0, 0, 0);

        assertEq(_execute(optionalReturnPool, true, 10e18, 19.94e6), 19.94e6);
        assertEq(noReturnAsset.balanceOf(address(optionalReturnPool)), 10e18);
        vm.prank(OWNER);
        executor.withdraw(address(noReturnAsset), 15e18);
        assertEq(noReturnAsset.balanceOf(OWNER), 15e18);
        assertEq(noReturnAsset.balanceOf(address(executor)), 0);
    }

    function testTransferReturningFalseReverts() external {
        usdt.setFailTransfer(true);
        vm.expectRevert(AgentExecutor.TransferFailed.selector);
        _execute(pool, false, 10e6, 0);
        assertEq(usdt.balanceOf(address(executor)), DAILY_NOTIONAL);
        _assertUsage(10, 0, 0);
    }

    function _assertBadCallback(MockPool.CallbackMode mode) private {
        pool.setCallbackMode(mode);
        vm.expectRevert(AgentExecutor.BadCallback.selector);
        _execute(pool, false, 10e6, 0);
        assertEq(usdt.balanceOf(address(executor)), DAILY_NOTIONAL);
        assertEq(asset.balanceOf(address(executor)), 500e18);
        _assertUsage(10, 0, 0);
    }
}
