// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface ISwapCallback {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

interface IExecutor {
    function execute(
        address pool,
        bool zeroForOne,
        uint256 amountIn,
        uint256 minAmountOut,
        uint256 deadline,
        bytes32 orderId,
        bytes32 reasonHash
    ) external returns (uint256);
}

abstract contract MockToken {
    uint8 public immutable decimals;
    mapping(address => uint256) public balanceOf;

    constructor(uint8 decimals_) {
        decimals = decimals_;
    }

    function mint(address recipient, uint256 amount) external {
        balanceOf[recipient] += amount;
    }

    function _transfer(address recipient, uint256 amount) internal {
        balanceOf[msg.sender] -= amount;
        balanceOf[recipient] += amount;
    }
}

contract MockERC20 is MockToken {
    bool private _failTransfer;

    constructor(uint8 decimals_) MockToken(decimals_) {}

    function setFailTransfer(bool fail) external {
        _failTransfer = fail;
    }

    function transfer(address recipient, uint256 amount) external returns (bool) {
        if (_failTransfer) return false;
        _transfer(recipient, amount);
        return true;
    }
}

contract MockNoReturnERC20 is MockToken {
    constructor(uint8 decimals_) MockToken(decimals_) {}

    function transfer(address recipient, uint256 amount) external {
        _transfer(recipient, amount);
    }
}

contract MockAggregator {
    uint8 public immutable decimals;
    int256 public answer;
    uint256 public updatedAt;

    constructor(uint8 decimals_) {
        decimals = decimals_;
    }

    function setRound(int256 answer_, uint256 updatedAt_) external {
        answer = answer_;
        updatedAt = updatedAt_;
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 roundAnswer, uint256 startedAt, uint256 roundUpdatedAt, uint80 answeredInRound)
    {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

contract CallbackForwarder {
    function forward(address target, int256 amount0, int256 amount1, bytes calldata data) external {
        ISwapCallback(target).uniswapV3SwapCallback(amount0, amount1, data);
    }
}

contract MockPool {
    enum CallbackMode {
        Normal,
        WrongData,
        WrongInput,
        ExcessInput,
        Duplicate,
        ForeignCaller,
        BadReportedInput,
        Reenter
    }

    address public immutable token0;
    address public immutable token1;
    bool private immutable _assetIsToken0;
    uint256 private immutable _wholeAsset;
    address private immutable _callbackForwarder = address(new CallbackForwarder());

    uint256 private _priceE18;
    uint24 private _fee;
    int24 private _tick;
    int56 private _pastCumulative;
    int56 private _currentCumulative;
    uint16 public fillBps = 10_000;
    CallbackMode public callbackMode;

    constructor(address token0_, address token1_, bool assetIsToken0_) {
        token0 = token0_;
        token1 = token1_;
        _assetIsToken0 = assetIsToken0_;
        _wholeAsset = 10 ** uint256(MockToken(assetIsToken0_ ? token0_ : token1_).decimals());
    }

    function setMarket(uint256 priceE18, uint24 fee, int24 tick) external {
        _priceE18 = priceE18;
        _fee = fee;
        _tick = tick;
    }

    function setTickCumulatives(int56 pastCumulative, int56 currentCumulative) external {
        _pastCumulative = pastCumulative;
        _currentCumulative = currentCumulative;
    }

    function setFillBps(uint16 bps) external {
        fillBps = bps;
    }

    function setCallbackMode(CallbackMode mode) external {
        callbackMode = mode;
    }

    function executeAsOperator(address executor, uint256 amountIn) public returns (uint256) {
        return IExecutor(executor).execute(address(this), false, amountIn, 0, type(uint256).max, bytes32(0), bytes32(0));
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (1 << 96, _tick, 0, 240, 240, 0, true);
    }

    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s)
    {
        require(secondsAgos.length == 2 && secondsAgos[0] > 0 && secondsAgos[1] == 0, "unexpected observations");
        tickCumulatives = new int56[](2);
        tickCumulatives[0] = _pastCumulative;
        tickCumulatives[1] = _currentCumulative;
        secondsPerLiquidityCumulativeX128s = new uint160[](2);
    }

    function quote(bool zeroForOne, uint256 amountIn) public view returns (uint256 amountOut) {
        uint256 netIn = amountIn * (1_000_000 - _fee) / 1_000_000;
        if (zeroForOne == _assetIsToken0) {
            return netIn * (_priceE18 * 1e6) / (_wholeAsset * 1e18);
        }
        return netIn * (_wholeAsset * 1e18) / (_priceE18 * 1e6);
    }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 priceLimit, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1)
    {
        require(amountSpecified > 0, "mock supports positive exact input only");
        require(
            priceLimit == (zeroForOne ? 4295128740 : 1461446703485210103287273052203988822378723970341),
            "unexpected price limit"
        );
        if (callbackMode == CallbackMode.Reenter) executeAsOperator(msg.sender, 1e6);

        uint256 paid = uint256(amountSpecified) * fillBps / 10_000;
        uint256 out = quote(zeroForOne, paid);
        (amount0, amount1) = zeroForOne ? (int256(paid), -int256(out)) : (-int256(out), int256(paid));
        _sendOutput(zeroForOne ? token1 : token0, recipient, out);
        _callback(amount0, amount1, zeroForOne, amountSpecified, data);
        if (callbackMode == CallbackMode.BadReportedInput) {
            if (zeroForOne) ++amount0;
            else ++amount1;
        }
    }

    function _sendOutput(address token, address recipient, uint256 amountOut) private {
        (bool success, bytes memory transferResult) = token.call(
            abi.encodeWithSelector(MockERC20.transfer.selector, recipient, amountOut)
        );
        require(success && (transferResult.length == 0 || abi.decode(transferResult, (bool))), "mock transfer failed");
    }

    function _callback(int256 amount0, int256 amount1, bool zeroForOne, int256 amountSpecified, bytes calldata data)
        private
    {
        ISwapCallback executor = ISwapCallback(msg.sender);
        if (callbackMode == CallbackMode.WrongData) {
            executor.uniswapV3SwapCallback(amount0, amount1, abi.encode(address(0xBAD)));
        } else if (callbackMode == CallbackMode.WrongInput) {
            executor.uniswapV3SwapCallback(amount1, amount0, data);
        } else if (callbackMode == CallbackMode.ExcessInput) {
            if (zeroForOne) amount0 = amountSpecified + 1;
            else amount1 = amountSpecified + 1;
            executor.uniswapV3SwapCallback(amount0, amount1, data);
        } else if (callbackMode == CallbackMode.ForeignCaller) {
            CallbackForwarder(_callbackForwarder).forward(msg.sender, amount0, amount1, data);
        } else {
            executor.uniswapV3SwapCallback(amount0, amount1, data);
            if (callbackMode == CallbackMode.Duplicate) executor.uniswapV3SwapCallback(amount0, amount1, data);
        }
    }
}
