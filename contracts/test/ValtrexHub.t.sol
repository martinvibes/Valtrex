// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { ReactiveTest, FeeMode, CallbackResult } from "reactive-test-lib/ReactiveTest.sol";
import { OmniConstants } from "reactive-test-lib/OmniConstants.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { AbstractPayer } from "@reactive/src/base/AbstractPayer.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { SystemContract } from "@system/omni/SystemContract.sol";

import { ValtrexHub } from "../src/ValtrexHub.sol";
import { ValtrexRunner } from "../src/ValtrexRunner.sol";
import { Vendored, IERC20BalanceMonitor, IUpkeepCounter, ILogUpkeepCounter } from "./helpers/Vendored.sol";
import { TestToken } from "./helpers/TestToken.sol";
import { LogRecorder } from "./helpers/AwkwardUpkeeps.sol";
import { Log } from "../src/interfaces/AutomationTypes.sol";

/// @dev Emits an event shaped exactly like the runner's acknowledgement, from the wrong contract.
contract FakeAcker {
    event UpkeepExecuted(uint256 indexed jobId, uint256 indexed dispatchId, uint8 outcome, bool replay, uint256 gasUsed);

    function fake(uint256 jobId, uint256 dispatchId) external {
        emit UpkeepExecuted(jobId, dispatchId, 1, false, 0);
    }
}

/// @notice Drives ValtrexHub + ValtrexRunner through Reactive's own system contract and callback
///         proxy (deployed for real by reactive-test-lib), with unmodified Chainlink upkeeps as targets.
contract ValtrexHubTest is ReactiveTest {
    uint256 constant LASNA = 5318007;
    uint256 constant BASE = 84532;
    uint256 constant UNICHAIN = 1301;

    uint256 constant IGNORE = OmniConstants.REACTIVE_IGNORE;
    uint256 constant TRANSFER = uint256(keccak256("Transfer(address,address,uint256)"));
    uint256 constant ACK = uint256(keccak256("UpkeepExecuted(uint256,uint256,uint8,bool,uint256)"));
    uint256 constant CRON10 = uint256(OmniConstants.CRON_TOPIC_10);

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");

    ValtrexHub hub;
    ValtrexRunner runner;
    TestToken token;
    IERC20BalanceMonitor monitor;

    function setUp() public {
        vm.roll(1000);
        vm.warp(1_800_000_000);

        _reactiveSetUp(LASNA);
        address proxy = _registerChain(BASE);

        hub = new ValtrexHub(CRON10);
        runner = new ValtrexRunner(IPayable(payable(proxy)), address(hub));
        hub.setRunner(BASE, address(runner));
        _registerContract(LASNA, address(hub));
        _registerContract(BASE, address(runner));

        // Chainlink's ERC20BalanceMonitor keeps alice's token balance above 5 by topping her up to 10.
        // Its "keeper registry" (the only address allowed to perform it) is job 1's forwarder.
        token = new TestToken();
        _registerContract(BASE, address(token));
        monitor = Vendored.erc20BalanceMonitor(address(token), runner.forwarderOf(1), 0);
        _registerContract(BASE, address(monitor));
        token.mint(address(monitor), 1000 ether);
        token.mint(alice, 10 ether);
        token.mint(bob, 10 ether);
        address[] memory addrs = new address[](1);
        uint96[] memory mins = new uint96[](1);
        uint96[] memory levels = new uint96[](1);
        (addrs[0], mins[0], levels[0]) = (alice, 5 ether, 10 ether);
        monitor.setWatchList(addrs, mins, levels);

        vm.deal(address(this), 100 ether);
        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
    }

    receive() external payable { }

    // ================================================================= helpers

    function _transfersFrom(address from) internal view returns (ValtrexHub.Trigger memory) {
        return ValtrexHub.Trigger(BASE, address(token), TRANSFER, uint256(uint160(from)), IGNORE, IGNORE);
    }

    function _job(address target, ValtrexHub.Trigger memory trigger) internal pure returns (ValtrexHub.JobParams memory p) {
        p.chainId = BASE;
        p.target = target;
        p.triggers = new ValtrexHub.Trigger[](1);
        p.triggers[0] = trigger;
    }

    /// @dev Job 1: wake Chainlink's balance monitor whenever alice sends tokens.
    function _registerMonitorJob() internal returns (uint256 jobId) {
        jobId = hub.registerJob{ value: 1 ether }(_job(address(monitor), _transfersFrom(alice)));
    }

    function _spend(address from, uint256 amount) internal {
        _switchToChain(BASE);
        vm.prank(from);
        token.transfer(carol, amount);
        _switchToChain(LASNA);
    }

    /// @dev One reactive cycle. Reactive swallows a revert inside react() (and still bills it), so a
    ///      test could pass while the hub was silently failing; every cycle rules that out.
    function _cycle() internal returns (CallbackResult[] memory results) {
        results = _react(FeeMode.Subsidized);
        _assertNotEmitted(OmniConstants.SYSTEM_ADDR, OmniConstants.TOPIC_REACTIVE_CONTRACT_REVERTED);
    }

    /// @dev Same, with Reactive's real fee charging switched on.
    function _paidCycle() internal returns (CallbackResult[] memory results) {
        results = _react(FeeMode.Metered);
        _assertNotEmitted(OmniConstants.SYSTEM_ADDR, OmniConstants.TOPIC_REACTIVE_CONTRACT_REVERTED);
    }

    /// @dev Advances to the next Cron10 boundary and runs a cycle.
    function _tick() internal returns (CallbackResult[] memory) {
        vm.roll((block.number / 10 + 1) * 10);
        _emitCron(block.number);
        return _cycle();
    }

    function _asSystem() internal {
        vm.prank(OmniConstants.SYSTEM_ADDR);
    }

    // ============================================== event -> check -> perform

    function test_tokenSpendTopsUpWalletThroughUnmodifiedChainlinkMonitor() public {
        uint256 jobId = _registerMonitorJob();
        assertEq(jobId, 1, "first job must get id 1; the monitor trusts job 1's forwarder");

        _spend(alice, 9 ether); // alice drops to 1, below the monitor's minimum of 5

        CallbackResult[] memory callbacks = _cycle();

        assertEq(callbacks.length, 1, "one wake event must produce exactly one callback");
        assertTrue(callbacks[0].success, "callback delivery failed");
        assertEq(callbacks[0].destChainId, BASE);
        assertEq(callbacks[0].recipient, address(runner));
        assertEq(token.balanceOf(alice), 10 ether, "alice was not topped back up to 10");
    }

    function test_eventOutsideTheFilterDoesNotWakeTheJob() public {
        uint256 jobId = _registerMonitorJob();

        _spend(bob, 9 ether); // the job watches alice, not bob

        assertEq(_cycle().length, 0);
        assertEq(hub.getStats(jobId).dispatched, 0);
    }

    /// Something Chainlink Automation could not do: the event that wakes an upkeep is on a different
    /// chain from the upkeep. Here a token on Unichain wakes Chainlink's balance monitor on Base.
    function test_eventOnOneChainWakesAnUpkeepOnAnother() public {
        _registerChain(UNICHAIN);
        TestToken remote = new TestToken();
        _registerContract(UNICHAIN, address(remote));
        remote.mint(alice, 1 ether);
        uint256 jobId = hub.registerJob{ value: 1 ether }(
            _job(
                address(monitor),
                ValtrexHub.Trigger(UNICHAIN, address(remote), TRANSFER, uint256(uint160(alice)), IGNORE, IGNORE)
            )
        );

        _spend(alice, 9 ether); // alice runs low on Base, but this job does not watch Base
        assertEq(_cycle().length, 0, "an event on Base woke a job that only watches Unichain");
        assertEq(token.balanceOf(alice), 1 ether);

        _switchToChain(UNICHAIN);
        vm.prank(alice);
        remote.transfer(carol, 1);
        _switchToChain(LASNA);

        vm.expectEmit(address(hub));
        emit ValtrexHub.Dispatched(jobId, 1, hub.CAUSE_EVENT(), 1, UNICHAIN, 0);
        CallbackResult[] memory callbacks = _cycle();

        assertEq(callbacks.length, 1);
        assertEq(callbacks[0].destChainId, BASE, "the upkeep is on Base, so that is where the callback goes");
        assertEq(token.balanceOf(alice), 10 ether, "the monitor on Base did not top alice up");
    }

    function test_acknowledgementSettlesTheDispatchAndRecordsTheRoundTrip() public {
        uint256 jobId = _registerMonitorJob();
        _spend(alice, 9 ether);
        _cycle(); // dispatched at block 1000

        assertTrue(hub.getJob(jobId).pending != 0, "dispatch should be open until acknowledged");
        assertEq(hub.openDispatchCount(), 1);

        vm.roll(1003);
        assertEq(_cycle().length, 0, "processing an acknowledgement must not request another callback");

        assertEq(hub.getJob(jobId).pending, 0);
        assertEq(hub.openDispatchCount(), 0);
        ValtrexHub.JobStats memory s = hub.getStats(jobId);
        assertEq(s.dispatched, 1);
        assertEq(s.performed, 1);
        assertEq(s.lastRoundTripBlocks, 3, "round trip is acknowledgement block minus dispatch block");
        assertEq(s.totalRoundTripBlocks, 3);
    }

    function test_checkThatFindsNothingToDoIsCountedSeparately() public {
        uint256 jobId = _registerMonitorJob();
        _spend(alice, 1 ether); // alice still holds 9, above the minimum
        _cycle();
        _cycle();

        ValtrexHub.JobStats memory s = hub.getStats(jobId);
        assertEq(s.notNeeded, 1);
        assertEq(s.performed, 0);
        assertEq(token.balanceOf(alice), 9 ether);
    }

    function test_settlementRecordsWhereAndHowTheCallbackRan() public {
        uint256 jobId = _registerMonitorJob();
        _spend(alice, 9 ether);
        _cycle();
        uint256 dispatchId = hub.getJob(jobId).pending;

        // The acknowledgement as Reactive hands it over on a live network: with the hash of the
        // destination transaction that emitted it (the test harness leaves that field empty).
        IReactive.LogRecord memory ack;
        ack.chainId = BASE;
        ack.contractAddress = address(runner);
        ack.topic0 = ACK;
        ack.topic1 = jobId;
        ack.topic2 = dispatchId;
        ack.data = abi.encode(uint8(1), false, uint256(123_456));
        ack.opCode = 3;
        ack.txHash = 0xd357;
        vm.roll(block.number + 4);

        vm.expectEmit(address(hub));
        emit ValtrexHub.Settled(jobId, dispatchId, 1, 4, false, BASE, 0xd357, 123_456);
        _asSystem();
        hub.react(ack);
    }

    // ========================================================== coalescing

    function test_burstOfEventsCostsOneCheckPlusOneFollowUp() public {
        uint256 jobId = _registerMonitorJob();
        _spend(alice, 1 ether);
        _spend(alice, 1 ether);
        _spend(alice, 5 ether); // alice: 10 -> 3, in three transfers

        assertEq(_cycle().length, 1, "three wake events while idle must fold into one check");
        assertEq(token.balanceOf(alice), 10 ether, "the single check saw the final balance and topped up");
        assertTrue(hub.getJob(jobId).dirty, "events seen while a check is in flight must be remembered");

        assertEq(_cycle().length, 1, "after the acknowledgement, one follow-up check covers the rest");
        assertFalse(hub.getJob(jobId).dirty);

        assertEq(_cycle().length, 0, "and then the job is quiet");
        assertEq(hub.getStats(jobId).dispatched, 2);
        assertEq(hub.openDispatchCount(), 0);
    }

    // ============================================================== retries

    function test_lostCallbackIsRetriedAfterTheRetryWindow() public {
        uint256 jobId = _registerMonitorJob();
        bytes memory runnerCode = address(runner).code;
        vm.etch(address(runner), ""); // the destination cannot be reached: the callback is lost

        _spend(alice, 9 ether);
        CallbackResult[] memory lost = _cycle();
        assertEq(lost.length, 1);
        assertFalse(lost[0].success);
        assertEq(token.balanceOf(alice), 1 ether);

        vm.etch(address(runner), runnerCode);

        assertEq(_tick().length, 0, "10 blocks old: inside the 20-block retry window, must not retry yet");

        CallbackResult[] memory retried = _tick();
        assertEq(retried.length, 1, "20 blocks old: must be re-requested");
        assertTrue(retried[0].success);
        assertEq(token.balanceOf(alice), 10 ether);

        _cycle(); // acknowledgement
        assertEq(hub.openDispatchCount(), 0);
        assertEq(hub.getStats(jobId).dispatched, 1, "a retry is the same dispatch, not a new one");
        assertEq(hub.getStats(jobId).performed, 1);
        assertEq(hub.getStats(jobId).lastRoundTripBlocks, 20, "the round trip is measured from the first request");
    }

    function test_replayedAcknowledgementIsNotCountedTwice() public {
        uint256 jobId = _registerMonitorJob();
        _spend(alice, 9 ether);
        CallbackResult[] memory first = _cycle();
        _cycle(); // settled

        // The same callback lands a second time (Reactive does not deduplicate deliveries).
        _switchToChain(BASE);
        vm.prank(OmniConstants.CALLBACK_SENDER);
        (bool ok,) = _getCallbackProxy(BASE).call(
            abi.encodeWithSignature(
                "deliverCallback(uint8,bytes)",
                uint8(0),
                abi.encode(
                    ISystemContract.CallbackConfiguration_V_1_0(
                        BASE, address(runner), 1_000_000, _withSender(first[0].payload)
                    )
                )
            )
        );
        assertTrue(ok, "second delivery of the callback must reach the runner");
        _switchToChain(LASNA);
        _cycle(); // the runner answers a duplicate with a replayed acknowledgement

        assertEq(hub.getStats(jobId).performed, 1);
        assertEq(hub.getStats(jobId).dispatched, 1);
    }

    function test_dispatchIsAbandonedAfterMaxAttemptsAndTheJobRecovers() public {
        hub.setLimits(20, 3, 0.05 ether, 100);
        uint256 jobId = _registerMonitorJob();
        bytes memory runnerCode = address(runner).code;
        vm.etch(address(runner), "");

        _spend(alice, 9 ether);
        _cycle(); // attempt 1, lost
        _tick(); // 10 blocks: too early
        assertEq(_tick().length, 1, "attempt 2");
        _tick();
        assertEq(_tick().length, 1, "attempt 3");
        _tick();
        assertEq(_tick().length, 0, "after 3 attempts the dispatch is abandoned, not retried forever");

        assertEq(hub.openDispatchCount(), 0);
        assertEq(hub.getJob(jobId).pending, 0);
        assertEq(hub.getStats(jobId).abandoned, 1);

        vm.etch(address(runner), runnerCode);
        _spend(alice, 0.5 ether);
        CallbackResult[] memory again = _cycle();
        assertEq(again.length, 1, "an abandoned dispatch must not wedge the job");
        assertTrue(again[0].success);
        assertEq(token.balanceOf(alice), 10 ether);
    }

    /// An event that arrives while a check is in flight is kept as one follow-up check. When that check
    /// was abandoned the follow-up used to be forgotten with it: the upkeep was needed, and nothing
    /// would look at it again until some later event.
    function test_abandonedCheckStillGetsTheFollowUpThatWasQueuedBehindIt() public {
        hub.setLimits(20, 3, 0.05 ether, 100);
        uint256 jobId = _registerMonitorJob();
        bytes memory runnerCode = address(runner).code;
        vm.etch(address(runner), ""); // the destination is unreachable

        _spend(alice, 1 ether); // alice has 9 left: nothing for the upkeep to do
        _cycle(); // check 1 is requested, and lost
        _spend(alice, 8 ether); // alice has 1 left: now the upkeep is needed
        _cycle();
        assertTrue(hub.getJob(jobId).dirty, "the second event waits behind the check in flight");

        for (uint256 i = 0; i < 6; ++i) {
            _tick(); // two retries, both lost, then check 1 is abandoned
        }
        assertEq(hub.getStats(jobId).abandoned, 1);
        assertEq(hub.getJob(jobId).pending, 2, "the queued follow-up was dropped with the abandoned check");

        vm.etch(address(runner), runnerCode); // the destination is back
        _tick();
        _tick(); // the follow-up's own retry gets through
        assertEq(token.balanceOf(alice), 10 ether, "alice was never topped up");
    }

    // ============================================================ heartbeat

    function test_heartbeatJobRunsOnScheduleWithoutAnyEvent() public {
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);
        _registerContract(BASE, address(counter));
        ValtrexHub.JobParams memory p;
        p.chainId = BASE;
        p.target = address(counter);
        p.heartbeat = 2; // every second tick
        uint256 jobId = hub.registerJob{ value: 1 ether }(p);

        _tick();
        assertEq(counter.counter(), 0, "tick 1 of 2: not due");
        _tick();
        assertEq(counter.counter(), 1, "tick 2: due");
        _tick();
        assertEq(counter.counter(), 1, "tick 3: not due");
        _tick();
        assertEq(counter.counter(), 2, "tick 4: due");
        assertEq(hub.getStats(jobId).dispatched, 2);
    }

    function test_cronIsOnlySubscribedWhileSomethingNeedsIt() public {
        assertFalse(hub.cronSubscribed());
        uint256 jobId = _registerMonitorJob();
        assertFalse(hub.cronSubscribed(), "an event-driven job that is idle needs no timer");

        _spend(alice, 9 ether);
        _cycle();
        assertTrue(hub.cronSubscribed(), "an unacknowledged dispatch needs the timer for retries");

        _cycle(); // acknowledged
        assertFalse(hub.cronSubscribed());

        uint256 ticksBefore = hub.ticks();
        _tick();
        _tick();
        assertEq(hub.ticks(), ticksBefore, "an idle hub must not be woken (and billed) by cron ticks");
        jobId;
    }

    function test_heartbeatJobKeepsTheTimerOnUntilPaused() public {
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);
        _registerContract(BASE, address(counter));
        ValtrexHub.JobParams memory p;
        p.chainId = BASE;
        p.target = address(counter);
        p.heartbeat = 1;
        uint256 jobId = hub.registerJob{ value: 1 ether }(p);
        assertTrue(hub.cronSubscribed());

        _tick();
        _cycle();
        assertEq(counter.counter(), 1);

        hub.pauseJob(jobId);
        assertFalse(hub.cronSubscribed());
        _tick();
        _tick();
        assertEq(counter.counter(), 1, "a paused heartbeat job must not run");
    }

    // ========================================================== log trigger

    function test_logTriggerJobRunsOncePerLogWithChainlinkLogUpkeepCounter() public {
        ILogUpkeepCounter logCounter = Vendored.logUpkeepCounter(1_000_000);
        _registerContract(BASE, address(logCounter));
        logCounter.setAuto(false);
        ValtrexHub.JobParams memory p = _job(
            address(logCounter),
            ValtrexHub.Trigger(BASE, address(logCounter), uint256(keccak256("Trigger(uint256)")), IGNORE, IGNORE, IGNORE)
        );
        p.perLog = true;
        uint256 jobId = hub.registerJob{ value: 1 ether }(p);

        _switchToChain(BASE);
        (bool ok,) = address(logCounter).call(abi.encodeWithSignature("start()")); // emits four events, one matches
        assertTrue(ok);
        _switchToChain(LASNA);
        assertEq(_cycle().length, 1);
        assertEq(logCounter.counter(), 1);

        vm.roll(block.number + 1);
        _switchToChain(BASE);
        (ok,) = address(logCounter).call(abi.encodeWithSignature("start()"));
        _switchToChain(LASNA);
        assertEq(_cycle().length, 1, "a log-trigger job gets its own callback for every log");
        assertEq(logCounter.counter(), 2);

        _cycle();
        assertEq(hub.openDispatchCount(), 0);
        assertEq(hub.getStats(jobId).performed, 2);
    }

    function test_sameLogDeliveredTwiceIsDispatchedOnce() public {
        ILogUpkeepCounter logCounter = Vendored.logUpkeepCounter(1_000_000);
        _registerContract(BASE, address(logCounter));
        uint256 topic0 = uint256(keccak256("Trigger(uint256)"));
        ValtrexHub.JobParams memory p =
            _job(address(logCounter), ValtrexHub.Trigger(BASE, address(logCounter), topic0, IGNORE, IGNORE, IGNORE));
        p.perLog = true;
        uint256 jobId = hub.registerJob{ value: 1 ether }(p);

        IReactive.LogRecord memory log = IReactive.LogRecord({
            chainId: BASE,
            contractAddress: address(logCounter),
            topic0: topic0,
            topic1: 0,
            topic2: 0,
            topic3: 0,
            data: abi.encode(uint256(1)),
            blockNumber: 555,
            opCode: 1,
            blockHash: 0xdef,
            txHash: 0xabc,
            logIndex: 7
        });

        _asSystem();
        hub.react(log);
        _asSystem();
        hub.react(log); // Reactive can hand over the same origin log twice

        assertEq(hub.getStats(jobId).dispatched, 1);
        assertEq(hub.openDispatchCount(), 1);

        log.logIndex = 8; // a genuinely different log in the same transaction
        _asSystem();
        hub.react(log);
        assertEq(hub.getStats(jobId).dispatched, 2);
    }

    // ======================================================= authentication

    function test_reactRejectsCallersOtherThanTheSystemContract() public {
        _registerMonitorJob();
        IReactive.LogRecord memory log;
        log.chainId = BASE;
        log.contractAddress = address(token);
        log.topic0 = TRANSFER;
        log.topic1 = uint256(uint160(alice));

        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, alice, OmniConstants.SYSTEM_ADDR));
        vm.prank(alice);
        hub.react(log);
    }

    function test_acknowledgementShapedEventFromAnotherContractSettlesNothing() public {
        uint256 jobId = _registerMonitorJob();
        _spend(alice, 9 ether);
        _cycle();
        uint256 open = hub.getJob(jobId).pending;
        assertTrue(open != 0);

        FakeAcker fake = new FakeAcker();
        IReactive.LogRecord memory forged;
        forged.chainId = BASE;
        forged.contractAddress = address(fake);
        forged.topic0 = ACK;
        forged.topic1 = jobId;
        forged.topic2 = open;
        forged.data = abi.encode(uint8(1), false, uint256(0));
        forged.opCode = 3;

        _asSystem();
        hub.react(forged);

        assertEq(hub.getJob(jobId).pending, open, "only the registered runner's acknowledgement may settle a dispatch");
        assertEq(hub.getStats(jobId).performed, 0);
    }

    // ========================================================= registration

    function test_registrationRejectsAChainWithNoRunner() public {
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.chainId = UNICHAIN;
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.NoRunnerForChain.selector, UNICHAIN));
        hub.registerJob{ value: 1 ether }(p);
    }

    function test_registrationRejectsAZeroTarget() public {
        vm.expectRevert(ValtrexHub.InvalidTarget.selector);
        hub.registerJob{ value: 1 ether }(_job(address(0), _transfersFrom(alice)));
    }

    function test_registrationRejectsAJobThatNothingCouldEverWake() public {
        ValtrexHub.JobParams memory p;
        p.chainId = BASE;
        p.target = address(monitor);
        vm.expectRevert(ValtrexHub.NothingToWakeJob.selector);
        hub.registerJob{ value: 1 ether }(p);
    }

    function test_registrationRejectsWildcardEventSources() public {
        ValtrexHub.Trigger memory t = _transfersFrom(alice);

        t.topic0 = IGNORE; // "every event of this contract"
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.InvalidTrigger.selector, 0));
        hub.registerJob{ value: 1 ether }(_job(address(monitor), t));

        t = _transfersFrom(alice);
        t.emitter = address(0); // "this event from every contract"
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.InvalidTrigger.selector, 0));
        hub.registerJob{ value: 1 ether }(_job(address(monitor), t));

        t = _transfersFrom(alice);
        t.chainId = 0; // "on every chain"
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.InvalidTrigger.selector, 0));
        hub.registerJob{ value: 1 ether }(_job(address(monitor), t));
    }

    function test_registrationRejectsTriggersThatImpersonateTheHubsOwnSignals() public {
        // The runner's acknowledgement...
        ValtrexHub.Trigger memory ack = ValtrexHub.Trigger(BASE, address(runner), ACK, IGNORE, IGNORE, IGNORE);
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.InvalidTrigger.selector, 0));
        hub.registerJob{ value: 1 ether }(_job(address(monitor), ack));

        // ...the cron emitter...
        ValtrexHub.Trigger memory cron =
            ValtrexHub.Trigger(LASNA, OmniConstants.LEGACY_PROXY_ADDR, CRON10, IGNORE, IGNORE, IGNORE);
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.InvalidTrigger.selector, 0));
        hub.registerJob{ value: 1 ether }(_job(address(monitor), cron));

        // ...Reactive's system contract...
        ValtrexHub.Trigger memory system =
            ValtrexHub.Trigger(LASNA, OmniConstants.SYSTEM_ADDR, 123, IGNORE, IGNORE, IGNORE);
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.InvalidTrigger.selector, 0));
        hub.registerJob{ value: 1 ether }(_job(address(monitor), system));

        // ...and the hub's own events.
        ValtrexHub.Trigger memory self = ValtrexHub.Trigger(LASNA, address(hub), 123, IGNORE, IGNORE, IGNORE);
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.InvalidTrigger.selector, 0));
        hub.registerJob{ value: 1 ether }(_job(address(monitor), self));
    }

    /// The hub hears a runner through the filter (chain, runner, acknowledgement topic). A job holding
    /// that same filter could unsubscribe the hub from it just by pausing, so the topic is refused
    /// from every contract, including a runner the owner has not registered yet.
    function test_registrationRejectsTheAcknowledgementTopicFromAnyContract() public {
        address runnerNotRegisteredYet = makeAddr("unichainRunner");
        ValtrexHub.Trigger memory ack =
            ValtrexHub.Trigger(UNICHAIN, runnerNotRegisteredYet, ACK, IGNORE, IGNORE, IGNORE);
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.InvalidTrigger.selector, 0));
        hub.registerJob{ value: 1 ether }(_job(address(monitor), ack));
    }

    function test_registrationRejectsMoreThanFourTriggers() public {
        ValtrexHub.JobParams memory p;
        p.chainId = BASE;
        p.target = address(monitor);
        p.triggers = new ValtrexHub.Trigger[](5);
        for (uint256 i = 0; i < 5; ++i) {
            p.triggers[i] = _transfersFrom(address(uint160(100 + i)));
        }
        vm.expectRevert(ValtrexHub.TooManyTriggers.selector);
        hub.registerJob{ value: 1 ether }(p);
    }

    function test_registrationRejectsFundingBelowTheMinimum() public {
        vm.expectRevert(ValtrexHub.InsufficientFunding.selector);
        hub.registerJob{ value: 0.01 ether }(_job(address(monitor), _transfersFrom(alice)));
    }

    function test_sixthJobOnTheSameEventSourceIsRejected() public {
        for (uint256 i = 0; i < 5; ++i) {
            hub.registerJob{ value: 1 ether }(_job(address(monitor), _transfersFrom(address(uint160(100 + i)))));
        }
        // All five watch Transfer on the same token, so one log could wake all of them in one
        // reaction. A sixth could push that reaction past Reactive's gas ceiling.
        vm.expectRevert(ValtrexHub.SourceFull.selector);
        hub.registerJob{ value: 1 ether }(_job(address(monitor), _transfersFrom(address(uint160(200)))));
    }

    function test_twoJobsOnTheSameFilterAreBothWoken() public {
        _registerMonitorJob();
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);
        _registerContract(BASE, address(counter));
        hub.registerJob{ value: 1 ether }(_job(address(counter), _transfersFrom(alice)));

        _spend(alice, 9 ether);

        assertEq(_cycle().length, 2);
        assertEq(token.balanceOf(alice), 10 ether);
        assertEq(counter.counter(), 1);
    }

    // ====================================================== owner controls

    function test_onlyTheJobOwnerCanPauseResumeOrCancel() public {
        vm.prank(alice);
        uint256 jobId = hub.registerJob{ value: 1 ether }(_job(address(monitor), _transfersFrom(alice)));

        vm.startPrank(bob);
        vm.expectRevert(ValtrexHub.NotJobOwner.selector);
        hub.pauseJob(jobId);
        vm.expectRevert(ValtrexHub.NotJobOwner.selector);
        hub.resumeJob(jobId);
        vm.expectRevert(ValtrexHub.NotJobOwner.selector);
        hub.cancelJob(jobId);
        vm.stopPrank();

        assertTrue(hub.getJob(jobId).active);
    }

    function test_pausedJobIgnoresEventsUntilResumed() public {
        uint256 jobId = _registerMonitorJob();
        hub.pauseJob(jobId);

        _spend(alice, 9 ether);
        assertEq(_cycle().length, 0);
        assertEq(token.balanceOf(alice), 1 ether);

        hub.resumeJob(jobId);
        // Events that arrived while paused were never seen, so resuming checks once straight away.
        assertEq(_cycle().length, 1);
        assertEq(token.balanceOf(alice), 10 ether);
    }

    function test_cancelRefundsTheBalanceAndStopsTheJob() public {
        vm.prank(alice);
        uint256 jobId = hub.registerJob{ value: 1 ether }(_job(address(monitor), _transfersFrom(alice)));
        assertEq(alice.balance, 9 ether);

        vm.prank(alice);
        hub.cancelJob(jobId);

        assertEq(alice.balance, 10 ether, "unspent balance must return to the job owner");
        assertFalse(hub.getJob(jobId).active);
        assertEq(hub.getJob(jobId).balance, 0);

        _spend(alice, 9 ether);
        assertEq(_cycle().length, 0);

        vm.prank(alice);
        vm.expectRevert(ValtrexHub.JobIsCancelled.selector);
        hub.resumeJob(jobId);
    }

    function test_cancellingOneJobLeavesAnotherOnTheSameFilterRunning() public {
        _registerMonitorJob();
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);
        _registerContract(BASE, address(counter));
        uint256 second = hub.registerJob{ value: 1 ether }(_job(address(counter), _transfersFrom(alice)));

        hub.cancelJob(second);
        _spend(alice, 9 ether);

        assertEq(_cycle().length, 1, "the shared subscription must survive one of its two jobs leaving");
        assertEq(token.balanceOf(alice), 10 ether);
        assertEq(counter.counter(), 0);
    }

    function test_ownerPokeForcesACheckWithoutAnyEvent() public {
        uint256 jobId = _registerMonitorJob();
        // The monitor's owner raises alice's thresholds. Nothing the job watches has happened, but
        // alice (holding 10) is now below her minimum of 20.
        address[] memory addrs = new address[](1);
        uint96[] memory mins = new uint96[](1);
        uint96[] memory levels = new uint96[](1);
        (addrs[0], mins[0], levels[0]) = (alice, 20 ether, 30 ether);
        monitor.setWatchList(addrs, mins, levels);
        assertEq(_cycle().length, 0, "no watched event, no check");

        hub.poke(jobId);

        assertEq(_cycle().length, 1);
        assertEq(token.balanceOf(alice), 30 ether);
    }

    function test_strangerMustPayTowardsTheJobToPokeIt() public {
        uint256 jobId = _registerMonitorJob();

        vm.prank(bob);
        vm.expectRevert(ValtrexHub.InsufficientFunding.selector);
        hub.poke(jobId);

        vm.prank(bob);
        hub.poke{ value: 0.1 ether }(jobId);
        assertEq(hub.getJob(jobId).balance, 1.1 ether, "a stranger's poke fee is credited to the job it costs");
        assertEq(_cycle().length, 1);
    }

    // =============================================================== billing

    function test_reactionCostsAreChargedToTheJobThatCausedThem() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        _fund(address(runner), 1 ether);
        uint256 jobId = _registerMonitorJob();
        uint256 hubBalanceBefore = address(hub).balance;

        _spend(alice, 9 ether);
        _paidCycle();
        _paidCycle();

        uint256 takenBySystem = hubBalanceBefore - address(hub).balance;
        uint256 chargedToJob = 1 ether - hub.getJob(jobId).balance;
        assertGt(takenBySystem, 0, "metered mode should have cost the hub something");
        assertGe(chargedToJob, takenBySystem, "the job must cover at least what Reactive charged the hub");
        assertLe(chargedToJob, takenBySystem * 3 / 2, "the job must not be overcharged by more than half");
        assertEq(hub.treasury(), chargedToJob - takenBySystem, "the difference is the hub's margin");
        assertEq(IPayable(payable(OmniConstants.SYSTEM_ADDR)).debt(address(hub)), 0);
        assertEq(token.balanceOf(alice), 10 ether);
    }

    function test_underfundedJobIsSwitchedOffWithoutAffectingOthers() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        _fund(address(runner), 1 ether);
        uint256 funded = _registerMonitorJob();
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);
        _registerContract(BASE, address(counter));
        vm.prank(bob);
        uint256 starved = hub.registerJob{ value: 0.1 ether }(_job(address(counter), _transfersFrom(bob)));

        _spend(bob, 1 ether);
        _paidCycle();
        assertEq(counter.counter(), 1, "the job held exactly the minimum, enough for one run");
        assertFalse(hub.getJob(starved).active, "paying for that run took it below the minimum: switched off");

        _paidCycle(); // its acknowledgement is still processed, and paid for from what is left
        assertEq(hub.getStats(starved).performed, 1);
        assertGt(hub.getJob(starved).balance, 0, "the minimum must cover a full run plus its acknowledgement");

        _spend(bob, 1 ether);
        assertEq(_paidCycle().length, 0, "a switched-off job must not run on credit");
        assertEq(counter.counter(), 1);

        _spend(alice, 9 ether);
        CallbackResult[] memory other = _paidCycle();
        assertEq(other.length, 1, "a starved job must not stop a funded one");
        assertTrue(other[0].success);
        assertTrue(hub.getJob(funded).active);
        assertEq(IPayable(payable(OmniConstants.SYSTEM_ADDR)).debt(address(hub)), 0);
    }

    function test_treasuryWithdrawalCannotTouchJobBalances() public {
        _registerMonitorJob();
        (bool ok,) = address(hub).call{ value: 0.3 ether }(""); // a donation: belongs to the treasury
        assertTrue(ok);
        assertEq(hub.treasury(), 0.3 ether);

        vm.expectRevert(ValtrexHub.InsufficientFunding.selector);
        hub.withdrawTreasury(payable(carol), 0.31 ether);

        hub.withdrawTreasury(payable(carol), 0.3 ether);
        assertEq(carol.balance, 0.3 ether);

        vm.prank(alice);
        vm.expectRevert(ValtrexHub.NotOwner.selector);
        hub.withdrawTreasury(payable(alice), 0);
    }

    // ================================================================ utils

    /// @dev Rebuilds a delivered payload with the hub's address in the first argument slot, the way
    ///      Reactive injects it. `CallbackResult.payload` is the payload as requested (zero placeholder).
    function _withSender(bytes memory payload) internal view returns (bytes memory out) {
        out = payload;
        address sender = address(hub);
        assembly {
            mstore(add(out, 36), sender)
        }
    }

    // ============================================================ hub owner

    function test_runnerForAChainCanOnlyBeSetOnce() public {
        // Target contracts trust forwarders created by this runner; swapping it would strand them
        // and let the hub owner redirect every job.
        vm.expectRevert(abi.encodeWithSelector(ValtrexHub.RunnerAlreadySet.selector, BASE));
        hub.setRunner(BASE, address(0xBEEF));
    }

    function test_onlyTheHubOwnerCanConfigureIt() public {
        vm.startPrank(alice);
        vm.expectRevert(ValtrexHub.NotOwner.selector);
        hub.setRunner(UNICHAIN, address(0xBEEF));
        vm.expectRevert(ValtrexHub.NotOwner.selector);
        hub.setLimits(20, 5, 0.1 ether, 100);
        vm.stopPrank();
    }

    function test_limitsThatWouldBreakRetriesOrBillingAreRejected() public {
        vm.expectRevert(ValtrexHub.InvalidLimits.selector);
        hub.setLimits(0, 5, 0.1 ether, 100); // would retry dispatches that are simply still in flight
        vm.expectRevert(ValtrexHub.InvalidLimits.selector);
        hub.setLimits(20, 0, 0.1 ether, 100); // would abandon every dispatch before trying it
        vm.expectRevert(ValtrexHub.InvalidLimits.selector);
        hub.setLimits(20, 5, 0.1 ether, 1001); // a margin above 100%
    }

    /// The owner tunes these, and jobs live with the result. Each has a range it cannot leave.
    function test_ownerCannotSetLimitsThatWouldStrandOrOverchargeJobs() public {
        vm.expectRevert(ValtrexHub.InvalidLimits.selector);
        hub.setLimits(10_001, 5, 0.1 ether, 100); // unanswered checks would sit open, and keep the timer on, for hours
        vm.expectRevert(ValtrexHub.InvalidLimits.selector);
        hub.setLimits(20, 11, 0.1 ether, 100); // every lost check would be paid for eleven times over
        vm.expectRevert(ValtrexHub.InvalidLimits.selector);
        hub.setLimits(20, 5, 0.01 ether - 1, 100); // a floor too low to pay for switching a job off
        vm.expectRevert(ValtrexHub.InvalidLimits.selector);
        hub.setLimits(20, 5, 10 ether + 1, 100); // a floor that would switch off every job there is

        hub.setLimits(1, 1, 0.01 ether, 0);
        hub.setLimits(10_000, 10, 10 ether, 1000);
        assertEq(hub.retryAfterBlocks(), 10_000);
        assertEq(hub.maxAttempts(), 10);
        assertEq(hub.minJobBalance(), 10 ether);
        assertEq(hub.premiumPerMille(), 1000);
    }

    /// Reactive stops serving a contract that owes it. Once the hub has been refilled, anyone can make
    /// it settle and start it again.
    function test_anyoneCanMakeTheHubSettleWhatItOwesReactive() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        ValtrexHub.JobParams memory p;
        p.chainId = BASE;
        p.target = address(monitor);
        p.heartbeat = 5;
        hub.registerJob{ value: 1 ether }(p);
        vm.deal(address(hub), 0); // stands in for the hub having run dry

        vm.roll((block.number / 10 + 1) * 10);
        _emitCron(block.number);
        _react(FeeMode.Metered);
        uint256 owed = IPayable(payable(OmniConstants.SYSTEM_ADDR)).debt(address(hub));
        assertGt(owed, 0, "the tick should have been charged to a hub that could not pay");

        vm.deal(address(hub), 1 ether);
        vm.prank(carol);
        hub.coverDebt();
        assertEq(IPayable(payable(OmniConstants.SYSTEM_ADDR)).debt(address(hub)), 0);
        assertEq(address(hub).balance, 1 ether - owed);
    }

    /// The same on the destination chain: the callback proxy does not deliver to a runner that owes it.
    function test_anyoneCanMakeTheRunnerSettleWhatItOwesTheCallbackProxy() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        IPayable proxy = IPayable(payable(_getCallbackProxy(BASE)));
        _registerMonitorJob();
        assertEq(address(runner).balance, 0, "a runner nobody has funded");

        _spend(alice, 9 ether);
        _react(FeeMode.Metered);
        uint256 owed = proxy.debt(address(runner));
        assertGt(owed, 0, "the callback should have been charged to a runner that could not pay");

        vm.deal(address(runner), 1 ether);
        vm.prank(carol);
        runner.coverDebt();
        assertEq(proxy.debt(address(runner)), 0);
        assertEq(address(runner).balance, 1 ether - owed);
    }

    // ================================================== more registration

    function test_registrationRejectsOversizedCheckData() public {
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.checkData = new bytes(257);
        vm.expectRevert(ValtrexHub.CheckDataTooLong.selector);
        hub.registerJob{ value: 1 ether }(p);
    }

    function test_registrationRejectsCallbackGasOutsideTheSupportedRange() public {
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.gasLimit = 399_999; // too little for a first run: the job's forwarder has to be deployed in it
        vm.expectRevert(ValtrexHub.InvalidGasLimit.selector);
        hub.registerJob{ value: 1 ether }(p);
        p.gasLimit = 3_000_001;
        vm.expectRevert(ValtrexHub.InvalidGasLimit.selector);
        hub.registerJob{ value: 1 ether }(p);
    }

    function test_registrationDefaultsTheCallbackGasToOneMillion() public {
        uint256 jobId = _registerMonitorJob();
        assertEq(hub.getJob(jobId).gasLimit, 1_000_000);
    }

    function test_logTriggerJobCannotAlsoRunOnATimer() public {
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.perLog = true;
        p.heartbeat = 1; // a timer tick has no log to show checkLog
        vm.expectRevert(ValtrexHub.NotSupportedForLogJobs.selector);
        hub.registerJob{ value: 1 ether }(p);
    }

    function test_logTriggerJobsCountFourTimesTowardsASourcesCapacity() public {
        // A log-trigger dispatch also stores its log for retries, so it costs far more gas per wake.
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.perLog = true;
        hub.registerJob{ value: 1 ether }(p);

        vm.expectRevert(ValtrexHub.SourceFull.selector);
        hub.registerJob{ value: 1 ether }(p); // 4 + 4 > 5

        p.perLog = false;
        hub.registerJob{ value: 1 ether }(p); // 4 + 1 = 5
        vm.expectRevert(ValtrexHub.SourceFull.selector);
        hub.registerJob{ value: 1 ether }(p);
    }

    function test_registeredTriggersCanBeReadBack() public {
        uint256 jobId = _registerMonitorJob();
        ValtrexHub.Trigger[] memory t = hub.getTriggers(jobId);
        assertEq(t.length, 1);
        assertEq(t[0].chainId, BASE);
        assertEq(t[0].emitter, address(token));
        assertEq(t[0].topic0, TRANSFER);
        assertEq(t[0].topic1, uint256(uint160(alice)));
    }

    function test_unknownJobIdsAreRejected() public {
        vm.expectRevert(ValtrexHub.UnknownJob.selector);
        hub.fundJob{ value: 1 ether }(99);
        vm.expectRevert(ValtrexHub.UnknownJob.selector);
        hub.poke(99);
    }

    // ================================================= more owner controls

    function test_anyoneCanTopUpAJob() public {
        uint256 jobId = _registerMonitorJob();
        vm.prank(bob);
        hub.fundJob{ value: 2 ether }(jobId);
        assertEq(hub.getJob(jobId).balance, 3 ether);
    }

    function test_cancelledJobCannotBeFunded() public {
        uint256 jobId = _registerMonitorJob();
        hub.cancelJob(jobId);
        vm.expectRevert(ValtrexHub.JobIsCancelled.selector);
        hub.fundJob{ value: 1 ether }(jobId);
    }

    function test_logTriggerJobCannotBePoked() public {
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.perLog = true;
        uint256 jobId = hub.registerJob{ value: 1 ether }(p);
        vm.expectRevert(ValtrexHub.NotSupportedForLogJobs.selector);
        hub.poke(jobId);
    }

    function test_pokeWhileACheckIsInFlightQueuesOneFollowUp() public {
        uint256 jobId = _registerMonitorJob();
        _spend(alice, 9 ether);
        _cycle();

        hub.poke(jobId);
        hub.poke(jobId);

        assertEq(hub.getStats(jobId).dispatched, 1, "a poke must not stack a second check on top of one in flight");
        assertEq(_cycle().length, 1, "the follow-up goes out when the first check is acknowledged");
        assertEq(_cycle().length, 0);
    }

    function test_pausingWithACheckInFlightDropsTheQueuedFollowUp() public {
        uint256 jobId = _registerMonitorJob();
        _spend(alice, 1 ether);
        _spend(alice, 1 ether); // second event arrives while the first check is in flight
        _cycle();
        assertTrue(hub.getJob(jobId).dirty);

        hub.pauseJob(jobId);

        assertEq(_cycle().length, 0, "a paused job must not send its queued follow-up");
        assertEq(hub.getStats(jobId).notNeeded, 1, "the check already in flight is still accounted for");
        assertEq(hub.openDispatchCount(), 0);
    }

    function test_cancellingWithACheckInFlightHoldsBackEnoughToPayForItsAcknowledgement() public {
        vm.prank(alice);
        uint256 jobId = hub.registerJob{ value: 1 ether }(_job(address(monitor), _transfersFrom(alice)));
        _spend(alice, 9 ether);
        _cycle(); // dispatched; acknowledgement not yet processed

        vm.prank(alice);
        hub.cancelJob(jobId);
        assertEq(alice.balance, 9.9 ether, "everything except the reserve is refunded at once");
        assertEq(hub.getJob(jobId).balance, 0.1 ether);

        _cycle(); // acknowledgement processed
        vm.prank(alice);
        hub.cancelJob(jobId);
        assertEq(alice.balance, 10 ether, "the reserve is released once nothing is in flight");
        assertEq(hub.getJob(jobId).balance, 0);
    }

    // ===================================================== log-trigger retry

    function _logJob(address target, address emitter, uint256 topic0) internal returns (uint256 jobId) {
        ValtrexHub.JobParams memory p = _job(target, ValtrexHub.Trigger(BASE, emitter, topic0, IGNORE, IGNORE, IGNORE));
        p.perLog = true;
        jobId = hub.registerJob{ value: 1 ether }(p);
    }

    function test_lostLogTriggerCallbackIsRetriedWithTheSameLog() public {
        LogRecorder recorder = new LogRecorder();
        Shouter shouter = new Shouter();
        _registerContract(BASE, address(recorder));
        _registerContract(BASE, address(shouter));
        uint256 jobId = _logJob(address(recorder), address(shouter), uint256(Shouter.Blob.selector));
        bytes memory runnerCode = address(runner).code;
        vm.etch(address(runner), "");

        _switchToChain(BASE);
        shouter.shout(40, bytes32(uint256(7))); // emitted at block 1000
        _switchToChain(LASNA);
        assertFalse(_cycle()[0].success);

        vm.etch(address(runner), runnerCode);
        _tick();
        CallbackResult[] memory retried = _tick();
        assertEq(retried.length, 1);
        assertTrue(retried[0].success);

        (,,, uint256 blockNumber,, address source, bytes memory data) = recorder.seen();
        assertEq(recorder.performs(), 1);
        assertEq(blockNumber, 1000, "the retry must show the upkeep the original log, not the retry's block");
        assertEq(source, address(shouter));
        assertEq(data, abi.encode(new bytes(40)));
        bytes32[] memory topics = recorder.seenTopics();
        assertEq(topics.length, 2);
        assertEq(topics[0], Shouter.Blob.selector);
        assertEq(topics[1], bytes32(uint256(7)));

        _cycle();
        assertEq(hub.openDispatchCount(), 0);
        assertEq(hub.getStats(jobId).dispatched, 1);
        assertEq(hub.getStats(jobId).performed, 1);
    }

    function test_logTooLargeToKeepIsStillDeliveredOnce() public {
        LogRecorder recorder = new LogRecorder();
        Shouter shouter = new Shouter();
        _registerContract(BASE, address(recorder));
        _registerContract(BASE, address(shouter));
        _logJob(address(recorder), address(shouter), uint256(Shouter.Blob.selector));

        _switchToChain(BASE);
        shouter.shout(500, bytes32(0));
        _switchToChain(LASNA);
        CallbackResult[] memory r = _cycle();

        assertEq(r.length, 1);
        assertTrue(r[0].success);
        (,,,,,, bytes memory data) = recorder.seen();
        assertEq(data, abi.encode(new bytes(500)));
    }

    function test_logTooLargeToKeepIsAbandonedInsteadOfRetried() public {
        LogRecorder recorder = new LogRecorder();
        Shouter shouter = new Shouter();
        _registerContract(BASE, address(recorder));
        _registerContract(BASE, address(shouter));
        uint256 jobId = _logJob(address(recorder), address(shouter), uint256(Shouter.Blob.selector));
        vm.etch(address(runner), "");

        _switchToChain(BASE);
        shouter.shout(500, bytes32(0)); // 576 bytes of log data: over the 128 the hub will store
        _switchToChain(LASNA);
        _cycle();

        _tick();
        assertEq(_tick().length, 0, "nothing was kept to retry with");
        assertEq(hub.getStats(jobId).abandoned, 1);
        assertEq(hub.openDispatchCount(), 0);
    }

    // ===================================================== more edge cases

    function test_jobWithTwoFiltersMatchingOneLogIsWokenOnce() public {
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.triggers = new ValtrexHub.Trigger[](2);
        p.triggers[0] = _transfersFrom(alice);
        p.triggers[1] = ValtrexHub.Trigger(BASE, address(token), TRANSFER, IGNORE, uint256(uint160(carol)), IGNORE);
        uint256 jobId = hub.registerJob{ value: 1 ether }(p);

        _spend(alice, 9 ether); // from alice AND to carol: both filters match this one log

        assertEq(_cycle().length, 1);
        assertFalse(hub.getJob(jobId).dirty, "one log must not count as an event plus a follow-up");
        assertEq(_cycle().length, 0);
        assertEq(hub.getStats(jobId).dispatched, 1);
    }

    function test_filterOnTheSecondIndexedArgumentWakesTheJob() public {
        // Watch transfers TO carol, whoever sends them.
        ValtrexHub.Trigger memory toCarol =
            ValtrexHub.Trigger(BASE, address(token), TRANSFER, IGNORE, uint256(uint160(carol)), IGNORE);
        uint256 jobId = hub.registerJob{ value: 1 ether }(_job(address(monitor), toCarol));

        _spend(bob, 1 ether);

        assertEq(_cycle().length, 1);
        assertEq(hub.getStats(jobId).dispatched, 1);
    }

    function test_pausedJobCostsNothingWhenItsEventsFire() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        uint256 jobId = _registerMonitorJob();
        hub.pauseJob(jobId);
        uint256 hubBalance = address(hub).balance;

        _spend(alice, 9 ether);
        _paidCycle();

        assertEq(address(hub).balance, hubBalance, "the hub is still subscribed and paying for a paused job's events");
    }

    function test_unansweredCheckOfAPausedJobIsDroppedNotRetried() public {
        uint256 jobId = _registerMonitorJob();
        vm.etch(address(runner), "");
        _spend(alice, 9 ether);
        _cycle(); // lost

        hub.pauseJob(jobId);
        assertTrue(hub.cronSubscribed(), "the open dispatch still needs the timer to be cleaned up");
        _tick();
        assertEq(_tick().length, 0, "pausing means: stop running my upkeep");

        assertEq(hub.openDispatchCount(), 0);
        assertEq(hub.getStats(jobId).abandoned, 1);
        assertFalse(hub.cronSubscribed());
    }

    function test_followUpQueuedBehindAnAbandonedCheckIsNotStartedForAPausedJob() public {
        uint256 jobId = _registerMonitorJob();
        vm.etch(address(runner), "");
        _spend(alice, 1 ether);
        _cycle(); // lost
        _spend(alice, 1 ether);
        _cycle();
        assertTrue(hub.getJob(jobId).dirty);

        hub.pauseJob(jobId);
        _tick();
        assertEq(_tick().length, 0, "pausing means: stop running my upkeep");

        assertEq(hub.getStats(jobId).abandoned, 1);
        assertEq(hub.getStats(jobId).dispatched, 1);
        assertEq(hub.openDispatchCount(), 0);
        assertFalse(hub.cronSubscribed());
    }

    function test_premiumIsAddedOnTopOfTheMeasuredCost() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        _fund(address(runner), 1 ether);
        uint256 jobId = _registerMonitorJob();
        _cycle(); // take the registration's own events out of the way
        uint256 snapshot = vm.snapshotState();

        hub.setLimits(20, 5, 0.1 ether, 0);
        _spend(alice, 9 ether);
        _paidCycle();
        uint256 atCost = 1 ether - hub.getJob(jobId).balance;

        vm.revertToState(snapshot);
        hub.setLimits(20, 5, 0.1 ether, 1000);
        _spend(alice, 9 ether);
        _paidCycle();
        uint256 doubled = 1 ether - hub.getJob(jobId).balance;

        assertGt(atCost, 0);
        assertEq(doubled, atCost * 2, "a 100% premium must exactly double the charge");
    }

    function test_resumingRestoresTheHeartbeat() public {
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);
        _registerContract(BASE, address(counter));
        ValtrexHub.JobParams memory p;
        p.chainId = BASE;
        p.target = address(counter);
        p.heartbeat = 2;
        uint256 jobId = hub.registerJob{ value: 1 ether }(p);
        hub.pauseJob(jobId);

        hub.resumeJob(jobId);
        assertTrue(hub.cronSubscribed());
        _cycle(); // the check that resuming asks for
        assertEq(counter.counter(), 1);
        _tick();
        assertEq(counter.counter(), 1, "one tick after resuming: not due");
        _tick();
        assertEq(counter.counter(), 2, "two ticks after resuming: due");
    }

    function test_switchedOffJobComesBackWhenItsOwnerRefillsIt() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        _fund(address(runner), 1 ether);
        vm.prank(bob);
        uint256 jobId = hub.registerJob{ value: 0.1 ether }(_job(address(monitor), _transfersFrom(alice)));
        _spend(alice, 9 ether);
        _paidCycle();
        _paidCycle();
        assertFalse(hub.getJob(jobId).active);

        vm.prank(bob);
        vm.expectRevert(ValtrexHub.InsufficientFunding.selector);
        hub.resumeJob(jobId); // still below the minimum

        vm.prank(bob);
        hub.resumeJob{ value: 1 ether }(jobId);
        assertTrue(hub.getJob(jobId).active);
        assertEq(_paidCycle().length, 1);
    }

    function test_onlyActiveJobsCanBePausedAndOnlyStoppedOnesResumed() public {
        uint256 jobId = _registerMonitorJob();
        vm.expectRevert(ValtrexHub.JobAlreadyActive.selector);
        hub.resumeJob(jobId);

        hub.pauseJob(jobId);
        vm.expectRevert(ValtrexHub.JobNotActive.selector);
        hub.pauseJob(jobId);
        vm.expectRevert(ValtrexHub.JobNotActive.selector);
        hub.poke(jobId);
    }

    function test_hubBalanceAlwaysCoversWhatItOwesItsJobs() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        _fund(address(runner), 1 ether);
        uint256 a = _registerMonitorJob();
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);
        _registerContract(BASE, address(counter));
        ValtrexHub.JobParams memory p = _job(address(counter), _transfersFrom(bob));
        p.heartbeat = 1;
        vm.prank(bob);
        uint256 b = hub.registerJob{ value: 0.3 ether }(p);

        for (uint256 i = 0; i < 6; ++i) {
            _spend(alice, 1 ether);
            _spend(bob, 1 ether);
            _paidCycle();
            vm.roll((block.number / 10 + 1) * 10);
            _emitCron(block.number);
            _paidCycle();
            assertEq(hub.totalJobBalances(), hub.getJob(a).balance + hub.getJob(b).balance);
            assertGe(address(hub).balance, hub.totalJobBalances(), "the hub spent money that belongs to a job");
        }
        assertFalse(hub.getJob(b).active, "the small job should have run dry by now");
        assertEq(IPayable(payable(OmniConstants.SYSTEM_ADDR)).debt(address(hub)), 0);
    }

    /// @dev The costliest kind of job to switch off: four subscriptions of its own and a timer entry.
    function _fourTriggerJob(uint256 salt, uint32 heartbeat) internal view returns (ValtrexHub.JobParams memory p) {
        p.chainId = BASE;
        p.target = address(monitor);
        p.heartbeat = heartbeat;
        p.triggers = new ValtrexHub.Trigger[](4);
        for (uint256 i = 0; i < 4; ++i) {
            p.triggers[i] =
                ValtrexHub.Trigger(BASE, address(uint160(0xE0000 + salt * 16 + i)), TRANSFER, IGNORE, IGNORE, IGNORE);
        }
    }

    /// Switching a job off inside a reaction unsubscribes its filters, which costs gas like anything
    /// else. Nobody used to be charged for it, so with no treasury to absorb it the hub ended up holding
    /// less than it owed and the job's owner could not withdraw.
    function test_switchingAJobOffIsPaidForByThatJob() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        assertEq(address(hub).balance, 0, "a fresh hub with no treasury");
        vm.prank(bob);
        uint256 jobId = hub.registerJob{ value: 0.1 ether }(_fourTriggerJob(1, 5));

        // One timer tick, sent the way Reactive's node sends it and charged by the real system contract.
        vm.roll((block.number / 10 + 1) * 10);
        IReactive.LogRecord memory tick;
        tick.chainId = LASNA;
        tick.contractAddress = OmniConstants.LEGACY_PROXY_ADDR;
        tick.topic0 = CRON10;
        tick.topic1 = block.number;
        tick.opCode = 2;
        vm.cool(address(hub));
        vm.cool(OmniConstants.SYSTEM_ADDR);
        vm.prank(OmniConstants.INJ_ADDR, OmniConstants.INJ_ADDR);
        SystemContract(payable(OmniConstants.SYSTEM_ADDR)).trigger{ gas: 870_000 }(IReactive(payable(address(hub))), tick);

        assertEq(hub.ticks(), 1);
        assertFalse(hub.getJob(jobId).active, "the tick's bill took the job under its floor");
        assertEq(IPayable(payable(OmniConstants.SYSTEM_ADDR)).debt(address(hub)), 0);
        assertGe(address(hub).balance, hub.totalJobBalances(), "the hub owes the job more than it holds");

        uint256 left = hub.getJob(jobId).balance;
        uint256 before = bob.balance;
        vm.prank(bob);
        hub.cancelJob(jobId);
        assertEq(bob.balance - before, left);
    }

    /// If the hub is ever short all the same, a refund pays what is there and the rest stays owed.
    function test_refundPaysWhatTheHubHoldsAndLeavesTheRestClaimable() public {
        vm.prank(bob);
        uint256 jobId = hub.registerJob{ value: 1 ether }(_job(address(monitor), _transfersFrom(bob)));
        vm.deal(address(hub), 0.4 ether); // stands in for Reactive having charged more than the jobs were billed

        uint256 before = bob.balance;
        vm.expectEmit(address(hub));
        emit ValtrexHub.JobRefunded(jobId, 0.4 ether);
        vm.prank(bob);
        hub.cancelJob(jobId);
        assertEq(bob.balance - before, 0.4 ether);
        assertEq(hub.getJob(jobId).balance, 0.6 ether, "what could not be paid is still the job's");
        assertEq(hub.totalJobBalances(), 0.6 ether);

        vm.deal(address(hub), 5 ether); // the operator tops the hub up
        vm.prank(bob);
        hub.cancelJob(jobId);
        assertEq(bob.balance - before, 1 ether);
        assertEq(hub.getJob(jobId).balance, 0);
    }

    // ========================================================== gas ceiling

    /// @dev Reactive caps a reactive transaction at 900,000 gas and `react()` gets that minus the
    ///      system's own 100,000. These tests give `react()` 700,000 with every account cold.
    uint256 constant REACT_GAS = 700_000;

    function _reactCold(IReactive.LogRecord memory log) internal returns (bool ok) {
        vm.cool(address(hub));
        vm.cool(OmniConstants.SYSTEM_ADDR);
        vm.prank(OmniConstants.SYSTEM_ADDR);
        (ok,) = address(hub).call{ gas: REACT_GAS }(abi.encodeCall(hub.react, (log)));
    }

    function _transferLog(address from) internal view returns (IReactive.LogRecord memory log) {
        log.chainId = BASE;
        log.contractAddress = address(token);
        log.topic0 = TRANSFER;
        log.topic1 = uint256(uint160(from));
        log.topic2 = uint256(uint160(carol));
        log.data = abi.encode(uint256(1 ether));
        log.blockNumber = 777;
        log.opCode = 3;
        log.blockHash = 0xb10c;
        log.txHash = 0x7a;
        log.logIndex = 3;
    }

    function test_fiveJobsOnOneSourceAllDispatchInsideOneReaction() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.checkData = new bytes(256);
        for (uint256 i = 0; i < 256; ++i) {
            p.checkData[i] = 0x11;
        }
        // Each holds exactly the minimum, so all five also drop below it and get switched off here.
        for (uint256 i = 0; i < 5; ++i) {
            hub.registerJob{ value: 0.1 ether }(p);
        }

        assertTrue(_reactCold(_transferLog(alice)), "react() ran out of gas");

        for (uint256 id = 1; id <= 5; ++id) {
            assertEq(hub.getStats(id).dispatched, 1);
            assertLt(hub.getJob(id).balance, 0.1 ether);
        }
        assertEq(hub.openDispatchCount(), 5);
    }

    function test_logJobPlusOneOtherOnOneSourceBothDispatchInsideOneReaction() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.checkData = new bytes(256);
        p.perLog = true;
        hub.registerJob{ value: 0.1 ether }(p);
        p.perLog = false;
        hub.registerJob{ value: 0.1 ether }(p);

        IReactive.LogRecord memory log = _transferLog(alice);
        log.data = new bytes(128); // the most log data the hub will store
        log.opCode = 4;
        log.topic3 = 0x1234;

        assertTrue(_reactCold(log), "react() ran out of gas");
        assertEq(hub.getStats(1).dispatched, 1);
        assertEq(hub.getStats(2).dispatched, 1);
        assertTrue(hub.getDispatch(1).retryable, "a log this size must be kept for retries");
    }

    function _blobLog(address emitter, uint256 dataLength) internal pure returns (IReactive.LogRecord memory log) {
        log.chainId = BASE;
        log.contractAddress = emitter;
        log.topic0 = uint256(Shouter.Blob.selector);
        log.topic1 = 0x7a6;
        log.data = new bytes(dataLength);
        log.blockNumber = 777;
        log.opCode = 2;
        log.blockHash = 0xb10c;
        log.txHash = 0x7a;
        log.logIndex = 3;
    }

    /// @dev A custom-logic job (id 1) and a log-trigger job (id 2) watching the same event of one contract.
    function _checkJobAndLogJobOn(address emitter) internal {
        ValtrexHub.JobParams memory p = _job(
            address(monitor), ValtrexHub.Trigger(BASE, emitter, uint256(Shouter.Blob.selector), IGNORE, IGNORE, IGNORE)
        );
        p.checkData = new bytes(256);
        hub.registerJob{ value: 1 ether }(p);
        p.perLog = true;
        hub.registerJob{ value: 1 ether }(p);
    }

    /// A log-trigger job is handed the whole log, and the hub has to copy it into the callback. With no
    /// limit, one large log made react() run out of gas, which also cost the other job on that source
    /// its wake.
    function test_logTooLargeToForwardIsSkippedAndTheOtherJobOnItsSourceStillRuns() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        Shouter shouter = new Shouter();
        _checkJobAndLogJobOn(address(shouter));

        vm.expectEmit(address(hub));
        emit ValtrexHub.LogTooLarge(2, BASE, 0x7a);
        assertTrue(_reactCold(_blobLog(address(shouter), 48 * 1024)), "react() ran out of gas");

        assertEq(hub.getStats(1).dispatched, 1, "the custom-logic job lost its wake");
        assertEq(hub.getStats(2).dispatched, 0);
        assertEq(hub.openDispatchCount(), 1);
    }

    function test_largestLogTheHubForwardsFitsInOneReactionWithAnotherJobOnItsSource() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        hub.setCallbackGasPrice(BASE, 1 gwei);
        Shouter shouter = new Shouter();
        _checkJobAndLogJobOn(address(shouter));
        uint256 largest = hub.MAX_LOG_DATA_BYTES();

        uint256 snapshot = vm.snapshotState();
        assertTrue(_reactCold(_blobLog(address(shouter), largest + 1)), "react() ran out of gas");
        assertEq(hub.getStats(2).dispatched, 0, "one byte over the limit was forwarded");
        vm.revertToState(snapshot);

        assertTrue(_reactCold(_blobLog(address(shouter), largest)), "react() ran out of gas");
        assertEq(hub.getStats(1).dispatched, 1);
        assertEq(hub.getStats(2).dispatched, 1);
    }

    /// @dev react() with every amount of gas from 300,000 to 800,000: it must never revert.
    /// @return fewest The smallest number of dispatches any of those reactions managed.
    function _wakeWithEveryAmountOfGas(IReactive.LogRecord memory log) internal returns (uint256 fewest) {
        uint256 snapshot = vm.snapshotState();
        fewest = type(uint256).max;
        for (uint256 gas_ = 300_000; gas_ <= 800_000; gas_ += 2_500) {
            vm.cool(address(hub));
            vm.cool(OmniConstants.SYSTEM_ADDR);
            vm.prank(OmniConstants.SYSTEM_ADDR);
            (bool ok,) = address(hub).call{ gas: gas_ }(abi.encodeCall(hub.react, (log)));
            assertTrue(ok, "react() ran out of gas");
            if (hub.dispatchCount() < fewest) fewest = hub.dispatchCount();
            vm.revertToState(snapshot);
        }
    }

    /// Reactive hands react() a fixed amount of gas, and the capacity of a source is sized for it. Should
    /// that amount ever be smaller, a wake is cut short and billed; it must not revert and lose everything.
    function test_wakeGivenTooLittleGasIsCutShortInsteadOfRunningOut() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        hub.setCallbackGasPrice(BASE, 1 gwei);
        // Five jobs at exactly the minimum, each costly to switch off, all woken by one log.
        for (uint256 i = 0; i < 5; ++i) {
            ValtrexHub.JobParams memory p = _fourTriggerJob(i + 1, 7);
            p.triggers[0] = _transfersFrom(alice);
            p.checkData = new bytes(256);
            hub.registerJob{ value: 0.1 ether }(p);
        }

        uint256 fewest = _wakeWithEveryAmountOfGas(_transferLog(alice));

        assertGt(fewest, 0, "even the smallest amount tried should have woken something");
        assertLt(fewest, 5, "the scan never reached the case it is here for");
    }

    function test_wakeOfALogJobGivenTooLittleGasIsCutShortInsteadOfRunningOut() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        hub.setCallbackGasPrice(BASE, 1 gwei);
        ValtrexHub.JobParams memory p = _fourTriggerJob(1, 0);
        p.triggers[0] = ValtrexHub.Trigger(BASE, address(token), TRANSFER, IGNORE, IGNORE, IGNORE);
        p.checkData = new bytes(256);
        p.perLog = true;
        hub.registerJob{ value: 0.1 ether }(p);
        p = _fourTriggerJob(2, 7);
        p.triggers[0] = _transfersFrom(alice);
        p.checkData = new bytes(256);
        hub.registerJob{ value: 0.1 ether }(p);

        IReactive.LogRecord memory log = _transferLog(alice);
        log.data = new bytes(128); // small enough to be stored for retries, which is the expensive case
        log.opCode = 4;
        log.topic3 = 0x1234;

        assertLt(_wakeWithEveryAmountOfGas(log), 2, "the scan never reached the case it is here for");
    }

    function test_busyTimerTicksStayInsideTheGasCeilingAndCarryWorkOver() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        hub.setLimits(1, 5, 0.1 ether, 100);
        // Twelve stale log-trigger dispatches and twelve due heartbeat jobs: far more than one tick can do.
        Shouter shouter = new Shouter();
        for (uint256 i = 0; i < 12; ++i) {
            ValtrexHub.JobParams memory p =
                _job(address(monitor), ValtrexHub.Trigger(BASE, address(shouter), 1000 + i, IGNORE, IGNORE, IGNORE));
            p.perLog = true;
            p.checkData = new bytes(256);
            hub.registerJob{ value: 1 ether }(p);
            IReactive.LogRecord memory log = _transferLog(alice);
            log.contractAddress = address(shouter);
            log.topic0 = 1000 + i;
            log.opCode = 4;
            log.data = new bytes(128);
            _asSystem();
            hub.react(log);
        }
        for (uint256 i = 0; i < 12; ++i) {
            ValtrexHub.JobParams memory p;
            p.chainId = BASE;
            p.target = address(monitor);
            p.heartbeat = 1;
            p.checkData = new bytes(256);
            hub.registerJob{ value: 1 ether }(p);
        }
        assertEq(hub.openDispatchCount(), 12);
        vm.roll(block.number + 10);

        IReactive.LogRecord memory tick;
        tick.chainId = LASNA;
        tick.contractAddress = OmniConstants.LEGACY_PROXY_ADDR;
        tick.topic0 = CRON10;
        tick.topic1 = block.number;
        tick.opCode = 2;

        assertTrue(_reactCold(tick), "react() ran out of gas on a busy tick");
        // Even the very first, most overloaded tick must split its gas: retries may not starve heartbeats.
        uint256 retried;
        uint256 beaten;
        for (uint256 id = 1; id <= 12; ++id) {
            if (hub.getDispatch(id).attempts == 2) ++retried;
        }
        for (uint256 id = 13; id <= 24; ++id) {
            beaten += hub.getStats(id).dispatched;
        }
        assertGt(retried, 0, "the first tick retried nothing");
        assertGt(beaten, 0, "retries used the whole tick and no heartbeat job was checked");

        for (uint256 i = 1; i < 10; ++i) {
            assertTrue(_reactCold(tick), "react() ran out of gas on a busy tick");
        }
        assertEq(hub.ticks(), 10);

        // Nothing was dropped: every stale dispatch got its retry and every heartbeat job its check.
        for (uint256 id = 1; id <= 12; ++id) {
            assertEq(hub.getDispatch(id).attempts, 2, "a stale dispatch was never retried");
        }
        for (uint256 id = 13; id <= 24; ++id) {
            assertEq(hub.getStats(id).dispatched, 1, "a due heartbeat job was never reached");
        }
    }

    /// The costliest thing a tick does for one dispatch: give up on it and start the follow-up check that
    /// was queued behind it. Six of those and six due timer jobs, with every amount of gas.
    function test_tickThatAbandonsChecksAndStartsTheirFollowUpsNeverRunsOutOfGas() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        hub.setCallbackGasPrice(BASE, 1 gwei);
        hub.setLimits(1, 1, 0.1 ether, 100); // one attempt only: a stale dispatch is abandoned at first sight
        for (uint256 i = 0; i < 6; ++i) {
            ValtrexHub.JobParams memory p = _fourTriggerJob(i + 1, 0);
            p.checkData = new bytes(256);
            uint256 id = hub.registerJob{ value: 1 ether }(p);
            hub.poke(id); // a check in flight
            hub.poke(id); // and a follow-up queued behind it
        }
        for (uint256 i = 0; i < 6; ++i) {
            ValtrexHub.JobParams memory p;
            p.chainId = BASE;
            p.target = address(monitor);
            p.heartbeat = 1;
            p.checkData = new bytes(256);
            hub.registerJob{ value: 1 ether }(p);
        }
        vm.roll(block.number + 10);

        IReactive.LogRecord memory tick;
        tick.chainId = LASNA;
        tick.contractAddress = OmniConstants.LEGACY_PROXY_ADDR;
        tick.topic0 = CRON10;
        tick.topic1 = block.number;
        tick.opCode = 2;

        _wakeWithEveryAmountOfGas(tick);

        // And with the gas a reaction really gets, a few ticks work through all of it.
        for (uint256 i = 0; i < 6; ++i) {
            assertTrue(_reactCold(tick), "react() ran out of gas");
        }
        for (uint256 id = 1; id <= 6; ++id) {
            assertEq(hub.getStats(id).abandoned, 1, "a stale check was never given up on");
            assertEq(hub.getStats(id).dispatched, 2, "a follow-up was never started");
        }
        for (uint256 id = 7; id <= 12; ++id) {
            assertGt(hub.getStats(id).dispatched, 0, "a due timer job was never reached");
        }
    }

    // ========================================================= more billing

    function test_timerTicksAreChargedToTheJobsThatKeepTheTimerOn() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        IUpkeepCounter counter = Vendored.upkeepCounter(365 days, 0);
        _registerContract(BASE, address(counter));
        ValtrexHub.JobParams memory p;
        p.chainId = BASE;
        p.target = address(counter);
        p.heartbeat = 5;
        uint256 jobId = hub.registerJob{ value: 1 ether }(p);
        uint256 hubBalanceBefore = address(hub).balance;

        for (uint256 i = 0; i < 3; ++i) {
            vm.roll((block.number / 10 + 1) * 10);
            _emitCron(block.number);
            _paidCycle();
        }

        assertEq(counter.counter(), 0, "not due yet");
        uint256 takenBySystem = hubBalanceBefore - address(hub).balance;
        uint256 chargedToJob = 1 ether - hub.getJob(jobId).balance;
        assertGt(takenBySystem, 0);
        assertGe(chargedToJob, takenBySystem, "idle ticks must be paid by the job that asked for a timer");
    }

    function test_reactionThatServesNoJobIsPaidFromTheTreasury() public {
        vm.txGasPrice(100 gwei);
        vm.fee(100 gwei);
        (bool ok,) = address(hub).call{ value: 1 ether }("");
        assertTrue(ok);
        uint256 jobId = _registerMonitorJob();

        // An acknowledgement-shaped event for a job that does not exist.
        IReactive.LogRecord memory stray;
        stray.chainId = BASE;
        stray.contractAddress = address(runner);
        stray.topic0 = ACK;
        stray.topic1 = 4242;
        stray.topic2 = 1;
        stray.data = abi.encode(uint8(1), false, uint256(0));
        vm.prank(OmniConstants.INJ_ADDR);
        SystemContract(payable(OmniConstants.SYSTEM_ADDR)).trigger(IReactive(payable(address(hub))), stray);

        assertEq(hub.getJob(jobId).balance, 1 ether, "a job must not pay for a reaction it had no part in");
        assertLt(hub.treasury(), 1 ether);
    }

    // ====================================================== destination gas

    /// The runner pays Reactive's callback proxy for every callback out of one shared balance. Unless a
    /// job is charged for the gas it reserves there, one job could spend the budget of all the others.
    function test_everyCallbackRequestChargesTheJobForItsDestinationGas() public {
        hub.setCallbackGasPrice(BASE, 2 gwei);
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.gasLimit = 500_000;
        uint256 jobId = hub.registerJob{ value: 1 ether }(p);
        uint256 fee = 500_000 * 2 gwei;
        assertEq(hub.treasury(), 0);

        vm.etch(address(runner), ""); // the destination is unreachable, so the first request goes unanswered
        _spend(alice, 9 ether);
        _cycle();
        assertEq(hub.getJob(jobId).balance, 1 ether - fee, "the first request was not charged");
        assertEq(hub.treasury(), fee, "what the job paid must be the operator's to cover the runner with");

        vm.roll(block.number + 20);
        _tick(); // the retry is a second callback, paid for like the first
        assertEq(hub.getDispatch(1).attempts, 2);
        assertEq(hub.getJob(jobId).balance, 1 ether - 2 * fee, "the retry was not charged");
        assertEq(hub.totalJobBalances(), 1 ether - 2 * fee);
    }

    function test_ownerPokesPayForDestinationGasLikeAnyOtherCheck() public {
        hub.setCallbackGasPrice(BASE, 100 gwei);
        ValtrexHub.JobParams memory p = _job(address(monitor), _transfersFrom(alice));
        p.gasLimit = 3_000_000; // the most a job may reserve: 0.3 REACT a callback at this price
        vm.prank(bob);
        uint256 jobId = hub.registerJob{ value: 0.5 ether }(p);

        vm.prank(bob);
        hub.poke(jobId);
        assertEq(hub.getJob(jobId).balance, 0.2 ether);
        _cycle();
        _cycle();

        // The second poke costs more than the job has left. It is charged what it has, never more.
        vm.prank(bob);
        hub.poke(jobId);
        assertEq(hub.getJob(jobId).balance, 0);
        assertEq(hub.totalJobBalances(), 0);
        assertEq(hub.treasury(), 0.5 ether);
        _cycle();
        _cycle();

        // With nothing left the job has been switched off, and there is no third poke.
        assertFalse(hub.getJob(jobId).active);
        vm.prank(bob);
        vm.expectRevert(ValtrexHub.JobNotActive.selector);
        hub.poke(jobId);
    }

    function test_destinationGasPriceIsTheOwnersToSetAndIsCapped() public {
        vm.prank(alice);
        vm.expectRevert(ValtrexHub.NotOwner.selector);
        hub.setCallbackGasPrice(BASE, 1 gwei);

        uint256 cap = hub.MAX_CALLBACK_GAS_PRICE();
        vm.expectRevert(ValtrexHub.InvalidLimits.selector);
        hub.setCallbackGasPrice(BASE, cap + 1);

        vm.expectEmit(address(hub));
        emit ValtrexHub.CallbackGasPriceSet(BASE, cap);
        hub.setCallbackGasPrice(BASE, cap);
        assertEq(hub.callbackGasPrice(BASE), cap);
    }
}

/// @dev Emits a log with a chosen amount of data and one indexed value.
contract Shouter {
    event Blob(bytes32 indexed tag, bytes data);

    function shout(uint256 size, bytes32 tag) external {
        emit Blob(tag, new bytes(size));
    }
}
