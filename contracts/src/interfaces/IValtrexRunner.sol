// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @notice The two things the hub and the runner have to agree on: the callback the hub requests and
///         the acknowledgement the hub listens for. Both contracts compile against this file, so they
///         cannot drift apart.
interface IValtrexRunner {
    /// @notice Emitted once per delivered callback. The hub subscribes to this as its acknowledgement.
    /// @param outcome One of the runner's OUTCOME_* values.
    /// @param replay True when this dispatch had already been executed and nothing was run again.
    event UpkeepExecuted(uint256 indexed jobId, uint256 indexed dispatchId, uint8 outcome, bool replay, uint256 gasUsed);

    /// @param hub Filled in by Reactive with the address of the reactive contract that asked for this callback.
    /// @param jobId The hub's job. Decides which forwarder performs the upkeep.
    /// @param dispatchId The idempotency key: one per check the hub wants run, shared by its retries.
    /// @param target The upkeep contract.
    /// @param checkData Passed to the upkeep's check unchanged, as registered.
    /// @param trigger Empty for a custom-logic upkeep (`checkUpkeep`). For a log-trigger upkeep, the
    ///        ABI-encoded origin `Log`, which is handed to `checkLog`.
    function execute(
        address hub,
        uint256 jobId,
        uint256 dispatchId,
        address target,
        bytes calldata checkData,
        bytes calldata trigger
    ) external;
}
