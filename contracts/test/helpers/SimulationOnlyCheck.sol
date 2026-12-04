// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import {
    AutomationCompatible
} from "../../src/vendor/chainlink-contracts-1.4.0/src/v0.8/automation/AutomationCompatible.sol";

/// @notice An upkeep built on Chainlink's own `AutomationCompatible` base whose check carries the
///         `cannotExecute` guard: it reverts unless tx.origin is the zero address, which is only true
///         in an off-chain simulation.
/// @dev    Kept in a file of its own, and deployed by the tests from its compiled artifact (see
///         Vendored.sol). Importing Chainlink's sources into a test file would pull that whole file,
///         and everything it imports, into the compiler settings reserved for the vendored code.
contract SimulationOnlyCheck is AutomationCompatible {
    uint256 public performed;

    function checkUpkeep(bytes calldata) external view override cannotExecute returns (bool, bytes memory) {
        return (true, "");
    }

    function performUpkeep(bytes calldata) external override {
        performed += 1;
    }
}
