// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IERC20 {
    /// @notice Returns the number of decimal places in the token's base units.
    function decimals() external view returns (uint8);

    /// @notice Transfers token base units to a recipient.
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IUniswapV3Pool {
    /// @notice Returns the first token in the pool.
    function token0() external view returns (address);

    /// @notice Returns the second token in the pool.
    function token1() external view returns (address);

    /// @notice Returns the pool fee in millionths.
    function fee() external view returns (uint24);

    /// @notice Returns the current price, tick, and observation state.
    function slot0()
        external
        view
        returns (uint160, int24, uint16, uint16, uint16, uint8, bool);

    /// @notice Returns cumulative observations at the requested offsets in seconds.
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);

    /// @notice Trades tokens up to the specified price limit and returns the signed pool deltas.
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

interface IAggregatorV3 {
    /// @notice Returns the number of decimal places in the feed's answer.
    function decimals() external view returns (uint8);

    /// @notice Returns the latest reported answer, timestamps and round identifiers.
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @notice Holds trading funds and lets a separate operator trade within owner-configured limits.
contract AgentExecutor {
    error NotOwner();
    error NotOperator();
    error IsPaused();
    error PoolNotEnabled();
    error Expired();
    error AmountTooLarge();
    error DailySwapLimit();
    error DailyNotionalLimit();
    error InsufficientOutput();
    error OracleDeviation();
    error TwapDeviation();
    error BadCallback();
    error NotUsdtPool();
    error ZeroAddress();
    error TransferFailed();
    error Reentrancy();
    error InvalidRole();
    error InvalidAmountIn();
    error InvalidPoolConfig();
    error PriceOverflow();

    struct PoolConfig {
        bool enabled;
        address asset;
        uint8 assetDecimals;
        bool assetIsToken0;
        uint256 maxAssetIn;
        uint256 maxUsdtIn;
        address oracle;
        uint32 maxOracleAge;
        uint16 maxOracleDevBps;
        uint32 twapWindow;
        int24 maxTwapDevTicks;
    }

    struct PoolSettings {
        address pool;
        bool enabled;
        uint256 maxAssetIn;
        uint256 maxUsdtIn;
        address oracle;
        uint32 maxOracleAge;
        uint16 maxOracleDevBps;
        uint32 twapWindow;
        int24 maxTwapDevTicks;
    }

    struct Usage {
        uint256 swaps;
        uint256 notionalUsdt;
    }

    struct Order {
        address pool;
        bool zeroForOne;
        uint256 amountIn;
        uint256 minAmountOut;
        uint256 deadline;
        bytes32 orderId;
        bytes32 reasonHash;
    }

    struct Fill {
        uint256 amountOut;
        uint256 execPrice;
        uint256 oraclePrice;
        bool oracleUsed;
        int24 tickAfter;
    }

    event OwnershipTransferStarted(address indexed owner, address indexed pendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event OperatorSet(address indexed operator);
    event PoolSet(address indexed pool, PoolConfig config);
    event PoolDisabled(address indexed pool);
    event DailyLimitsSet(uint256 maxSwapsPerDay, uint256 maxNotionalUsdtPerDay);
    event UsdtOracleSet(address indexed oracle, uint32 maxAge);
    event Paused(address indexed account);
    event Unpaused(address indexed account);
    event Withdrawn(address indexed token, address indexed owner, uint256 amount);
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

    /// @notice Minimum Uniswap V3 square-root price ratio.
    uint160 public constant MIN_SQRT_RATIO = 4295128739;
    /// @notice Maximum Uniswap V3 square-root price ratio.
    uint160 public constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    uint256 private constant BPS = 10_000;
    uint256 private constant PRICE_DECIMALS = 18;
    uint256 private constant USDT_DECIMALS = 6;

    /// @notice Six-decimal quote token shared by every configured pool.
    address public immutable usdt;
    /// @notice Address that can configure the executor and withdraw funds.
    address public owner;
    /// @notice Nominee who can accept ownership, or zero if no transfer is pending.
    address public pendingOwner;
    /// @notice Address that can execute trades and pause trading.
    address public operator;
    /// @notice Whether trade execution is paused.
    bool public paused;
    /// @notice Optional USDT/USD feed. Zero selects the $1 fallback.
    address public usdtUsdOracle;
    /// @notice Maximum age of the USDT/USD feed in seconds.
    uint32 public maxUsdtOracleAge;
    /// @notice Maximum number of successful swaps per UTC day.
    uint256 public maxSwapsPerDay;
    /// @notice Maximum daily notional in USDT base units.
    uint256 public maxNotionalUsdtPerDay;
    /// @notice Trading policy and token metadata for a pool.
    mapping(address pool => PoolConfig config) public pools;

    mapping(uint256 day => Usage usage) private usageByDay;
    bool private entered;
    address private activePool;
    bool private activeZeroForOne;
    uint256 private activeAmountIn;
    uint256 private activeAmountPaid;

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert IsPaused();
        _;
    }

    modifier nonReentrant() {
        if (entered) revert Reentrancy();
        entered = true;
        _;
        entered = false;
    }

    /// @notice Assigns separate owner and operator roles and installs the initial pool policies and daily limits.
    constructor(
        address initialOwner,
        address initialOperator,
        address usdt_,
        PoolSettings[] memory initialPools,
        uint256 initialMaxSwapsPerDay,
        uint256 initialMaxNotionalUsdtPerDay
    ) {
        if (initialOwner == address(0) || initialOperator == address(0) || usdt_ == address(0)) revert ZeroAddress();
        if (initialOwner == initialOperator) revert InvalidRole();

        usdt = usdt_;
        owner = initialOwner;
        emit OwnershipTransferred(address(0), initialOwner);
        operator = initialOperator;
        emit OperatorSet(initialOperator);
        _setDailyLimits(initialMaxSwapsPerDay, initialMaxNotionalUsdtPerDay);
        for (uint256 i; i < initialPools.length; ++i) {
            _setPool(initialPools[i]);
        }
    }

    /// @notice Replaces the operator. The new operator must be distinct from the owner.
    function setOperator(address newOperator) external onlyOwner {
        if (newOperator == address(0)) revert ZeroAddress();
        if (newOperator == owner || newOperator == pendingOwner) revert InvalidRole();
        operator = newOperator;
        emit OperatorSet(newOperator);
    }

    /// @notice Reads the pool's tokens and configures its whitelist status, input caps and price guards.
    function setPool(
        address pool,
        bool enabled,
        uint256 maxAssetIn,
        uint256 maxUsdtIn,
        address oracle,
        uint32 maxOracleAge,
        uint16 maxOracleDevBps,
        uint32 twapWindow,
        int24 maxTwapDevTicks
    ) external onlyOwner {
        _setPool(
            PoolSettings(pool, enabled, maxAssetIn, maxUsdtIn, oracle, maxOracleAge, maxOracleDevBps, twapWindow, maxTwapDevTicks)
        );
    }

    /// @notice Removes an enabled pool from the whitelist.
    function disablePool(address pool) external onlyOwner {
        if (!pools[pool].enabled) revert PoolNotEnabled();
        pools[pool].enabled = false;
        emit PoolDisabled(pool);
    }

    /// @notice Changes the daily swap count and USDT notional caps without resetting today's usage.
    function setDailyLimits(uint256 newMaxSwapsPerDay, uint256 newMaxNotionalUsdtPerDay) external onlyOwner {
        _setDailyLimits(newMaxSwapsPerDay, newMaxNotionalUsdtPerDay);
    }

    /// @notice Sets the USDT/USD feed and its maximum age, or clears it by passing the zero address.
    function setUsdtOracle(address oracle, uint32 maxAge) external onlyOwner {
        usdtUsdOracle = oracle;
        maxUsdtOracleAge = maxAge;
        emit UsdtOracleSet(oracle, maxAge);
    }

    /// @notice Pauses trade execution. Callable by the owner or operator.
    function pause() external {
        if (msg.sender != owner && msg.sender != operator) revert NotOperator();
        paused = true;
        emit Paused(msg.sender);
    }

    /// @notice Restores trade execution.
    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    /// @notice Transfers held token base units to the current owner, including while paused.
    function withdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        address recipient = owner;
        _safeTransfer(token, recipient, amount);
        emit Withdrawn(token, recipient, amount);
    }

    /// @notice Nominates a new owner who must accept in a separate transaction.
    function transferOwnership(address nominee) external onlyOwner {
        if (nominee == address(0)) revert ZeroAddress();
        if (nominee == operator) revert InvalidRole();
        pendingOwner = nominee;
        emit OwnershipTransferStarted(owner, nominee);
    }

    /// @notice Completes the ownership transfer. Callable only by the current nominee.
    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        address previousOwner = owner;
        owner = msg.sender;
        delete pendingOwner;
        emit OwnershipTransferred(previousOwner, msg.sender);
    }

    /// @notice Returns the current UTC day index, completed swap count, and USDT notional in base units.
    function dailyUsage() external view returns (uint256 day, uint256 swaps, uint256 notionalUsdt) {
        day = block.timestamp / 1 days;
        Usage storage usage = usageByDay[day];
        return (day, usage.swaps, usage.notionalUsdt);
    }

    /// @notice Swaps up to the requested input and enforces slippage, daily limits and configured price guards.
    /// @param pool Enabled pool to trade through.
    /// @param zeroForOne True to spend token0, false to spend token1.
    /// @param amountIn Requested input in token base units.
    /// @param minAmountOut Minimum acceptable output in token base units.
    /// @param deadline Inclusive expiration timestamp in seconds.
    /// @param orderId Off-chain order identifier recorded in Executed.
    /// @param reasonHash Off-chain execution reason hash recorded in Executed.
    /// @return amountOut Output in token base units.
    function execute(
        address pool,
        bool zeroForOne,
        uint256 amountIn,
        uint256 minAmountOut,
        uint256 deadline,
        bytes32 orderId,
        bytes32 reasonHash
    ) external onlyOperator whenNotPaused nonReentrant returns (uint256 amountOut) {
        return _execute(Order(pool, zeroForOne, amountIn, minAmountOut, deadline, orderId, reasonHash));
    }

    /// @notice Pays the input owed to the currently active pool once, up to the order's input amount.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        address pool = activePool;
        if (msg.sender != pool || data.length != 32 || abi.decode(data, (bytes32)) != bytes32(uint256(uint160(pool)))) {
            revert BadCallback();
        }

        (int256 inputDelta, int256 outputDelta) =
            activeZeroForOne ? (amount0Delta, amount1Delta) : (amount1Delta, amount0Delta);
        if (inputDelta <= 0 || outputDelta > 0 || activeAmountPaid != 0 || uint256(inputDelta) > activeAmountIn) {
            revert BadCallback();
        }

        activeAmountPaid = uint256(inputDelta);
        PoolConfig storage config = pools[pool];
        address inputToken = activeZeroForOne == config.assetIsToken0 ? config.asset : usdt;
        _safeTransfer(inputToken, pool, activeAmountPaid);
    }

    function _setPool(PoolSettings memory settings) private {
        if (settings.pool == address(0)) revert ZeroAddress();
        if (settings.maxOracleDevBps > BPS || settings.maxTwapDevTicks < 0) revert InvalidPoolConfig();

        IUniswapV3Pool pool = IUniswapV3Pool(settings.pool);
        address token0 = pool.token0();
        address token1 = pool.token1();
        if ((token0 == usdt) == (token1 == usdt)) revert NotUsdtPool();

        bool assetIsToken0 = token1 == usdt;
        address asset = assetIsToken0 ? token0 : token1;
        if (asset == address(0)) revert ZeroAddress();
        uint8 assetDecimals = IERC20(asset).decimals();
        // The USDT-to-asset price scale must fit in one word (10**77 fits).
        if (uint256(assetDecimals) + PRICE_DECIMALS - USDT_DECIMALS > 77) revert InvalidPoolConfig();

        PoolConfig memory config = PoolConfig({
            enabled: settings.enabled,
            asset: asset,
            assetDecimals: assetDecimals,
            assetIsToken0: assetIsToken0,
            maxAssetIn: settings.maxAssetIn,
            maxUsdtIn: settings.maxUsdtIn,
            oracle: settings.oracle,
            maxOracleAge: settings.maxOracleAge,
            maxOracleDevBps: settings.maxOracleDevBps,
            twapWindow: settings.twapWindow,
            maxTwapDevTicks: settings.maxTwapDevTicks
        });
        pools[settings.pool] = config;
        emit PoolSet(settings.pool, config);
    }

    function _setDailyLimits(uint256 swapCap, uint256 notionalCap) private {
        maxSwapsPerDay = swapCap;
        maxNotionalUsdtPerDay = notionalCap;
        emit DailyLimitsSet(swapCap, notionalCap);
    }

    function _execute(Order memory order) private returns (uint256) {
        PoolConfig storage config = pools[order.pool];
        if (!config.enabled) revert PoolNotEnabled();
        if (block.timestamp > order.deadline) revert Expired();

        bool assetIn = order.zeroForOne == config.assetIsToken0;
        if (order.amountIn > (assetIn ? config.maxAssetIn : config.maxUsdtIn) || order.amountIn > uint256(type(int256).max)) {
            revert AmountTooLarge();
        }
        if (order.amountIn == 0) revert InvalidAmountIn();

        Usage storage usage = usageByDay[block.timestamp / 1 days];
        if (usage.swaps >= maxSwapsPerDay) revert DailySwapLimit();
        if (!assetIn) _checkNotional(usage.notionalUsdt, order.amountIn);

        Fill memory fill;
        uint256 paid;
        (paid, fill.amountOut) = _swap(order.pool, order.zeroForOne, order.amountIn);
        if (assetIn) _checkNotional(usage.notionalUsdt, fill.amountOut);
        if (fill.amountOut == 0 || fill.amountOut < order.minAmountOut) revert InsufficientOutput();

        fill.tickAfter = _checkTwap(order.pool, config);
        fill.execPrice = assetIn
            ? _executionPrice(fill.amountOut, paid, config.assetDecimals)
            : _executionPrice(paid, fill.amountOut, config.assetDecimals);
        (fill.oraclePrice, fill.oracleUsed) = _checkOracle(config, assetIn, fill.execPrice);

        ++usage.swaps;
        usage.notionalUsdt += assetIn ? fill.amountOut : order.amountIn;
        _emitExecution(order, fill);
        return fill.amountOut;
    }

    function _emitExecution(Order memory order, Fill memory fill) private {
        emit Executed(
            order.orderId,
            order.pool,
            order.zeroForOne,
            order.amountIn,
            fill.amountOut,
            fill.execPrice,
            fill.oraclePrice,
            fill.oracleUsed,
            fill.tickAfter,
            order.reasonHash
        );
    }

    function _checkNotional(uint256 used, uint256 notional) private view {
        uint256 cap = maxNotionalUsdtPerDay;
        if (used > cap || notional > cap - used) revert DailyNotionalLimit();
    }

    function _swap(address pool, bool zeroForOne, uint256 amountIn) private returns (uint256 paid, uint256 amountOut) {
        activePool = pool;
        activeZeroForOne = zeroForOne;
        activeAmountIn = amountIn;

        uint160 limit = zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1;
        (int256 amount0, int256 amount1) =
            IUniswapV3Pool(pool).swap(address(this), zeroForOne, int256(amountIn), limit, abi.encode(pool));

        paid = activeAmountPaid;
        delete activePool;
        delete activeZeroForOne;
        delete activeAmountIn;
        delete activeAmountPaid;

        (int256 inputDelta, int256 outputDelta) = zeroForOne ? (amount0, amount1) : (amount1, amount0);
        if (paid == 0 || inputDelta != int256(paid) || outputDelta > 0) revert BadCallback();
        // Two's-complement conversion also handles the most negative int256.
        unchecked {
            amountOut = uint256(-outputDelta);
        }
    }

    function _checkTwap(address pool, PoolConfig storage config) private view returns (int24 tickAfter) {
        uint32 window = config.twapWindow;
        if (window == 0) {
            (, tickAfter,,,,,) = IUniswapV3Pool(pool).slot0();
            return tickAfter;
        }

        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = window;
        (int56[] memory cumulatives,) = IUniswapV3Pool(pool).observe(secondsAgos);

        int56 delta;
        unchecked {
            // V3 accumulators may wrap in int56. Their difference over a uint32 window fits in int56.
            delta = cumulatives[1] - cumulatives[0];
        }
        int56 duration = int56(uint56(window));
        int56 averageTick = delta / duration;
        if (delta < 0 && delta % duration != 0) --averageTick;

        (, tickAfter,,,,,) = IUniswapV3Pool(pool).slot0();
        int256 distance = int256(tickAfter) - averageTick;
        int256 maxDeviation = config.maxTwapDevTicks;
        if (distance > maxDeviation || distance < -maxDeviation) revert TwapDeviation();
    }

    function _executionPrice(uint256 usdtAmount, uint256 assetAmount, uint8 assetDecimals) private pure returns (uint256) {
        uint256 scale = uint256(10) ** (PRICE_DECIMALS + uint256(assetDecimals) - USDT_DECIMALS);
        return _mulDiv(usdtAmount, scale, assetAmount);
    }

    function _checkOracle(PoolConfig storage config, bool assetIn, uint256 execPrice)
        private
        view
        returns (uint256 oraclePrice, bool used)
    {
        (uint256 assetUsd, uint8 assetFeedDecimals) = _readUsd(config.oracle, config.maxOracleAge);
        if (assetUsd == 0) return (0, false);

        (uint256 usdtUsd, uint8 usdtFeedDecimals) = _readUsd(usdtUsdOracle, maxUsdtOracleAge);
        if (usdtUsd == 0) usdtUsd = 1; // A missing reading has zero decimals, so this is $1.

        int256 scale = int256(PRICE_DECIMALS + uint256(usdtFeedDecimals)) - int256(uint256(assetFeedDecimals));
        oraclePrice = scale >= 0
            ? _mulDiv(assetUsd, uint256(10) ** uint256(scale), usdtUsd)
            : (assetUsd / usdtUsd) / (uint256(10) ** uint256(-scale));

        uint256 deviation = config.maxOracleDevBps;
        if (assetIn) {
            if (execPrice < _mulDiv(oraclePrice, BPS - deviation, BPS)) revert OracleDeviation();
        } else {
            if (execPrice > _mulDiv(oraclePrice, BPS + deviation, BPS)) revert OracleDeviation();
        }
        used = true;
    }

    function _readUsd(address feed, uint32 maxAge) private view returns (uint256 answer, uint8 feedDecimals) {
        if (feed == address(0)) return (0, 0);

        (bool success, bytes memory result) = feed.staticcall(abi.encodeCall(IAggregatorV3.latestRoundData, ()));
        if (!success || result.length < 160) return (0, 0);
        (, int256 value,, uint256 updatedAt,) = abi.decode(result, (uint256, int256, uint256, uint256, uint256));
        if (value <= 0 || updatedAt == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxAge) {
            return (0, 0);
        }

        (success, result) = feed.staticcall(abi.encodeCall(IAggregatorV3.decimals, ()));
        if (!success || result.length < 32) return (0, 0);
        uint256 decimals = abi.decode(result, (uint256));
        if (decimals > 77 - PRICE_DECIMALS) return (0, 0);
        return (uint256(value), uint8(decimals));
    }

    function _safeTransfer(address token, address recipient, uint256 amount) private {
        if (token.code.length == 0) revert TransferFailed();
        (bool success, bytes memory result) = token.call(abi.encodeCall(IERC20.transfer, (recipient, amount)));
        if (!success || (result.length != 0 && (result.length != 32 || abi.decode(result, (uint256)) != 1))) {
            revert TransferFailed();
        }
    }

    // Floors x * y / denominator using the two words of the product, even when x * y exceeds uint256.
    function _mulDiv(uint256 x, uint256 y, uint256 denominator) private pure returns (uint256 result) {
        unchecked {
            uint256 low = x * y;
            uint256 high;
            assembly ("memory-safe") {
                let productMod := mulmod(x, y, not(0))
                high := sub(sub(productMod, low), lt(productMod, low))
            }
            if (high == 0) return low / denominator;
            if (denominator <= high) revert PriceOverflow();

            // Subtract the remainder to make the 512-bit division exact.
            uint256 remainder = mulmod(x, y, denominator);
            high -= remainder > low ? 1 : 0;
            low -= remainder;

            // Divide out powers of two and move the high word's remaining bits into the low word.
            uint256 twos = denominator & (0 - denominator);
            denominator /= twos;
            low /= twos;
            low |= high * ((0 - twos) / twos + 1);

            // Invert the odd denominator modulo 2**256, doubling precision at each step.
            uint256 inverse = (3 * denominator) ^ 2;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            return low * inverse;
        }
    }
}
