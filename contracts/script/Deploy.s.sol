// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {AgentExecutor} from "../src/AgentExecutor.sol";

interface DeployVm {
    /// @notice Reads an address from the script environment.
    function envAddress(string calldata name) external view returns (address);

    /// @notice Reads an unsigned integer from the script environment.
    function envUint(string calldata name) external view returns (uint256);

    /// @notice Reads an address from the script environment with a fallback.
    function envOr(string calldata name, address fallbackValue) external view returns (address);

    /// @notice Reads a boolean from the script environment with a fallback.
    function envOr(string calldata name, bool fallbackValue) external view returns (bool);

    /// @notice Derives the address for a private key.
    function addr(uint256 privateKey) external pure returns (address);

    /// @notice Records subsequent transactions for the given signer.
    function startBroadcast(uint256 privateKey) external;

    /// @notice Stops recording transactions.
    function stopBroadcast() external;
}

abstract contract DeployBase {
    DeployVm internal constant vm = DeployVm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    function _deploy(address usdt, AgentExecutor.PoolSettings[] memory pools)
        internal
        returns (AgentExecutor executor)
    {
        address owner = vm.envAddress("OWNER_ADDRESS");
        uint256 operatorKey = vm.envUint("OPERATOR_PRIVATE_KEY");
        address operator = vm.addr(operatorKey);

        vm.startBroadcast(operatorKey);
        executor = new AgentExecutor(owner, operator, usdt, pools, 50, 1_000e6);
        vm.stopBroadcast();
    }
}

contract Deploy is DeployBase {
    address internal constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;

    /// @notice Deploys the mainnet executor with the three HSKSwap pools configured at creation.
    /// @dev The APRO feeds on HSK Chain revert "No access" for contracts that APRO has not
    /// allowlisted, so an executor configured with them would always skip the oracle check
    /// (oracleUsed = false) and pay gas for the failed read. By default the oracle check is
    /// therefore off (oracle = address(0)); the TWAP guard, minAmountOut and caps still apply,
    /// and the off-chain engine compares every fill with APRO. Set APRO_ORACLE_GUARD=true only
    /// after APRO allowlists the deployed executor (the owner can also enable it later with setPool).
    function run() external returns (AgentExecutor executor) {
        bool useApro = vm.envOr("APRO_ORACLE_GUARD", false);
        AgentExecutor.PoolSettings[] memory pools = new AgentExecutor.PoolSettings[](3);
        pools[0] = _pool(
            0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC,
            1_300e18,
            useApro ? 0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b : address(0)
        );
        pools[1] = _pool(
            0xb92b79ed6b370D5cFee2E14B1D0983C258304C16,
            0.06e18,
            useApro ? 0xbB091f3b515059b7A887eDcC73dC2a2Fa65E0242 : address(0)
        );
        pools[2] = _pool(
            0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A,
            0.0017e8,
            useApro ? 0x204ED500ab56A2E19B051561258E3A45c850360F : address(0)
        );
        executor = _deploy(USDT, pools);
    }

    function _pool(address pool, uint256 maxAssetIn, address oracle)
        private
        pure
        returns (AgentExecutor.PoolSettings memory)
    {
        return AgentExecutor.PoolSettings({
            pool: pool,
            enabled: true,
            maxAssetIn: maxAssetIn,
            maxUsdtIn: 100e6,
            oracle: oracle,
            maxOracleAge: 24 hours,
            maxOracleDevBps: 300,
            twapWindow: 600,
            maxTwapDevTicks: 300
        });
    }
}
