// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @notice ABI-identical copy of Chainlink's `Log` struct (automation/interfaces/ILogAutomation.sol).
/// @dev Redeclared here instead of imported so Valtrex's own contracts do not inherit the compiler
///      settings of the vendored Chainlink sources.
struct Log {
    uint256 index;
    uint256 timestamp;
    bytes32 txHash;
    uint256 blockNumber;
    bytes32 blockHash;
    address source;
    bytes32[] topics;
    bytes data;
}

/// @notice Chainlink Automation "custom logic" upkeep (AutomationCompatibleInterface).
interface IUpkeep {
    function checkUpkeep(bytes calldata checkData) external returns (bool upkeepNeeded, bytes memory performData);
    function performUpkeep(bytes calldata performData) external;
}

/// @notice Chainlink Automation "log trigger" upkeep (ILogAutomation).
interface ILogUpkeep {
    function checkLog(Log calldata log, bytes memory checkData)
        external
        returns (bool upkeepNeeded, bytes memory performData);
    function performUpkeep(bytes calldata performData) external;
}
