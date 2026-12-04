// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";

import { UpkeepForwarder } from "./UpkeepForwarder.sol";
import { IUpkeep, ILogUpkeep, Log } from "./interfaces/AutomationTypes.sol";

/// @title ValtrexRunner
/// @notice Destination-chain half of Valtrex. Receives a callback from the hub on Reactive Network and
///         does what a Chainlink Automation node used to do: simulate the upkeep's check, and if it says
///         work is needed, perform it.
/// @dev Three rules shape this contract:
///      1. Reactive charges for a callback whether or not it succeeds and never retries one, so after
///         authentication `execute` never reverts. Every failure becomes an outcome in the acknowledgement.
///      2. Reactive can deliver the same callback twice, so a dispatch is executed at most once and a
///         repeat delivery only re-emits the original acknowledgement.
///      3. Chainlink ran checks as off-chain simulations. Here the check runs on-chain inside a call
///         that always reverts, which gives the same guarantee: a check can never change state.
contract ValtrexRunner is AbstractCallback {
    uint8 public constant OUTCOME_PERFORMED = 1;
    uint8 public constant OUTCOME_NOT_NEEDED = 2;
    uint8 public constant OUTCOME_CHECK_FAILED = 3;
    uint8 public constant OUTCOME_PERFORM_FAILED = 4;

    /// @dev Largest check return value that is copied. Chainlink capped performData at 5,000 bytes.
    uint256 private constant MAX_CHECK_RETURN_BYTES = 8192;
    /// @dev Gas held back so the outcome can always be stored and acknowledged.
    uint256 private constant FINALIZE_GAS = 60_000;

    /// @notice Emitted once per delivered callback. The hub subscribes to this as its acknowledgement.
    /// @param replay True when this dispatch had already been executed and nothing was run again.
    event UpkeepExecuted(uint256 indexed jobId, uint256 indexed dispatchId, uint8 outcome, bool replay, uint256 gasUsed);

    /// @dev Carries a simulated check's answer out of the call that is rolled back.
    error SimulationResult(bool upkeepNeeded, bytes performData);
    error OnlySelf();

    /// @notice Outcome recorded for a dispatch, or 0 if it has not been executed here.
    mapping(uint256 dispatchId => uint8 outcome) public outcomeOf;

    bytes32 private immutable FORWARDER_INIT_CODE_HASH = keccak256(type(UpkeepForwarder).creationCode);

    /// @param callbackProxy_ Reactive's callback proxy on this chain.
    /// @param hub_ The ValtrexHub on Reactive Network allowed to drive this runner.
    constructor(IPayable callbackProxy_, address hub_) payable AbstractCallback(callbackProxy_, hub_) { }

    /// @notice Entry point for callbacks from the hub.
    /// @param hub_ Filled in by Reactive with the address of the reactive contract that asked for this callback.
    /// @param jobId The hub's job. Decides which forwarder performs the upkeep.
    /// @param dispatchId Unique per attempt-group on the hub; the idempotency key.
    /// @param target The upkeep contract.
    /// @param checkData Passed to the upkeep's check unchanged, as registered.
    /// @param trigger Empty for a custom-logic upkeep (`checkUpkeep`). For a log-trigger upkeep, the
    ///        ABI-encoded origin `Log`, which is handed to `checkLog`.
    function execute(
        address hub_,
        uint256 jobId,
        uint256 dispatchId,
        address target,
        bytes calldata checkData,
        bytes calldata trigger
    ) external onlyServiceProvider onlyCallbackSender(hub_) {
        uint8 recorded = outcomeOf[dispatchId];
        if (recorded != 0) {
            emit UpkeepExecuted(jobId, dispatchId, recorded, true, 0);
            return;
        }

        uint256 gasAtStart = gasleft();
        uint8 outcome = _checkThenPerform(jobId, target, checkData, trigger);
        outcomeOf[dispatchId] = outcome;
        emit UpkeepExecuted(jobId, dispatchId, outcome, false, gasAtStart - gasleft());
    }

    /// @notice The address that will call `performUpkeep` for a job. Known before the forwarder exists,
    ///         so an upkeep owner can authorise it up front.
    function forwarderOf(uint256 jobId) public view returns (address) {
        return address(
            uint160(
                uint256(
                    keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(jobId), FORWARDER_INIT_CODE_HASH))
                )
            )
        );
    }

    /// @notice Deploys a job's forwarder ahead of its first run. Anyone may call this; it is optional.
    function deployForwarder(uint256 jobId) external returns (address forwarder) {
        forwarder = forwarderOf(jobId);
        if (forwarder.code.length == 0) new UpkeepForwarder{ salt: bytes32(jobId) }();
    }

    /// @notice Runs an upkeep's check and reverts with the answer. Only callable by this contract.
    /// @dev Always reverts: with `SimulationResult` when the check ran, with anything else when it did not.
    function simulateCheck(address target, bytes calldata checkData, bytes calldata trigger) external {
        if (msg.sender != address(this)) revert OnlySelf();

        bytes memory callData;
        if (trigger.length == 0) {
            callData = abi.encodeCall(IUpkeep.checkUpkeep, (checkData));
        } else {
            Log memory log = abi.decode(trigger, (Log));
            // Reactive's log record has no timestamp, so the upkeep is shown the delivery time instead.
            log.timestamp = block.timestamp;
            callData = abi.encodeCall(ILogUpkeep.checkLog, (log, checkData));
        }

        (bool ok, bytes memory returned) = _callWithBoundedReturn(target, callData);
        if (!ok) revert();
        (bool upkeepNeeded, bytes memory performData) = abi.decode(returned, (bool, bytes));
        revert SimulationResult(upkeepNeeded, performData);
    }

    function _checkThenPerform(uint256 jobId, address target, bytes calldata checkData, bytes calldata trigger)
        private
        returns (uint8)
    {
        if (gasleft() <= FINALIZE_GAS) return OUTCOME_CHECK_FAILED;

        bytes memory performData;
        try this.simulateCheck{ gas: gasleft() - FINALIZE_GAS }(target, checkData, trigger) {
            return OUTCOME_CHECK_FAILED; // unreachable: simulateCheck always reverts
        } catch (bytes memory reason) {
            if (reason.length < 4 || bytes4(reason) != SimulationResult.selector) return OUTCOME_CHECK_FAILED;
            bool upkeepNeeded;
            assembly ("memory-safe") {
                // Drop the 4-byte selector in place so the rest decodes as (bool, bytes).
                let length := mload(reason)
                reason := add(reason, 4)
                mstore(reason, sub(length, 4))
            }
            (upkeepNeeded, performData) = abi.decode(reason, (bool, bytes));
            if (!upkeepNeeded) return OUTCOME_NOT_NEEDED;
        }

        address forwarder = forwarderOf(jobId);
        if (forwarder.code.length == 0) {
            try new UpkeepForwarder{ salt: bytes32(jobId) }() { }
            catch {
                return OUTCOME_PERFORM_FAILED;
            }
        }

        if (gasleft() <= FINALIZE_GAS) return OUTCOME_PERFORM_FAILED;
        try UpkeepForwarder(forwarder).forward(
            target, gasleft() - FINALIZE_GAS, abi.encodeCall(IUpkeep.performUpkeep, (performData))
        ) returns (bool success) {
            return success ? OUTCOME_PERFORMED : OUTCOME_PERFORM_FAILED;
        } catch {
            return OUTCOME_PERFORM_FAILED;
        }
    }

    /// @dev Low-level call that refuses to copy more than `MAX_CHECK_RETURN_BYTES` of return data, so a
    ///      hostile upkeep cannot make this contract pay to copy a huge return value.
    function _callWithBoundedReturn(address target, bytes memory callData)
        private
        returns (bool ok, bytes memory returned)
    {
        uint256 cap = MAX_CHECK_RETURN_BYTES;
        assembly ("memory-safe") {
            ok := call(gas(), target, 0, add(callData, 0x20), mload(callData), 0, 0)
            let size := returndatasize()
            if gt(size, cap) {
                ok := 0
                size := 0
            }
            returned := mload(0x40)
            mstore(returned, size)
            returndatacopy(add(returned, 0x20), 0, size)
            mstore(0x40, add(add(returned, 0x20), and(add(size, 31), not(31))))
        }
    }
}
