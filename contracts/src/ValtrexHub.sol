// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { AbstractReactive } from "@reactive/src/base/AbstractReactive.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";

import { Log } from "./interfaces/AutomationTypes.sol";
import { IValtrexRunner } from "./interfaces/IValtrexRunner.sol";
import { LogCodec } from "./lib/LogCodec.sol";

/// @title ValtrexHub
/// @notice Reactive Network half of Valtrex: a keeper for contracts written for Chainlink Automation.
///         It holds the job list, wakes a job when one of its events fires on any chain Reactive
///         watches (or on a timer), and asks the runner on the job's chain to check and perform it.
///
/// @dev How a job runs:
///
///        origin event --> react() --> callback request --> ValtrexRunner.execute (destination)
///                                                              | UpkeepExecuted (acknowledgement)
///        Settled      <-- react() <----------------------------+
///
///      What shapes the code:
///
///      - A custom-logic upkeep is a question about current state ("is this balance low?"), so wake
///        events for it are folded together: one check in flight per job, and anything that arrives
///        meanwhile becomes a single follow-up check. A burst of N events costs two callbacks, not N.
///      - A log-trigger upkeep is a question about one log, so it gets one callback per log, and the
///        same log handed over twice is dispatched once.
///      - Reactive does not retry a callback and does not report a failed one. Every dispatch stays
///        open until the runner acknowledges it; a timer re-requests the ones that go unanswered and
///        gives up after `maxAttempts`. The runner executes a dispatch id at most once, so a retry
///        that races a slow original is harmless.
///      - The timer is a cron subscription, and Reactive bills every tick. The hub is subscribed only
///        while a dispatch is open or a job asked for a heartbeat. An idle hub costs nothing.
///      - Reactive bills the reactive contract, not the user. Each job prepays REACT here and is
///        charged for the reactions it causes; a job that runs low is switched off on its own without
///        touching anyone else's balance.
///      - A reverting react() is still billed and its event is gone for good, and a reactive
///        transaction has a hard gas ceiling. So react() never reverts once the caller is
///        authenticated, every loop is bounded, and work that does not fit is left for the next tick.
contract ValtrexHub is AbstractReactive {
    // ------------------------------------------------------------------ types

    /// @notice An event filter, exactly as Reactive subscriptions express one.
    /// @dev `chainId`, `emitter` and `topic0` must be specific. `topic1..3` may be REACTIVE_IGNORE.
    struct Trigger {
        uint256 chainId;
        address emitter;
        uint256 topic0;
        uint256 topic1;
        uint256 topic2;
        uint256 topic3;
    }

    struct JobParams {
        /// Chain the upkeep contract lives on. A runner must be registered for it.
        uint256 chainId;
        /// The upkeep contract.
        address target;
        /// Passed to checkUpkeep / checkLog unchanged, as in Chainlink Automation.
        bytes checkData;
        /// Gas for the callback on the destination chain. 0 means 1,000,000.
        uint64 gasLimit;
        /// Also check every `heartbeat` timer ticks. 0 means event-driven only.
        uint32 heartbeat;
        /// False: custom-logic upkeep (`checkUpkeep`). True: log-trigger upkeep (`checkLog`).
        bool perLog;
        /// Events that wake the job. They may be on a different chain than the upkeep.
        Trigger[] triggers;
    }

    struct JobView {
        address owner;
        uint256 chainId;
        address target;
        bool active;
        bool cancelled;
        bool perLog;
        bool dirty;
        uint32 heartbeat;
        uint64 gasLimit;
        uint256 balance;
        uint256 pending;
        uint256 inflight;
        bytes checkData;
    }

    struct JobStats {
        uint32 dispatched;
        uint32 performed;
        uint32 notNeeded;
        uint32 failed;
        uint32 abandoned;
        /// Reactive blocks between requesting the last settled dispatch and seeing its acknowledgement.
        uint32 lastRoundTripBlocks;
        /// Sum of the above over every settled dispatch (performed + notNeeded + failed).
        uint64 totalRoundTripBlocks;
    }

    struct DispatchView {
        uint256 jobId;
        uint256 firstBlock;
        uint256 lastBlock;
        uint256 attempts;
        bool retryable;
    }

    struct Job {
        // Slot 0: who owns the job and how it runs. Written on registration, pause, resume, cancel.
        address owner;
        uint32 gasLimit;
        uint32 heartbeat;
        bool active;
        bool cancelled;
        bool perLog;
        // Slot 1: where it runs.
        address target;
        uint64 chainId;
        uint32 beatIndex;
        // Slot 2: everything a reaction changes.
        uint128 balance;
        uint64 pending;
        uint32 lastBeatTick;
        uint16 inflight;
        bool dirty;
        // Slot 3.
        JobStats stats;
        bytes checkData;
    }

    struct Dispatch {
        uint64 jobId;
        uint64 firstBlock;
        uint64 lastBlock;
        uint8 attempts;
        bool retryable;
        uint32 openIndex;
    }

    /// @dev The jobs one reaction worked for and the gas each took, so the bill can be split afterwards.
    struct Tab {
        uint256[] jobIds;
        uint256[] gas;
        uint256 count;
    }

    // ----------------------------------------------------------------- events

    event RunnerSet(uint256 indexed chainId, address runner);
    event LimitsSet(uint32 retryAfterBlocks, uint8 maxAttempts, uint128 minJobBalance, uint16 premiumPerMille);
    event CallbackGasPriceSet(uint256 indexed chainId, uint256 price);
    event TreasuryWithdrawn(address indexed to, uint256 amount);

    event JobRegistered(
        uint256 indexed jobId, address indexed owner, uint256 indexed chainId, address target, bool perLog, uint32 heartbeat
    );
    event JobFunded(uint256 indexed jobId, address indexed from, uint256 amount);
    event JobPaused(uint256 indexed jobId);
    event JobResumed(uint256 indexed jobId);
    event JobCancelled(uint256 indexed jobId);
    event JobRefunded(uint256 indexed jobId, uint256 amount);
    /// @notice The job's balance fell below the minimum and the hub switched it off.
    event JobDeactivated(uint256 indexed jobId, uint256 balance);

    /// @notice A callback was requested. Emitted again, with a higher `attempt`, when it is retried.
    /// @param cause One of the CAUSE_* values.
    /// @param originChainId Chain of the transaction that led to this dispatch (0 for a retry).
    /// @param originTxHash That transaction's hash, when Reactive supplied one.
    event Dispatched(
        uint256 indexed jobId,
        uint256 indexed dispatchId,
        uint8 cause,
        uint8 attempt,
        uint256 originChainId,
        uint256 originTxHash
    );
    /// @notice The runner's acknowledgement for a dispatch arrived.
    /// @param outcome The runner's OUTCOME_* value: 1 performed, 2 not needed, 3 check failed, 4 perform failed.
    /// @param roundTripBlocks Reactive blocks from the first request to this acknowledgement.
    /// @param replay True if the acknowledgement came from a duplicate delivery of the callback.
    /// @param destinationChainId Chain the callback ran on.
    /// @param destinationTxHash The callback transaction there, when Reactive supplied its hash. Together
    ///        with `Dispatched.originTxHash` this ties origin event, reaction and callback together.
    /// @param destinationGasUsed Gas the runner spent on the check and the perform.
    event Settled(
        uint256 indexed jobId,
        uint256 indexed dispatchId,
        uint8 outcome,
        uint32 roundTripBlocks,
        bool replay,
        uint256 destinationChainId,
        uint256 destinationTxHash,
        uint256 destinationGasUsed
    );
    /// @notice A log-trigger job was not shown a log because its data is longer than MAX_LOG_DATA_BYTES.
    event LogTooLarge(uint256 indexed jobId, uint256 originChainId, uint256 originTxHash);
    /// @notice A reaction had too little gas left to wake every job watching this event.
    event WakeCutShort(uint256 originChainId, uint256 originTxHash);
    /// @notice No acknowledgement ever arrived and the hub stopped retrying.
    event DispatchAbandoned(uint256 indexed jobId, uint256 indexed dispatchId, uint8 attempts);

    // ----------------------------------------------------------------- errors

    error NotOwner();
    error NotJobOwner();
    error UnknownJob();
    error InvalidRunner();
    error RunnerAlreadySet(uint256 chainId);
    error InvalidLimits();
    error NoRunnerForChain(uint256 chainId);
    error InvalidTarget();
    error InvalidTrigger(uint256 index);
    error NothingToWakeJob();
    error TooManyTriggers();
    error CheckDataTooLong();
    error InvalidGasLimit();
    error NotSupportedForLogJobs();
    error SourceFull();
    error JobNotActive();
    error JobAlreadyActive();
    error JobIsCancelled();
    error InsufficientFunding();

    // -------------------------------------------------------------- constants

    uint8 public constant CAUSE_EVENT = 1;
    uint8 public constant CAUSE_HEARTBEAT = 2;
    uint8 public constant CAUSE_FOLLOW_UP = 3;
    uint8 public constant CAUSE_MANUAL = 4;
    uint8 public constant CAUSE_RETRY = 5;

    uint256 public constant MAX_TRIGGERS_PER_JOB = 4;
    /// @notice How much work one event source (chain, emitter, topic0) may fan out to. A custom-logic
    ///         job counts 1 and a log-trigger job LOG_JOB_WEIGHT, so that the worst log from one
    ///         source can always be handled inside a single reactive transaction.
    uint256 public constant SOURCE_CAPACITY = 5;
    uint256 public constant LOG_JOB_WEIGHT = 4;
    uint256 public constant MAX_CHECK_DATA_BYTES = 256;
    /// @notice A log-trigger dispatch keeps its log for retries only if the log's data is at most this long.
    uint256 public constant MAX_KEPT_LOG_DATA_BYTES = 128;
    /// @notice A log-trigger job is not shown a log whose data is longer than this.
    uint256 public constant MAX_LOG_DATA_BYTES = 2048;
    uint32 public constant DEFAULT_CALLBACK_GAS = 1_000_000;
    /// @dev A job's first callback also deploys its forwarder, and Reactive's callback proxy keeps
    ///      part of the limit for itself. Below this a first run could not finish.
    uint32 public constant MIN_CALLBACK_GAS = 400_000;
    uint32 public constant MAX_CALLBACK_GAS = 3_000_000;
    /// @notice The most the owner may charge for a unit of destination gas, in REACT wei.
    uint256 public constant MAX_CALLBACK_GAS_PRICE = 100 gwei;

    /// @dev Reactive's cron events come from this address on the reactive chain itself.
    address private constant CRON_EMITTER = 0x0000000000000000000000000000000000fffFfF;

    uint256 private constant MAX_WATCHED_PER_TICK = 6;
    uint256 private constant MAX_BEATS_PER_TICK = 6;
    uint256 private constant TAB_CAPACITY = MAX_WATCHED_PER_TICK + MAX_BEATS_PER_TICK;

    /// @dev Gas Reactive bills on top of what react() can measure itself: the system contract's fixed
    ///      100,000, the call into this contract, and the billing pass that runs after measuring stops.
    uint256 private constant REACTION_OVERHEAD_GAS = 125_000;
    uint256 private constant BILLING_GAS_PER_JOB = 7_000;
    /// @dev A loop in a timer tick starts another item only with this much gas left: the most one
    ///      dispatch or retry takes, plus what the billing pass needs afterwards.
    uint256 private constant TICK_ITEM_GAS = 150_000;
    uint256 private constant TICK_TAIL_GAS = 110_000;
    /// @dev A wake starts on another job only with enough gas left for that job's dispatch and for the
    ///      billing pass afterwards. A log-trigger dispatch may store its log, which is what costs most.
    uint256 private constant WAKE_ITEM_GAS = 125_000;
    uint256 private constant WAKE_LOG_ITEM_GAS = 460_000;
    uint256 private constant WAKE_TAIL_GAS = 60_000;
    /// @dev Switching a job off inside a reaction is skipped (and tried again next time) below this.
    uint256 private constant STOP_GAS_RESERVE = 160_000;

    // ---------------------------------------------------------------- storage

    address public immutable owner;
    /// @dev topic0 of the runner's acknowledgement event.
    uint256 private immutable ACK_TOPIC = uint256(IValtrexRunner.UpkeepExecuted.selector);
    /// @notice topic0 of the cron event this hub uses as its timer.
    uint256 public immutable CRON_TOPIC;

    /// @notice The ValtrexRunner on each destination chain. Set once per chain, never replaced.
    mapping(uint256 chainId => address) public runnerOf;
    /// @notice What a job pays, in REACT wei, for each unit of gas its callback reserves on a chain.
    ///         Charged on every request, retries and manual checks included; unused gas is not refunded.
    mapping(uint256 chainId => uint256) public callbackGasPrice;

    // One slot.
    /// @notice Timer ticks handled so far.
    uint64 public ticks;
    /// @notice Dispatches created so far; also the most recent dispatch id.
    uint64 public dispatchCount;
    uint32 private _openCount;
    uint32 private _watchCursor;
    uint32 private _beatCursor;
    /// @notice Whether the hub is currently subscribed to its cron topic.
    bool public cronSubscribed;

    // One slot.
    /// @notice An unacknowledged dispatch is re-requested once it is this many Reactive blocks old.
    uint32 public retryAfterBlocks = 20;
    /// @notice Requests made for one dispatch before it is abandoned.
    uint8 public maxAttempts = 5;
    /// @notice A job needs at least this much REACT to register, and is switched off below it.
    uint128 public minJobBalance = 0.1 ether;
    /// @notice Margin added to what a job is charged, in thousandths. It pays for reactions that serve no job.
    uint16 public premiumPerMille = 100;

    // One slot.
    uint64 public jobCount;
    uint128 private _jobBalances;

    mapping(uint256 jobId => Job) private _jobs;
    mapping(uint256 jobId => Trigger[]) private _triggers;
    /// @dev Jobs waiting on one exact filter. The hub holds a Reactive subscription while the list is non-empty.
    mapping(bytes32 filterKey => uint64[]) private _watchers;
    /// @dev Per (chain, emitter, topic0): [0..7] how many filters use each wildcard pattern over
    ///      topics 1-3, [8] the load counted against SOURCE_CAPACITY.
    mapping(bytes32 sourceKey => uint8[9]) private _sources;
    uint64[] private _beatJobs;

    mapping(uint256 dispatchId => Dispatch) private _dispatches;
    /// @dev Open dispatch ids at [0, _openCount). Entries past the end are stale and never cleared:
    ///      overwriting a used slot is far cheaper than refilling a zeroed one.
    mapping(uint256 index => uint64) private _openAt;
    mapping(uint256 dispatchId => bytes) private _keptLogs;
    mapping(bytes32 logAndJob => bool) private _seenLogs;

    // ------------------------------------------------------------ constructor

    /// @param cronTopic_ topic0 of the cron event to use as the timer (Cron10, Cron100, ...). It sets how
    ///        often unanswered dispatches are looked at and the unit `heartbeat` is counted in.
    /// @dev Value sent here seeds the treasury.
    constructor(uint256 cronTopic_) payable {
        owner = msg.sender;
        CRON_TOPIC = cronTopic_;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    // ------------------------------------------------------------- hub owner

    /// @notice Registers the runner for a destination chain and starts listening for its acknowledgements.
    /// @dev Deliberately write-once. Upkeep contracts trust forwarders derived from the runner's
    ///      address, so replacing a runner would both break every job and let the hub owner point
    ///      callbacks somewhere else.
    function setRunner(uint256 chainId, address runner) external onlyOwner {
        if (chainId == 0 || chainId > type(uint64).max || chainId == block.chainid || runner == address(0)) {
            revert InvalidRunner();
        }
        if (runnerOf[chainId] != address(0)) revert RunnerAlreadySet(chainId);
        runnerOf[chainId] = runner;
        SYSTEM.subscribe(chainId, runner, ACK_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        emit RunnerSet(chainId, runner);
    }

    /// @notice Tunes retries and billing. Every value has a fixed range, so that no setting can strand
    ///         the jobs already registered or charge them without limit.
    /// @param retryAfterBlocks_ 1 to 10,000 Reactive blocks.
    /// @param maxAttempts_ 1 to 10 requests per dispatch.
    /// @param minJobBalance_ 0.01 to 10 REACT.
    /// @param premiumPerMille_ 0 to 1000 (no margin, up to double the measured cost).
    function setLimits(uint32 retryAfterBlocks_, uint8 maxAttempts_, uint128 minJobBalance_, uint16 premiumPerMille_)
        external
        onlyOwner
    {
        if (
            retryAfterBlocks_ == 0 || retryAfterBlocks_ > 10_000 || maxAttempts_ == 0 || maxAttempts_ > 10
                || minJobBalance_ < 0.01 ether || minJobBalance_ > 10 ether || premiumPerMille_ > 1000
        ) revert InvalidLimits();
        retryAfterBlocks = retryAfterBlocks_;
        maxAttempts = maxAttempts_;
        minJobBalance = minJobBalance_;
        premiumPerMille = premiumPerMille_;
        emit LimitsSet(retryAfterBlocks_, maxAttempts_, minJobBalance_, premiumPerMille_);
    }

    /// @notice Sets what jobs pay for destination gas on one chain.
    /// @dev The runner pays Reactive's callback proxy for every callback from a single balance on its
    ///      chain. This charge is what the operator refills it from, and what stops one job from
    ///      spending that balance for everybody. Keep `minJobBalance` above the largest fee
    ///      (`MAX_CALLBACK_GAS * price`), so a job that may be dispatched can always pay for it.
    function setCallbackGasPrice(uint256 chainId, uint256 price) external onlyOwner {
        if (price > MAX_CALLBACK_GAS_PRICE) revert InvalidLimits();
        callbackGasPrice[chainId] = price;
        emit CallbackGasPriceSet(chainId, price);
    }

    /// @notice Withdraws REACT that belongs to no job. Job balances cannot be reached from here.
    function withdrawTreasury(address payable to, uint256 amount) external onlyOwner {
        if (amount > treasury()) revert InsufficientFunding();
        _pay(to, amount);
        emit TreasuryWithdrawn(to, amount);
    }

    /// @notice Pays whatever the hub owes Reactive's system contract. Anyone may call it.
    /// @dev Reactive stops delivering events to a contract in debt. After the hub has been refilled,
    ///      this is what starts it again.
    function coverDebt() external {
        _coverDebt();
    }

    // ------------------------------------------------------------- job owner

    /// @notice Registers an upkeep and funds it with the REACT sent along.
    /// @dev The upkeep's `performUpkeep` will be called by `runner.forwarderOf(jobId)` on the
    ///      destination chain. If the upkeep restricts its caller (Chainlink's do, to their
    ///      "forwarder" or "keeper registry" address), set that address on it.
    /// @return jobId Sequential, starting at 1.
    function registerJob(JobParams calldata p) external payable returns (uint256 jobId) {
        if (runnerOf[p.chainId] == address(0)) revert NoRunnerForChain(p.chainId);
        if (p.target == address(0)) revert InvalidTarget();
        uint256 triggerCount = p.triggers.length;
        if (triggerCount > MAX_TRIGGERS_PER_JOB) revert TooManyTriggers();
        if (p.perLog && p.heartbeat != 0) revert NotSupportedForLogJobs();
        if (triggerCount == 0 && p.heartbeat == 0) revert NothingToWakeJob();
        if (p.checkData.length > MAX_CHECK_DATA_BYTES) revert CheckDataTooLong();
        uint32 gasLimit = DEFAULT_CALLBACK_GAS;
        if (p.gasLimit != 0) {
            if (p.gasLimit < MIN_CALLBACK_GAS || p.gasLimit > MAX_CALLBACK_GAS) revert InvalidGasLimit();
            // forge-lint: disable-next-line(unsafe-typecast) -- bounded by MAX_CALLBACK_GAS just above.
            gasLimit = uint32(p.gasLimit);
        }
        if (msg.value < minJobBalance) revert InsufficientFunding();

        jobId = ++jobCount;
        Job storage j = _jobs[jobId];
        j.owner = msg.sender;
        j.gasLimit = gasLimit;
        j.heartbeat = p.heartbeat;
        j.perLog = p.perLog;
        j.target = p.target;
        // forge-lint: disable-next-line(unsafe-typecast) -- a runner exists for it, so setRunner bounded it.
        j.chainId = uint64(p.chainId);
        j.checkData = p.checkData;

        Trigger[] storage stored = _triggers[jobId];
        for (uint256 i = 0; i < triggerCount; ++i) {
            Trigger calldata t = p.triggers[i];
            if (
                t.chainId == 0 || t.emitter == address(0) || t.topic0 == REACTIVE_IGNORE
                // The hub's own control signals must never double as a job's wake-up. The acknowledgement
                // topic is refused from every contract: a job holding (chain, runner, topic) before that
                // runner is registered could later unsubscribe the hub from its acknowledgements.
                || t.topic0 == ACK_TOPIC || t.emitter == address(this) || t.emitter == CRON_EMITTER
                    || t.emitter == address(SYSTEM) || t.emitter == runnerOf[t.chainId]
            ) revert InvalidTrigger(i);
            stored.push(t);
        }

        emit JobRegistered(jobId, msg.sender, p.chainId, p.target, p.perLog, p.heartbeat);
        _credit(jobId, j, msg.value);
        _start(jobId, j);
        _syncCron(false);
    }

    /// @notice Adds REACT to a job. Anyone may do this.
    function fundJob(uint256 jobId) external payable {
        Job storage j = _job(jobId);
        if (j.cancelled) revert JobIsCancelled();
        _credit(jobId, j, msg.value);
    }

    /// @notice Stops a job from being woken. A check already in flight is still settled when it reports back.
    function pauseJob(uint256 jobId) external {
        Job storage j = _ownedJob(jobId);
        if (!j.active) revert JobNotActive();
        _stop(jobId, j);
        emit JobPaused(jobId);
        _syncCron(false);
    }

    /// @notice Restarts a paused or switched-off job, optionally adding REACT in the same call.
    /// @dev Events that fired while the job was off were never seen, so a custom-logic job is checked
    ///      once straight away.
    function resumeJob(uint256 jobId) external payable {
        Job storage j = _ownedJob(jobId);
        if (j.cancelled) revert JobIsCancelled();
        if (j.active) revert JobAlreadyActive();
        _credit(jobId, j, msg.value);
        if (j.balance < minJobBalance) revert InsufficientFunding();
        _start(jobId, j);
        emit JobResumed(jobId);
        if (!j.perLog) _checkNowOrAfterTheCurrentOne(jobId, j);
        _syncCron(false);
    }

    /// @notice Ends a job for good and refunds its balance.
    /// @dev If a check is still in flight, `minJobBalance` is held back to pay for processing its
    ///      acknowledgement. Call again once nothing is in flight to collect what is left of it, or
    ///      whatever an earlier call could not pay.
    function cancelJob(uint256 jobId) external {
        Job storage j = _ownedJob(jobId);
        if (!j.cancelled) {
            if (j.active) _stop(jobId, j);
            j.cancelled = true;
            emit JobCancelled(jobId);
            _syncCron(false);
        }
        uint256 refund = j.balance;
        if (j.inflight != 0) {
            uint256 hold = minJobBalance;
            refund = refund > hold ? refund - hold : 0;
        }
        // Billing is an estimate made before Reactive works out the real fee. Should the hub ever hold
        // less than it owes, pay what is there; the rest stays on the job and can be collected later.
        uint256 held = address(this).balance;
        if (refund > held) refund = held;
        if (refund != 0) {
            // forge-lint: disable-next-line(unsafe-typecast) -- at most the job's own uint128 balance.
            uint128 amount = uint128(refund);
            j.balance -= amount;
            _jobBalances -= amount;
            emit JobRefunded(jobId, refund);
            _pay(payable(j.owner), refund);
        }
    }

    /// @notice Asks for a check right now, without waiting for an event. For custom-logic jobs.
    /// @dev Free for the job's owner. Anyone else must send at least `minJobBalance`, which is credited
    ///      to the job, because the check they cause is paid from the job's balance.
    function poke(uint256 jobId) external payable {
        Job storage j = _job(jobId);
        if (!j.active) revert JobNotActive();
        if (j.perLog) revert NotSupportedForLogJobs();
        if (msg.sender != j.owner && msg.value < minJobBalance) revert InsufficientFunding();
        _credit(jobId, j, msg.value);
        if (j.balance < minJobBalance) revert InsufficientFunding();
        _checkNowOrAfterTheCurrentOne(jobId, j);
        _syncCron(false);
    }

    // ------------------------------------------------------------------ react

    /// @notice Called by Reactive's system contract for every log matching one of the hub's subscriptions.
    function react(LogRecord calldata log) external onlySystem {
        uint256 gasAtStart = gasleft();
        Tab memory tab = Tab(new uint256[](TAB_CAPACITY), new uint256[](TAB_CAPACITY), 0);

        bool isTick = log.contractAddress == CRON_EMITTER && log.chainId == block.chainid;
        if (isTick) {
            if (log.topic0 == CRON_TOPIC) _onTick(log, tab);
        } else if (log.topic0 == ACK_TOPIC && log.contractAddress == runnerOf[log.chainId]) {
            _onAcknowledgement(log, tab);
        } else {
            _onWake(log, tab);
        }

        _bill(tab, gasAtStart);
        _syncCron(isTick);
    }

    /// @dev An event some job is waiting for.
    function _onWake(LogRecord calldata log, Tab memory tab) private {
        uint8[9] storage source = _sources[_sourceKey(log.chainId, log.contractAddress, log.topic0)];
        if (source[8] == 0) return;
        uint128 floor = minJobBalance;

        // A filter may pin or ignore each of topics 1-3, so up to eight exact filters can match one
        // log. Only the wildcard patterns this source actually uses are looked up.
        for (uint256 pattern = 0; pattern < 8; ++pattern) {
            if (source[pattern] == 0) continue;
            uint64[] storage watchers = _watchers[_filterKey(
                log.chainId,
                log.contractAddress,
                log.topic0,
                pattern & 1 == 0 ? log.topic1 : REACTIVE_IGNORE,
                pattern & 2 == 0 ? log.topic2 : REACTIVE_IGNORE,
                pattern & 4 == 0 ? log.topic3 : REACTIVE_IGNORE
            )];
            uint256 count = watchers.length;
            for (uint256 i = 0; i < count; ++i) {
                uint256 jobId = watchers[i];
                // Two filters of one job can match the same log; it is still one wake.
                if (_tabHas(tab, jobId)) continue;

                Job storage j = _jobs[jobId];
                uint256 gasBefore = gasleft();
                // A source's capacity is sized so that this never happens with the gas Reactive gives a
                // reaction. If it happens anyway, stopping here still bills the jobs already woken;
                // running out of gas would undo their dispatches and be charged for regardless.
                if (gasBefore < (j.perLog ? WAKE_LOG_ITEM_GAS : WAKE_ITEM_GAS) + WAKE_TAIL_GAS) {
                    emit WakeCutShort(log.chainId, log.txHash);
                    return;
                }
                if (j.balance >= floor) {
                    if (j.perLog) {
                        _dispatchLog(jobId, j, log);
                    } else if (j.pending == 0) {
                        _dispatchCheck(jobId, j, CAUSE_EVENT, log.chainId, log.txHash);
                    } else if (!j.dirty) {
                        j.dirty = true;
                    }
                }
                _tabAdd(tab, jobId, gasBefore - gasleft());
            }
        }
    }

    /// @dev The runner reporting what happened to a dispatch.
    function _onAcknowledgement(LogRecord calldata log, Tab memory tab) private {
        uint256 jobId = log.topic1;
        uint256 dispatchId = log.topic2;
        Job storage j = _jobs[jobId];
        if (j.owner == address(0) || log.data.length < 64) return;

        uint256 gasBefore = gasleft();
        Dispatch storage d = _dispatches[dispatchId];
        // Anything else is an acknowledgement for a dispatch that is already closed: a duplicate
        // delivery, or a slow original arriving after its retry. Nothing to do but pay for it.
        if (d.jobId == jobId) {
            uint256 outcome = uint256(bytes32(log.data[0:32]));
            bool replay = uint256(bytes32(log.data[32:64])) != 0;
            uint256 roundTrip = block.number - d.firstBlock;
            _close(dispatchId, d.openIndex, d.retryable, j);
            unchecked {
                if (outcome == 1) j.stats.performed += 1;
                else if (outcome == 2) j.stats.notNeeded += 1;
                else j.stats.failed += 1;
                // forge-lint: disable-next-line(unsafe-typecast)
                j.stats.lastRoundTripBlocks = uint32(roundTrip);
                // forge-lint: disable-next-line(unsafe-typecast)
                j.stats.totalRoundTripBlocks += uint64(roundTrip);
            }
            emit Settled(
                jobId,
                dispatchId,
                // forge-lint: disable-next-line(unsafe-typecast)
                uint8(outcome),
                // forge-lint: disable-next-line(unsafe-typecast)
                uint32(roundTrip),
                replay,
                log.chainId,
                log.txHash,
                log.data.length >= 96 ? uint256(bytes32(log.data[64:96])) : 0
            );

            if (j.dirty) {
                j.dirty = false;
                if (j.active && j.balance >= minJobBalance) {
                    _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP, log.chainId, log.txHash);
                }
            }
        }
        _tabAdd(tab, jobId, gasBefore - gasleft());
    }

    /// @dev A timer tick: look at unanswered dispatches, then at heartbeat jobs.
    function _onTick(LogRecord calldata log, Tab memory tab) private {
        unchecked {
            ticks += 1;
        }

        uint256 open = _openCount;
        uint256 beats = _beatJobs.length;
        if (open != 0) {
            // Copy the ids first: closing a dispatch reorders the open list.
            uint256 scan = open < MAX_WATCHED_PER_TICK ? open : MAX_WATCHED_PER_TICK;
            uint256 cursor = _watchCursor % open;
            uint256[] memory ids = new uint256[](scan);
            for (uint256 k = 0; k < scan; ++k) {
                ids[k] = _openAt[(cursor + k) % open];
            }
            // A retry starts only if, after its worst case, the billing pass still fits. When heartbeat
            // jobs are waiting as well, retries also leave them half of what this tick can spend.
            uint256 stopBelow = TICK_ITEM_GAS + TICK_TAIL_GAS;
            uint256 gasNow = gasleft();
            if (beats != 0 && gasNow > TICK_TAIL_GAS) stopBelow += (gasNow - TICK_TAIL_GAS) / 2;
            uint256 done = 0;
            while (done < scan && gasleft() >= stopBelow) {
                _watch(ids[done], tab);
                ++done;
            }
            // forge-lint: disable-next-line(unsafe-typecast) -- both are far below 2^32.
            _watchCursor = uint32(cursor + done);
        }

        if (beats != 0) {
            uint256 scan = beats < MAX_BEATS_PER_TICK ? beats : MAX_BEATS_PER_TICK;
            uint256 cursor = _beatCursor % beats;
            // forge-lint: disable-next-line(unsafe-typecast) -- wraps on purpose, compared with wrapping subtraction.
            uint32 tick = uint32(ticks);
            uint128 floor = minJobBalance;
            uint256 done = 0;
            while (done < scan && gasleft() >= TICK_ITEM_GAS + TICK_TAIL_GAS) {
                uint256 jobId = _beatJobs[(cursor + done) % beats];
                Job storage j = _jobs[jobId];
                uint256 gasBefore = gasleft();
                unchecked {
                    if (tick - j.lastBeatTick >= j.heartbeat && j.pending == 0 && j.balance >= floor) {
                        j.lastBeatTick = tick;
                        _dispatchCheck(jobId, j, CAUSE_HEARTBEAT, log.chainId, log.txHash);
                    }
                }
                _tabAdd(tab, jobId, gasBefore - gasleft());
                ++done;
            }
            // forge-lint: disable-next-line(unsafe-typecast)
            _beatCursor = uint32(cursor + done);
        }
    }

    /// @dev Retries or abandons one open dispatch if it has gone unanswered for too long.
    function _watch(uint256 dispatchId, Tab memory tab) private {
        Dispatch storage d = _dispatches[dispatchId];
        uint256 jobId = d.jobId;
        if (jobId == 0) return;
        Job storage j = _jobs[jobId];

        uint256 gasBefore = gasleft();
        if (block.number - d.lastBlock >= retryAfterBlocks) {
            uint8 attempts = d.attempts;
            // A paused, cancelled or switched-off job asked not to be run any more.
            if (attempts >= maxAttempts || !d.retryable || !j.active) {
                _close(dispatchId, d.openIndex, d.retryable, j);
                unchecked {
                    j.stats.abandoned += 1;
                }
                emit DispatchAbandoned(jobId, dispatchId, attempts);
                // An event that arrived while this check was in flight still deserves its own check.
                if (j.dirty) {
                    j.dirty = false;
                    if (j.active && j.balance >= minJobBalance) {
                        _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP, block.chainid, 0);
                    }
                }
            } else {
                d.attempts = attempts + 1;
                d.lastBlock = uint64(block.number);
                bytes memory trigger;
                if (j.perLog) trigger = abi.encode(LogCodec.unpack(_keptLogs[dispatchId]));
                _request(jobId, j, dispatchId, trigger);
                emit Dispatched(jobId, dispatchId, CAUSE_RETRY, attempts + 1, 0, 0);
            }
        }
        _tabAdd(tab, jobId, gasBefore - gasleft());
    }

    // --------------------------------------------------------------- dispatch

    function _checkNowOrAfterTheCurrentOne(uint256 jobId, Job storage j) private {
        if (j.pending == 0) {
            _dispatchCheck(jobId, j, CAUSE_MANUAL, block.chainid, 0);
        } else if (!j.dirty) {
            j.dirty = true;
        }
    }

    /// @dev A custom-logic check: "look at the upkeep's state now".
    function _dispatchCheck(uint256 jobId, Job storage j, uint8 cause, uint256 originChainId, uint256 originTxHash)
        private
    {
        uint256 dispatchId = _open(jobId, j, cause, true, originChainId, originTxHash);
        // forge-lint: disable-next-line(unsafe-typecast) -- dispatchCount is a uint64.
        j.pending = uint64(dispatchId);
        _request(jobId, j, dispatchId, "");
    }

    /// @dev A log-trigger check: "look at this log". Once per log, however often Reactive hands it over.
    function _dispatchLog(uint256 jobId, Job storage j, LogRecord calldata log) private {
        // The log is copied into the callback, so its size is gas. One too large to carry is skipped,
        // loudly: letting it run react() out of gas would cost every job on the source its wake.
        if (log.data.length > MAX_LOG_DATA_BYTES) {
            emit LogTooLarge(jobId, log.chainId, log.txHash);
            return;
        }
        if (j.inflight == type(uint16).max) return;
        bytes32 seenKey = keccak256(
            abi.encode(log.chainId, log.contractAddress, log.blockNumber, log.txHash, log.logIndex, jobId)
        );
        if (_seenLogs[seenKey]) return;
        _seenLogs[seenKey] = true;

        Log memory l;
        l.index = log.logIndex;
        l.txHash = bytes32(log.txHash);
        l.blockNumber = log.blockNumber;
        l.blockHash = bytes32(log.blockHash);
        l.source = log.contractAddress;
        // Reactive puts the log's topic count in `opCode`.
        uint256 topicCount = log.opCode > 4 ? 4 : log.opCode;
        l.topics = new bytes32[](topicCount);
        if (topicCount > 0) l.topics[0] = bytes32(log.topic0);
        if (topicCount > 1) l.topics[1] = bytes32(log.topic1);
        if (topicCount > 2) l.topics[2] = bytes32(log.topic2);
        if (topicCount > 3) l.topics[3] = bytes32(log.topic3);
        l.data = log.data;

        bool keep = log.data.length <= MAX_KEPT_LOG_DATA_BYTES;
        uint256 dispatchId = _open(jobId, j, CAUSE_EVENT, keep, log.chainId, log.txHash);
        if (keep) _keptLogs[dispatchId] = LogCodec.pack(l);
        _request(jobId, j, dispatchId, abi.encode(l));
    }

    function _open(
        uint256 jobId,
        Job storage j,
        uint8 cause,
        bool retryable,
        uint256 originChainId,
        uint256 originTxHash
    ) private returns (uint256 dispatchId) {
        dispatchId = ++dispatchCount;
        uint32 index = _openCount++;
        _dispatches[dispatchId] = Dispatch({
            // forge-lint: disable-next-line(unsafe-typecast) -- jobCount is a uint64.
            jobId: uint64(jobId),
            firstBlock: uint64(block.number),
            lastBlock: uint64(block.number),
            attempts: 1,
            retryable: retryable,
            openIndex: index
        });
        // forge-lint: disable-next-line(unsafe-typecast)
        _openAt[index] = uint64(dispatchId);
        unchecked {
            j.inflight += 1;
            j.stats.dispatched += 1;
        }
        emit Dispatched(jobId, dispatchId, cause, 1, originChainId, originTxHash);
    }

    function _request(uint256 jobId, Job storage j, uint256 dispatchId, bytes memory trigger) private {
        uint256 chainId = j.chainId;
        // Destination gas is paid for up front, at the job's gas limit. What leaves the job's balance
        // stays in the contract as treasury, which is what the operator keeps the runner funded from.
        uint256 fee = j.gasLimit * callbackGasPrice[chainId];
        if (fee != 0) {
            uint256 balance = j.balance;
            if (fee > balance) fee = balance;
            // forge-lint: disable-next-line(unsafe-typecast) -- at most the job's own uint128 balance.
            uint128 charged = uint128(fee);
            j.balance -= charged;
            _jobBalances -= charged;
        }
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: chainId,
                recipient: runnerOf[chainId],
                gasLimit: j.gasLimit,
                // Reactive overwrites the first argument with this contract's address.
                payload: abi.encodeCall(
                    IValtrexRunner.execute, (address(0), jobId, dispatchId, j.target, j.checkData, trigger)
                )
            })
        );
    }

    function _close(uint256 dispatchId, uint256 index, bool retryable, Job storage j) private {
        uint256 last = _openCount - 1;
        // forge-lint: disable-next-line(unsafe-typecast)
        _openCount = uint32(last);
        if (index != last) {
            uint64 moved = _openAt[last];
            _openAt[index] = moved;
            // forge-lint: disable-next-line(unsafe-typecast)
            _dispatches[moved].openIndex = uint32(index);
        }
        delete _dispatches[dispatchId];
        if (retryable && j.perLog) delete _keptLogs[dispatchId];
        unchecked {
            j.inflight -= 1;
        }
        if (j.pending == dispatchId) j.pending = 0;
    }

    // ---------------------------------------------------------------- billing

    /// @dev Splits what this reaction will cost between the jobs it worked for. Reactive works the
    ///      real fee out after react() returns, so this is an estimate that leans slightly high; the
    ///      difference, and the premium, stay in the treasury.
    function _bill(Tab memory tab, uint256 gasAtStart) private {
        uint256 count = tab.count;
        if (count == 0) return;

        uint256 price = tx.gasprice > block.basefee ? tx.gasprice : block.basefee;
        uint256 sharedGas;
        if (price != 0) {
            uint256 attributed;
            for (uint256 i = 0; i < count; ++i) {
                attributed += tab.gas[i];
            }
            uint256 total = gasAtStart - gasleft() + REACTION_OVERHEAD_GAS + count * BILLING_GAS_PER_JOB;
            sharedGas = (total - attributed) / count;
            price = price * (1000 + premiumPerMille) / 1000;
        }

        uint128 floor = minJobBalance;
        uint256 collected;
        for (uint256 i = 0; i < count; ++i) {
            uint256 jobId = tab.jobIds[i];
            Job storage j = _jobs[jobId];
            uint256 balance = j.balance;
            uint256 cost = (tab.gas[i] + sharedGas) * price;
            bool switchOff = (cost > balance ? 0 : balance - cost) < floor && j.active && gasleft() >= STOP_GAS_RESERVE;
            if (switchOff) {
                // Unsubscribing costs gas that was not measured above. The job being switched off pays it.
                uint256 gasBefore = gasleft();
                _stop(jobId, j);
                cost += (gasBefore - gasleft()) * price;
            }
            if (cost > balance) cost = balance;
            if (cost != 0) {
                balance -= cost;
                // forge-lint: disable-next-line(unsafe-typecast) -- smaller than the uint128 it came from.
                j.balance = uint128(balance);
                collected += cost;
            }
            if (switchOff) emit JobDeactivated(jobId, balance);
        }
        // forge-lint: disable-next-line(unsafe-typecast) -- a sum of amounts taken from uint128 balances it contains.
        if (collected != 0) _jobBalances -= uint128(collected);
    }

    function _tabHas(Tab memory tab, uint256 jobId) private pure returns (bool) {
        for (uint256 i = 0; i < tab.count; ++i) {
            if (tab.jobIds[i] == jobId) return true;
        }
        return false;
    }

    function _tabAdd(Tab memory tab, uint256 jobId, uint256 gasUsed) private pure {
        uint256 count = tab.count;
        for (uint256 i = 0; i < count; ++i) {
            if (tab.jobIds[i] == jobId) {
                tab.gas[i] += gasUsed;
                return;
            }
        }
        if (count == tab.jobIds.length) return;
        tab.jobIds[count] = jobId;
        tab.gas[count] = gasUsed;
        tab.count = count + 1;
    }

    function _credit(uint256 jobId, Job storage j, uint256 amount) private {
        if (amount == 0) return;
        // forge-lint: disable-next-line(unsafe-typecast) -- msg.value cannot approach 2^128 wei.
        uint128 value = uint128(amount);
        j.balance += value;
        _jobBalances += value;
        emit JobFunded(jobId, msg.sender, amount);
    }

    // ---------------------------------------------------------- subscriptions

    /// @dev Puts a job's filters and heartbeat in place and subscribes to any filter nobody held yet.
    function _start(uint256 jobId, Job storage j) private {
        Trigger[] storage triggers = _triggers[jobId];
        uint256 weight = j.perLog ? LOG_JOB_WEIGHT : 1;
        uint256 count = triggers.length;
        for (uint256 i = 0; i < count; ++i) {
            Trigger storage t = triggers[i];
            uint8[9] storage source = _sources[_sourceKey(t.chainId, t.emitter, t.topic0)];
            if (source[8] + weight > SOURCE_CAPACITY) revert SourceFull();
            // forge-lint: disable-next-line(unsafe-typecast) -- at most SOURCE_CAPACITY.
            source[8] += uint8(weight);
            source[_pattern(t.topic1, t.topic2, t.topic3)] += 1;

            uint64[] storage watchers = _watchers[_filterKey(t.chainId, t.emitter, t.topic0, t.topic1, t.topic2, t.topic3)];
            if (watchers.length == 0) {
                SYSTEM.subscribe(t.chainId, t.emitter, t.topic0, t.topic1, t.topic2, t.topic3);
            }
            // forge-lint: disable-next-line(unsafe-typecast)
            watchers.push(uint64(jobId));
        }
        if (j.heartbeat != 0) {
            // forge-lint: disable-next-line(unsafe-typecast)
            j.beatIndex = uint32(_beatJobs.length);
            // forge-lint: disable-next-line(unsafe-typecast)
            _beatJobs.push(uint64(jobId));
            // forge-lint: disable-next-line(unsafe-typecast) -- wraps on purpose.
            j.lastBeatTick = uint32(ticks);
        }
        j.active = true;
    }

    /// @dev The reverse of `_start`. Unsubscribes from any filter this job was the last holder of.
    function _stop(uint256 jobId, Job storage j) private {
        Trigger[] storage triggers = _triggers[jobId];
        uint256 weight = j.perLog ? LOG_JOB_WEIGHT : 1;
        uint256 count = triggers.length;
        for (uint256 i = 0; i < count; ++i) {
            Trigger storage t = triggers[i];
            uint8[9] storage source = _sources[_sourceKey(t.chainId, t.emitter, t.topic0)];
            // forge-lint: disable-next-line(unsafe-typecast)
            source[8] -= uint8(weight);
            source[_pattern(t.topic1, t.topic2, t.topic3)] -= 1;

            uint64[] storage watchers = _watchers[_filterKey(t.chainId, t.emitter, t.topic0, t.topic1, t.topic2, t.topic3)];
            uint256 length = watchers.length;
            for (uint256 k = 0; k < length; ++k) {
                if (watchers[k] == jobId) {
                    watchers[k] = watchers[length - 1];
                    watchers.pop();
                    break;
                }
            }
            if (length == 1) {
                SYSTEM.unsubscribe(t.chainId, t.emitter, t.topic0, t.topic1, t.topic2, t.topic3);
            }
        }
        if (j.heartbeat != 0) {
            uint256 last = _beatJobs.length - 1;
            uint256 index = j.beatIndex;
            if (index != last) {
                uint64 moved = _beatJobs[last];
                _beatJobs[index] = moved;
                // forge-lint: disable-next-line(unsafe-typecast)
                _jobs[moved].beatIndex = uint32(index);
            }
            _beatJobs.pop();
        }
        j.active = false;
    }

    /// @dev Keeps the cron subscription exactly as long as something needs a timer.
    /// @param tickSeen True when called from a tick. A tick that arrives while the timer should be off
    ///        means an earlier unsubscribe has not taken effect, so it is sent again.
    function _syncCron(bool tickSeen) private {
        bool needed = _openCount != 0 || _beatJobs.length != 0;
        if (needed != cronSubscribed) {
            cronSubscribed = needed;
            if (needed) {
                SYSTEM.subscribe(block.chainid, CRON_EMITTER, CRON_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
            } else {
                SYSTEM.unsubscribe(block.chainid, CRON_EMITTER, CRON_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
            }
        } else if (tickSeen && !needed) {
            SYSTEM.unsubscribe(block.chainid, CRON_EMITTER, CRON_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        }
    }

    function _sourceKey(uint256 chainId, address emitter, uint256 topic0) private pure returns (bytes32) {
        return keccak256(abi.encode(chainId, emitter, topic0));
    }

    function _filterKey(uint256 chainId, address emitter, uint256 topic0, uint256 topic1, uint256 topic2, uint256 topic3)
        private
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(chainId, emitter, topic0, topic1, topic2, topic3));
    }

    /// @dev Which of topics 1-3 a filter ignores, as a 3-bit number.
    function _pattern(uint256 topic1, uint256 topic2, uint256 topic3) private pure returns (uint256) {
        return (topic1 == REACTIVE_IGNORE ? 1 : 0) | (topic2 == REACTIVE_IGNORE ? 2 : 0)
            | (topic3 == REACTIVE_IGNORE ? 4 : 0);
    }

    function _job(uint256 jobId) private view returns (Job storage j) {
        j = _jobs[jobId];
        if (j.owner == address(0)) revert UnknownJob();
    }

    function _ownedJob(uint256 jobId) private view returns (Job storage j) {
        j = _job(jobId);
        if (msg.sender != j.owner) revert NotJobOwner();
    }

    // ------------------------------------------------------------------ views

    function getJob(uint256 jobId) external view returns (JobView memory v) {
        Job storage j = _jobs[jobId];
        v.owner = j.owner;
        v.chainId = j.chainId;
        v.target = j.target;
        v.active = j.active;
        v.cancelled = j.cancelled;
        v.perLog = j.perLog;
        v.dirty = j.dirty;
        v.heartbeat = j.heartbeat;
        v.gasLimit = j.gasLimit;
        v.balance = j.balance;
        v.pending = j.pending;
        v.inflight = j.inflight;
        v.checkData = j.checkData;
    }

    function getStats(uint256 jobId) external view returns (JobStats memory) {
        return _jobs[jobId].stats;
    }

    function getTriggers(uint256 jobId) external view returns (Trigger[] memory) {
        return _triggers[jobId];
    }

    function getDispatch(uint256 dispatchId) external view returns (DispatchView memory v) {
        Dispatch storage d = _dispatches[dispatchId];
        v.jobId = d.jobId;
        v.firstBlock = d.firstBlock;
        v.lastBlock = d.lastBlock;
        v.attempts = d.attempts;
        v.retryable = d.retryable;
    }

    /// @notice Dispatches requested and not yet acknowledged or abandoned.
    function openDispatchCount() external view returns (uint256) {
        return _openCount;
    }

    function openDispatchAt(uint256 index) external view returns (uint256) {
        return index < _openCount ? _openAt[index] : 0;
    }

    /// @notice REACT held for jobs. The rest of the contract's balance is the treasury.
    function totalJobBalances() external view returns (uint256) {
        return _jobBalances;
    }

    /// @notice REACT in the contract that belongs to no job: the seed, donations and collected margin.
    ///         It pays for reactions that serve no job, such as a duplicate delivery.
    function treasury() public view returns (uint256) {
        uint256 held = _jobBalances;
        uint256 balance = address(this).balance;
        return balance > held ? balance - held : 0;
    }
}
