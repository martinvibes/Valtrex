// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test, Vm } from "forge-std/Test.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { AbstractPayer } from "@reactive/src/base/AbstractPayer.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";

import { ValtrexRunner } from "../src/ValtrexRunner.sol";
import { UpkeepForwarder } from "../src/UpkeepForwarder.sol";
import { Log } from "../src/interfaces/AutomationTypes.sol";
import {
    Vendored,
    IERC20BalanceMonitor,
    IUpkeepCounter,
    ILogUpkeepCounter,
    ISimulationOnlyCheck
} from "./helpers/Vendored.sol";
import { TestToken } from "./helpers/TestToken.sol";
import {
    RevertingCheck,
    RevertingPerform,
    WritingCheck,
    ReturnBomb,
    SenderRecorder,
    LogRecorder,
    HogCheck,
    HogPerform
} from "./helpers/AwkwardUpkeeps.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { EnvironmentDeployer } from "reactive-test-lib/env/EnvironmentDeployer.sol";

contract ValtrexRunnerTest is Test {
    uint8 constant PERFORMED = 1;
    uint8 constant NOT_NEEDED = 2;
    uint8 constant CHECK_FAILED = 3;
    uint8 constant PERFORM_FAILED = 4;

    bytes32 constant ACK_TOPIC = keccak256("UpkeepExecuted(uint256,uint256,uint8,bool,uint256)");

    address proxy = makeAddr("callbackProxy");
    address hub = makeAddr("hub");
    address alice = makeAddr("alice");

    ValtrexRunner runner;

    struct Ack {
        uint256 jobId;
        uint256 dispatchId;
        uint8 outcome;
        bool replay;
        uint256 gasUsed;
    }

    function setUp() public {
        runner = new ValtrexRunner(IPayable(payable(proxy)), hub);
        vm.warp(1_800_000_000);
    }

    // ---------------------------------------------------------------- helpers

    function _deliver(uint256 jobId, uint256 dispatchId, address target, bytes memory checkData, bytes memory trigger)
        internal
        returns (Ack memory)
    {
        vm.recordLogs();
        vm.prank(proxy);
        runner.execute(hub, jobId, dispatchId, target, checkData, trigger);
        return _lastAck();
    }

    function _deliver(uint256 jobId, uint256 dispatchId, address target) internal returns (Ack memory) {
        return _deliver(jobId, dispatchId, target, "", "");
    }

    function _lastAck() internal returns (Ack memory ack) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; --i) {
            Vm.Log memory l = logs[i - 1];
            if (l.emitter == address(runner) && l.topics[0] == ACK_TOPIC) {
                ack.jobId = uint256(l.topics[1]);
                ack.dispatchId = uint256(l.topics[2]);
                (ack.outcome, ack.replay, ack.gasUsed) = abi.decode(l.data, (uint8, bool, uint256));
                return ack;
            }
        }
        fail("runner emitted no UpkeepExecuted acknowledgement");
    }

    // ------------------------------------------------- check, then perform

    function test_performsUpkeepWhenCheckSaysWorkIsNeeded() public {
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);

        Ack memory ack = _deliver(1, 100, address(counter));

        assertEq(counter.counter(), 1, "Chainlink's UpkeepCounter was not performed");
        assertEq(ack.jobId, 1);
        assertEq(ack.dispatchId, 100);
        assertEq(ack.outcome, PERFORMED);
        assertFalse(ack.replay);
        assertGt(ack.gasUsed, 0, "gas used by the upkeep was not reported");
    }

    function test_doesNotPerformWhenCheckSaysNo() public {
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 1 hours);
        _deliver(1, 100, address(counter)); // first run is always eligible

        Ack memory tooSoon = _deliver(1, 101, address(counter));
        assertEq(tooSoon.outcome, NOT_NEEDED);
        assertEq(counter.counter(), 1, "performed although the interval had not elapsed");

        vm.warp(block.timestamp + 1 hours);
        Ack memory due = _deliver(1, 102, address(counter));
        assertEq(due.outcome, PERFORMED);
        assertEq(counter.counter(), 2);
    }

    // ------------------------------------------------------- authentication

    function test_rejectsCallersOtherThanTheCallbackProxy() public {
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);

        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, alice, proxy));
        vm.prank(alice);
        runner.execute(hub, 1, 100, address(counter), "", "");

        assertEq(counter.counter(), 0);
    }

    function test_rejectsCallbacksRequestedByAnotherReactiveContract() public {
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);
        address impostor = makeAddr("impostorHub");

        vm.expectRevert(abi.encodeWithSelector(AbstractCallback.CallbackNotAuthorized.selector, impostor, hub));
        vm.prank(proxy);
        runner.execute(impostor, 1, 100, address(counter), "", "");

        assertEq(counter.counter(), 0);
    }

    // ---------------------------------------------------------- idempotency

    function test_secondDeliveryOfTheSameDispatchDoesNotPerformAgain() public {
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);

        Ack memory first = _deliver(1, 100, address(counter));
        Ack memory second = _deliver(1, 100, address(counter));

        assertEq(counter.counter(), 1, "a duplicated callback performed the upkeep twice");
        assertFalse(first.replay);
        assertTrue(second.replay, "duplicate delivery was not flagged as a replay");
        assertEq(second.outcome, PERFORMED, "replay must re-acknowledge the original outcome");
        assertEq(runner.outcomeOf(100), PERFORMED);
    }

    // ------------------------------------------- never revert after auth

    function test_checkThatRevertsIsReportedNotPropagated() public {
        RevertingCheck target = new RevertingCheck();

        Ack memory ack = _deliver(1, 100, address(target));

        assertEq(ack.outcome, CHECK_FAILED);
    }

    /// Chainlink's `cannotExecute` guard only lets a check run in an off-chain simulation. Valtrex runs
    /// checks on-chain, so such an upkeep cannot be served: the failure is reported, nothing is performed.
    function test_checkGuardedByChainlinksCannotExecuteIsReportedAsFailed() public {
        ISimulationOnlyCheck upkeep = Vendored.simulationOnlyCheck();

        Ack memory ack = _deliver(1, 1, address(upkeep));

        assertEq(ack.outcome, CHECK_FAILED);
        assertEq(upkeep.performed(), 0);
    }

    function test_performThatRevertsIsReportedNotPropagated() public {
        RevertingPerform target = new RevertingPerform();

        Ack memory ack = _deliver(1, 100, address(target));

        assertEq(ack.outcome, PERFORM_FAILED);
    }

    function test_targetWithNoCodeIsReportedNotPropagated() public {
        Ack memory ack = _deliver(1, 100, makeAddr("notAContract"));

        assertEq(ack.outcome, CHECK_FAILED);
    }

    function test_oversizedCheckReturnDataCannotExhaustTheCallback() public {
        ReturnBomb bomb = new ReturnBomb();

        vm.recordLogs();
        vm.prank(proxy);
        runner.execute{ gas: 700_000 }(hub, 1, 100, address(bomb), "", "");
        Ack memory ack = _lastAck();

        assertEq(ack.outcome, CHECK_FAILED, "oversized return data must be rejected, not copied");
        assertEq(bomb.performs(), 0);
    }

    function test_undecodableTriggerIsReportedNotPropagated() public {
        LogRecorder target = new LogRecorder();

        Ack memory ack = _deliver(1, 100, address(target), "", hex"deadbeef");

        assertEq(ack.outcome, CHECK_FAILED);
        assertEq(target.performs(), 0);
    }

    // -------------------------------------------------- simulated checks

    function test_stateWrittenByACheckIsRolledBackLikeAnOffchainSimulation() public {
        WritingCheck target = new WritingCheck();

        Ack memory ack = _deliver(1, 100, address(target));

        assertEq(ack.outcome, PERFORMED);
        assertEq(target.performs(), 1);
        assertEq(target.checksSeen(), 0, "the check's storage write leaked out of its simulation");
    }

    // ---------------------------------------------------------- forwarders

    function test_performIsSentFromTheJobsOwnForwarder() public {
        SenderRecorder target = new SenderRecorder();
        address forwarder7 = runner.forwarderOf(7);
        address forwarder8 = runner.forwarderOf(8);

        assertTrue(forwarder7 != address(0) && forwarder7 != forwarder8, "each job needs its own forwarder address");
        assertEq(forwarder7.code.length, 0, "forwarder address must be known before it is deployed");

        _deliver(7, 100, address(target));
        assertEq(target.lastSender(), forwarder7);

        _deliver(8, 101, address(target));
        assertEq(target.lastSender(), forwarder8);

        _deliver(7, 102, address(target));
        assertEq(target.lastSender(), forwarder7, "second run of a job must reuse its forwarder");
    }

    function test_forwarderRefusesCallersOtherThanItsRunner() public {
        SenderRecorder target = new SenderRecorder();
        _deliver(7, 100, address(target)); // deploys job 7's forwarder
        UpkeepForwarder forwarder = UpkeepForwarder(runner.forwarderOf(7));

        vm.expectRevert(UpkeepForwarder.OnlyRunner.selector);
        vm.prank(alice);
        forwarder.forward(address(target), 100_000, abi.encodeWithSignature("performUpkeep(bytes)", ""));
    }

    function test_forwarderCanBeDeployedAheadOfTheFirstRun() public {
        SenderRecorder target = new SenderRecorder();

        vm.prank(alice);
        address deployed = runner.deployForwarder(7);

        assertEq(deployed, runner.forwarderOf(7));
        assertGt(deployed.code.length, 0, "deployForwarder left no code at the predicted address");

        _deliver(7, 100, address(target));
        assertEq(target.lastSender(), deployed);
        assertEq(runner.deployForwarder(7), deployed, "deploying twice must be a harmless no-op");
    }

    function test_runsChainlinkErc20BalanceMonitorUnmodified() public {
        TestToken token = new TestToken();
        IERC20BalanceMonitor monitor = Vendored.erc20BalanceMonitor(address(token), runner.forwarderOf(7), 0);
        token.mint(address(monitor), 100 ether);
        token.mint(alice, 2 ether);
        _watch(monitor, alice, 5 ether, 10 ether);

        Ack memory ack = _deliver(7, 100, address(monitor));

        assertEq(ack.outcome, PERFORMED);
        assertEq(token.balanceOf(alice), 10 ether, "alice was not topped up to the monitor's target level");
        assertEq(token.balanceOf(address(monitor)), 92 ether);
    }

    function test_upkeepAuthorisedForOneJobCannotBePerformedThroughAnother() public {
        TestToken token = new TestToken();
        IERC20BalanceMonitor monitor = Vendored.erc20BalanceMonitor(address(token), runner.forwarderOf(7), 0);
        token.mint(address(monitor), 100 ether);
        token.mint(alice, 2 ether);
        _watch(monitor, alice, 5 ether, 10 ether);

        Ack memory ack = _deliver(8, 100, address(monitor)); // a stranger's job pointed at the same monitor

        assertEq(ack.outcome, PERFORM_FAILED);
        assertEq(token.balanceOf(alice), 2 ether, "job 8 moved funds through a monitor that only trusts job 7");
    }

    // ---------------------------------------------------------- log trigger

    function test_runsChainlinkLogTriggerUpkeepUnmodified() public {
        ILogUpkeepCounter counter = Vendored.logUpkeepCounter(1_000_000);
        bytes32[] memory topics = new bytes32[](1);
        topics[0] = keccak256("Trigger(uint256)");
        Log memory log = Log({
            index: 3,
            timestamp: 0,
            txHash: bytes32(uint256(0xabc)),
            blockNumber: 555,
            blockHash: bytes32(uint256(0xdef)),
            source: address(counter),
            topics: topics,
            data: abi.encode(uint256(1))
        });

        Ack memory ack = _deliver(1, 100, address(counter), "", abi.encode(log));

        assertEq(ack.outcome, PERFORMED);
        assertEq(counter.counter(), 1, "Chainlink's LogUpkeepCounter was not performed");
    }

    function test_logTriggerUpkeepSeesTheOriginLogAndItsCheckData() public {
        LogRecorder target = new LogRecorder();
        bytes32[] memory topics = new bytes32[](2);
        topics[0] = keccak256("Transfer(address,address,uint256)");
        topics[1] = bytes32(uint256(uint160(alice)));
        Log memory log = Log({
            index: 3,
            timestamp: 0,
            txHash: bytes32(uint256(0xabc)),
            blockNumber: 555,
            blockHash: bytes32(uint256(0xdef)),
            source: address(0xBEEF),
            topics: topics,
            data: abi.encode(uint256(42))
        });

        _deliver(1, 100, address(target), hex"c0ffee", abi.encode(log));

        (uint256 index, uint256 timestamp, bytes32 txHash, uint256 blockNumber, bytes32 blockHash, address source, bytes memory data)
        = target.seen();
        assertEq(index, 3);
        assertEq(txHash, bytes32(uint256(0xabc)));
        assertEq(blockNumber, 555);
        assertEq(blockHash, bytes32(uint256(0xdef)));
        assertEq(source, address(0xBEEF));
        assertEq(data, abi.encode(uint256(42)));
        assertEq(target.seenTopics().length, 2);
        assertEq(target.seenTopics()[1], bytes32(uint256(uint160(alice))));
        assertEq(target.seenCheckData(), hex"c0ffee");
        // Reactive's log record carries no timestamp, so the runner stamps the delivery time.
        assertEq(timestamp, 1_800_000_000);
    }

    // ------------------------------------------------------ never out of gas

    /// @dev A delivery with a chosen amount of gas and every account cold, as on a real chain.
    function _deliverCold(uint256 jobId, uint256 dispatchId, address target, uint256 gas_) internal returns (bool ok) {
        bytes memory call_ = abi.encodeCall(runner.execute, (hub, jobId, dispatchId, target, new bytes(256), ""));
        vm.cool(address(runner));
        vm.cool(target);
        vm.cool(runner.forwarderOf(jobId));
        vm.prank(proxy);
        (ok,) = address(runner).call{ gas: gas_ }(call_);
    }

    /// The first time a job runs, its forwarder has to be deployed too. A check that left almost no gas
    /// used to let that deployment eat what was held back for the acknowledgement, and `execute` ran out
    /// of gas: a callback paid for, nothing recorded, and five retries ending the same way.
    function test_checkThatUsesAllItsGasIsStillAcknowledgedOnTheJobsFirstRun() public {
        HogCheck target = new HogCheck(0, 3000);

        assertTrue(_deliverCold(7, 100, address(target), 1_000_000), "execute() ran out of gas");

        assertEq(runner.outcomeOf(100), PERFORM_FAILED, "the check said yes and nothing was left to perform with");
    }

    function test_executeNeverRunsOutOfGasWhateverTheUpkeepDoesWithIt() public {
        address[4] memory targets = [
            address(new HogCheck(0, 3000)),
            address(new HogCheck(8000, 6000)),
            address(new HogPerform(0)),
            address(new HogPerform(8000))
        ];
        uint256 snapshot = vm.snapshotState();
        // About 250,000 reaches the runner from a callback with the smallest gas limit the hub accepts.
        // The scan starts well below that, where the forwarder cannot be afforded at all.
        for (uint256 t = 0; t < targets.length; ++t) {
            for (uint256 gas_ = 100_000; gas_ <= 3_000_000; gas_ += 25_000) {
                assertTrue(_deliverCold(1, 1, targets[t], gas_), "execute() ran out of gas");
                assertTrue(runner.outcomeOf(1) != 0, "no outcome recorded");
                vm.revertToState(snapshot);
            }
        }
    }

    /// The hub accepts gas limits from 400,000. Through Reactive's real callback proxy, that must be enough
    /// for a job's very first run: deploy its forwarder, check, perform and acknowledge.
    function test_smallestGasLimitTheHubAcceptsCoversAJobsFirstRunThroughTheRealProxy() public {
        address sender = makeAddr("reactiveCallbackSender");
        address[] memory senders = new address[](1);
        senders[0] = sender;
        address realProxy = EnvironmentDeployer.deployCallbackProxy(address(this), senders);
        ValtrexRunner viaProxy = new ValtrexRunner(IPayable(payable(realProxy)), hub);
        SenderRecorder target = new SenderRecorder();
        vm.txGasPrice(0);
        vm.fee(0);

        ISystemContract.CallbackConfiguration_V_1_0 memory config = ISystemContract.CallbackConfiguration_V_1_0({
            chainId: block.chainid,
            recipient: address(viaProxy),
            gasLimit: 400_000,
            payload: abi.encodeCall(viaProxy.execute, (hub, 1, 1, address(target), "", ""))
        });
        vm.cool(address(viaProxy));
        vm.cool(address(target));
        vm.cool(realProxy);
        vm.prank(sender, sender);
        (bool delivered,) =
            realProxy.call{ gas: 400_000 }(abi.encodeWithSignature("deliverCallback(uint8,bytes)", uint8(0), abi.encode(config)));

        assertTrue(delivered);
        assertEq(viaProxy.outcomeOf(1), PERFORMED);
        assertEq(target.lastSender(), viaProxy.forwarderOf(1));
    }

    // ---------------------------------------------------------------- utils

    function _watch(IERC20BalanceMonitor monitor, address who, uint96 minBalance, uint96 topUpLevel) internal {
        address[] memory addrs = new address[](1);
        uint96[] memory mins = new uint96[](1);
        uint96[] memory levels = new uint96[](1);
        (addrs[0], mins[0], levels[0]) = (who, minBalance, topUpLevel);
        monitor.setWatchList(addrs, mins, levels);
    }
}
