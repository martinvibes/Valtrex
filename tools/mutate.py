#!/usr/bin/env python3
"""Mutation testing for ValtrexHub and ValtrexRunner: break a contract on purpose, one fault at a
time, and check that the test suite notices each one.

    python3 tools/mutate.py            # from the repository root; takes a few minutes
    python3 tools/mutate.py retry      # only the faults whose name contains "retry"

A line coverage number says which lines ran, not whether any test would fail if a line were wrong.
Each entry below is a small, plausible fault: an off-by-one, a missing guard, a dropped state
update. For every fault the contract is rebuilt and the tests are run; a fault no test catches is a
"survivor", which means some behaviour is not really pinned down. The expected result is no survivors.

The working tree is never touched: the contracts are copied to a temporary directory first.
"""
import pathlib, shutil, subprocess, sys, tempfile

REPO = pathlib.Path(__file__).resolve().parent.parent
CONTRACTS = REPO / "contracts"

# (what is broken, text to find exactly once in ValtrexHub.sol, what to put in its place)
MUTATIONS = [
 ("no log dedupe", "        if (_seenLogs[seenKey]) return;\n", ""),
 ("no per-reaction job dedupe", "                if (_tabHas(tab, jobId)) continue;\n", ""),
 ("retry one block late", "if (block.number - d.lastBlock >= retryAfterBlocks) {", "if (block.number - d.lastBlock > retryAfterBlocks) {"),
 ("one attempt too many", "if (attempts >= maxAttempts || !d.retryable || !j.active) {", "if (attempts > maxAttempts || !d.retryable || !j.active) {"),
 ("retries paused jobs", "if (attempts >= maxAttempts || !d.retryable || !j.active) {", "if (attempts >= maxAttempts || !d.retryable) {"),
 ("retries unkept logs", "if (attempts >= maxAttempts || !d.retryable || !j.active) {", "if (attempts >= maxAttempts || !j.active) {"),
 ("ack from anyone", "} else if (log.topic0 == ACK_TOPIC && log.contractAddress == runnerOf[log.chainId]) {", "} else if (log.topic0 == ACK_TOPIC) {"),
 ("ack settles any dispatch", "        if (d.jobId == jobId) {\n            uint256 outcome", "        if (true) {\n            uint256 outcome"),
 ("cron never unsubscribed", "                SYSTEM.unsubscribe(block.chainid, CRON_EMITTER, CRON_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);\n            }\n        } else if", "            }\n        } else if"),
 ("no fixed overhead billed", "uint256 private constant REACTION_OVERHEAD_GAS = 125_000;", "uint256 private constant REACTION_OVERHEAD_GAS = 0;"),
 ("no premium", "price = price * (1000 + premiumPerMille) / 1000;", "price = price * 1000 / 1000;"),
 ("no low-balance switch-off", "bool switchOff = (cost > balance ? 0 : balance - cost) < floor && j.active && gasleft() >= STOP_GAS_RESERVE;", "bool switchOff = false;"),
 ("no cancel hold-back", "            refund = refund > hold ? refund - hold : 0;", "            hold;"),
 ("stop keeps subscription", "            if (length == 1) {\n                SYSTEM.unsubscribe(t.chainId", "            if (false) {\n                SYSTEM.unsubscribe(t.chainId"),
 ("stop drops shared subscription", "            if (length == 1) {\n                SYSTEM.unsubscribe(t.chainId", "            if (true) {\n                SYSTEM.unsubscribe(t.chainId"),
 ("heartbeat one tick late", "if (tick - j.lastBeatTick >= j.heartbeat && j.pending == 0 && j.balance >= floor) {", "if (tick - j.lastBeatTick > j.heartbeat && j.pending == 0 && j.balance >= floor) {"),
 ("no follow-up after burst", "                if (j.active && j.balance >= minJobBalance) {\n                    _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP", "                if (false) {\n                    _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP"),
 ("follow-up for paused job", "                if (j.active && j.balance >= minJobBalance) {\n                    _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP", "                if (j.balance >= minJobBalance) {\n                    _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP"),
 ("free poke for strangers", "        if (msg.sender != j.owner && msg.value < minJobBalance) revert InsufficientFunding();\n", ""),
 ("react open to anyone", "function react(LogRecord calldata log) external onlySystem {", "function react(LogRecord calldata log) external {"),
 ("always keep logs", "bool keep = log.data.length <= MAX_KEPT_LOG_DATA_BYTES;", "bool keep = true;"),
 ("never keep logs", "bool keep = log.data.length <= MAX_KEPT_LOG_DATA_BYTES;", "bool keep = false;"),
 ("retry does not restart the clock", "                d.lastBlock = uint64(block.number);\n", ""),
 ("round trip from last attempt", "uint256 roundTrip = block.number - d.firstBlock;", "uint256 roundTrip = block.number - d.lastBlock;"),
 ("every wake dispatches", "                    } else if (j.pending == 0) {\n                        _dispatchCheck(jobId, j, CAUSE_EVENT", "                    } else if (true) {\n                        _dispatchCheck(jobId, j, CAUSE_EVENT"),
 ("runner replaceable", "        if (runnerOf[chainId] != address(0)) revert RunnerAlreadySet(chainId);\n", ""),
 ("treasury can take job funds", "        if (amount > treasury()) revert InsufficientFunding();\n", ""),
 ("log job weighs one", "uint256 public constant LOG_JOB_WEIGHT = 4;", "uint256 public constant LOG_JOB_WEIGHT = 1;"),
 ("resume without check", "        if (!j.perLog) _checkNowOrAfterTheCurrentOne(jobId, j);\n        _syncCron(false);\n    }\n\n    /// @notice Ends a job", "        _syncCron(false);\n    }\n\n    /// @notice Ends a job"),
 ("tick ignores gas", "while (done < scan && gasleft() >= TICK_ITEM_GAS + TICK_TAIL_GAS) {", "while (done < scan) {"),
 ("retries ignore gas", "while (done < scan && gasleft() >= stopBelow) {", "while (done < scan) {"),
 ("wrong wildcard probe", "pattern & 2 == 0 ? log.topic2 : REACTIVE_IGNORE,", "pattern & 2 == 0 ? log.topic3 : REACTIVE_IGNORE,"),
 ("abandon leaves job wedged", "        if (j.pending == dispatchId) j.pending = 0;\n", ""),
 ("origin recorded as the upkeep's chain", "_dispatchCheck(jobId, j, CAUSE_EVENT, log.chainId, log.txHash);", "_dispatchCheck(jobId, j, CAUSE_EVENT, j.chainId, log.txHash);"),
 ("acknowledgement topic allowed as a trigger", "|| t.topic0 == ACK_TOPIC || t.emitter == address(this)", "|| t.emitter == address(this)"),
 ("destination gas is free", "uint256 fee = j.gasLimit * callbackGasPrice[chainId];", "uint256 fee = 0 * callbackGasPrice[chainId];"),
 ("destination gas charge may exceed the balance", "            if (fee > balance) fee = balance;\n", ""),
 ("destination gas charge leaves the books unbalanced", "            _jobBalances -= charged;\n", ""),
 ("destination gas price uncapped", "        if (price > MAX_CALLBACK_GAS_PRICE) revert InvalidLimits();\n", ""),
 ("destination gas price set by anyone", "function setCallbackGasPrice(uint256 chainId, uint256 price) external onlyOwner {", "function setCallbackGasPrice(uint256 chainId, uint256 price) external {"),
 ("switch-off not billed", "                cost += (gasBefore - gasleft()) * price;\n", ""),
 ("refund not limited to what the hub holds", "        if (refund > held) refund = held;\n", ""),
 ("oversized logs forwarded", "if (log.data.length > MAX_LOG_DATA_BYTES) {", "if (false) {"),
 ("log size limit off by one", "if (log.data.length > MAX_LOG_DATA_BYTES) {", "if (log.data.length >= MAX_LOG_DATA_BYTES) {"),
 ("wake ignores gas", "if (gasBefore < (j.perLog ? WAKE_LOG_ITEM_GAS : WAKE_ITEM_GAS) + WAKE_TAIL_GAS) {", "if (false) {"),
 ("log wake reserves too little gas", "if (gasBefore < (j.perLog ? WAKE_LOG_ITEM_GAS : WAKE_ITEM_GAS) + WAKE_TAIL_GAS) {", "if (gasBefore < WAKE_ITEM_GAS + WAKE_TAIL_GAS) {"),
 ("abandonment drops the queued follow-up", "                    if (j.active && j.balance >= minJobBalance) {\n                        _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP, block.chainid, 0);", "                    if (false) {\n                        _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP, block.chainid, 0);"),
 ("abandonment follows up for a paused job", "                    if (j.active && j.balance >= minJobBalance) {\n                        _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP, block.chainid, 0);", "                    if (j.balance >= minJobBalance) {\n                        _dispatchCheck(jobId, j, CAUSE_FOLLOW_UP, block.chainid, 0);"),
 ("retry window unbounded", "retryAfterBlocks_ == 0 || retryAfterBlocks_ > 10_000 ||", "retryAfterBlocks_ == 0 ||"),
 ("attempts unbounded", "maxAttempts_ == 0 || maxAttempts_ > 10\n", "maxAttempts_ == 0\n"),
 ("floor may be set to nothing", "|| minJobBalance_ < 0.01 ether || minJobBalance_ > 10 ether", "|| minJobBalance_ > 10 ether"),
 ("floor may be set sky-high", "|| minJobBalance_ < 0.01 ether || minJobBalance_ > 10 ether", "|| minJobBalance_ < 0.01 ether"),
 ("callback gas too small for a first run", "uint32 public constant MIN_CALLBACK_GAS = 400_000;", "uint32 public constant MIN_CALLBACK_GAS = 200_000;"),
 ("hub cannot settle its debt", "    function coverDebt() external {\n        _coverDebt();\n", "    function coverDebt() external {\n"),
]

# The same, for ValtrexRunner.sol.
RUNNER_MUTATIONS = [
 ("runner: forwarder deployed without checking the gas", "            if (gasleft() <= FINALIZE_GAS + FORWARDER_DEPLOY_GAS) return OUTCOME_CHECK_FAILED;\n", ""),
 ("runner: check may use the acknowledgement's gas", "try this.simulateCheck{ gas: gasleft() - FINALIZE_GAS }(target, checkData, trigger) {", "try this.simulateCheck{ gas: gasleft() }(target, checkData, trigger) {"),
 ("runner: perform may use the acknowledgement's gas", "target, gasleft() - FINALIZE_GAS, abi.encodeCall(IUpkeep.performUpkeep, (performData))", "target, gasleft(), abi.encodeCall(IUpkeep.performUpkeep, (performData))"),
 ("runner: second delivery performs again", "        if (recorded != 0) {\n            emit UpkeepExecuted(jobId, dispatchId, recorded, true, 0);\n            return;\n        }\n", ""),
 ("runner: callbacks accepted from any reactive contract", ") external onlyServiceProvider onlyCallbackSender(hub_) {", ") external onlyServiceProvider {"),
 ("runner: check can change state", "        revert SimulationResult(upkeepNeeded, performData);\n", "        upkeepNeeded; performData;\n"),
 ("runner: cannot settle its debt", "    function coverDebt() external {\n        _coverDebt();\n", "    function coverDebt() external {\n"),
]


def main() -> int:
    wanted = sys.argv[1].lower() if len(sys.argv) > 1 else ""
    everything = [("ValtrexHub.sol", *m) for m in MUTATIONS] + [("ValtrexRunner.sol", *m) for m in RUNNER_MUTATIONS]
    chosen = [m for m in everything if wanted in m[1].lower()]
    with tempfile.TemporaryDirectory(prefix="valtrex-mutate-") as tmp:
        work = pathlib.Path(tmp) / "contracts"
        work.mkdir()
        for name in ("src", "test", "out", "cache"):
            if (CONTRACTS / name).exists():
                shutil.copytree(CONTRACTS / name, work / name, symlinks=True)
        for name in ("foundry.toml", "remappings.txt"):
            shutil.copy(CONTRACTS / name, work / name)
        (work / "lib").symlink_to(CONTRACTS / "lib", target_is_directory=True)

        originals = {name: (work / "src" / name).read_text() for name in ("ValtrexHub.sol", "ValtrexRunner.sol")}
        survivors = []
        for file, name, old, new in chosen:
            original = originals[file]
            if original.count(old) != 1:
                print(f"STALE     {name}: its pattern occurs {original.count(old)} times; update this script")
                survivors.append(name + " (stale pattern)")
                continue
            for other, text in originals.items():
                (work / "src" / other).write_text(text.replace(old, new) if other == file else text)
            run = subprocess.run(
                ["forge", "test", "--match-contract", "ValtrexHubTest|ValtrexRunnerTest"], cwd=work, capture_output=True, text=True
            )
            output = run.stdout + run.stderr
            if "Compiler run failed" in output or "Error (" in output:
                print(f"NO BUILD  {name}")
                survivors.append(name + " (does not compile)")
                continue
            failed = sorted({line.split("] ")[1].split("(")[0] for line in output.splitlines() if line.startswith("[FAIL")})
            if failed:
                print(f"caught    {name}: {len(failed)} test(s), e.g. {failed[0]}")
            else:
                print(f"SURVIVED  {name}")
                survivors.append(name)
            sys.stdout.flush()

    caught = len(chosen) - len(survivors)
    print(f"\n{caught} of {len(chosen)} faults caught." + (f" Survivors: {survivors}" if survivors else ""))
    return 1 if survivors else 0


if __name__ == "__main__":
    sys.exit(main())
