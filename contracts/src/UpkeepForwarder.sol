// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title UpkeepForwarder
/// @notice The address an upkeep sees as `msg.sender` when Valtrex performs it. One per job.
/// @dev Mirrors Chainlink Automation 2.1, where every upkeep has its own forwarder: an upkeep that
///      restricts `performUpkeep` to its keeper/forwarder address authorises exactly one job, so a
///      stranger registering a second job against the same contract gets a different, unauthorised sender.
contract UpkeepForwarder {
    error OnlyRunner();

    /// @notice The runner that deployed this forwarder and is the only caller allowed to use it.
    address public immutable RUNNER;

    constructor() {
        RUNNER = msg.sender;
    }

    /// @notice Calls `target` with `data`, forwarding at most `gasAmount` gas.
    /// @return success Whether the call succeeded. Return data is deliberately discarded.
    function forward(address target, uint256 gasAmount, bytes calldata data) external returns (bool success) {
        if (msg.sender != RUNNER) revert OnlyRunner();
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, data.offset, data.length)
            success := call(gasAmount, target, 0, ptr, data.length, 0, 0)
        }
    }
}
