// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface Vm {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function prank(address sender) external;
    function startPrank(address msgSender, address txOrigin) external;
    function stopPrank() external;
    function mockCall(address callee, bytes calldata data, bytes calldata returnData) external;
    function clearMockedCalls() external;
    function warp(uint256 timestamp) external;
    function expectRevert(bytes4 selector) external;
    function expectEmit(bool topic1, bool topic2, bool topic3, bool data, address emitter) external;
    function envOr(string calldata name, string calldata defaultValue) external returns (string memory);
    function createSelectFork(string calldata rpcUrl, uint256 blockNumber) external returns (uint256);
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
}

abstract contract TestAssertions {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    function assertEq(uint256 actual, uint256 expected) internal pure {
        require(actual == expected, "unexpected uint256");
    }

    function assertEq(int256 actual, int256 expected) internal pure {
        require(actual == expected, "unexpected int256");
    }

    function assertEq(address actual, address expected) internal pure {
        require(actual == expected, "unexpected address");
    }

    function assertEq(bytes32 actual, bytes32 expected) internal pure {
        require(actual == expected, "unexpected bytes32");
    }

    function assertTrue(bool actual) internal pure {
        require(actual, "expected true");
    }

    function assertFalse(bool actual) internal pure {
        require(!actual, "expected false");
    }
}
