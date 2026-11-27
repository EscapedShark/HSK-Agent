// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {AgentExecutor} from "../src/AgentExecutor.sol";
import {DeployBase} from "./Deploy.s.sol";

contract DeployTestnet is DeployBase {
    address internal constant USDT_PLACEHOLDER = 0x000000000000000000000000000000000000dEaD;

    /// @notice Deploys an executor with no pools so the owner can rehearse administrative actions.
    function run() external returns (AgentExecutor executor) {
        address usdt = vm.envOr("TESTNET_USDT_ADDRESS", USDT_PLACEHOLDER);
        AgentExecutor.PoolSettings[] memory pools = new AgentExecutor.PoolSettings[](0);
        executor = _deploy(usdt, pools);
    }
}
