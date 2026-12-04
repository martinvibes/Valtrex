#!/usr/bin/env python3
"""Mutation testing for ValtrexHub: break the contract on purpose, one fault at a time, and check
that the test suite notices each one.

    python3 tools/mutate.py            # from the repository root; takes a few minutes
    python3 tools/mutate.py retry      # only the faults whose name contains "retry"

A line coverage number says which lines ran, not whether any test would fail if a line were wrong.
Each entry below is a small, plausible fault: an off-by-one, a missing guard, a dropped state
update. For every fault the hub is rebuilt and its tests are run; a fault no test catches is a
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
 ("no low-balance switch-off", "            if (balance < floor && j.active && gasleft() >= STOP_GAS_RESERVE) {\n                _stop(jobId, j);", "            if (false) {\n                _stop(jobId, j);"),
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
]


def main() -> int:
    wanted = sys.argv[1].lower() if len(sys.argv) > 1 else ""
    chosen = [m for m in MUTATIONS if wanted in m[0].lower()]
    with tempfile.TemporaryDirectory(prefix="valtrex-mutate-") as tmp:
        work = pathlib.Path(tmp) / "contracts"
        work.mkdir()
        for name in ("src", "test", "out", "cache"):
            if (CONTRACTS / name).exists():
                shutil.copytree(CONTRACTS / name, work / name, symlinks=True)
        for name in ("foundry.toml", "remappings.txt"):
            shutil.copy(CONTRACTS / name, work / name)
        (work / "lib").symlink_to(CONTRACTS / "lib", target_is_directory=True)

        hub = work / "src" / "ValtrexHub.sol"
        original = hub.read_text()
        survivors = []
        for name, old, new in chosen:
            if original.count(old) != 1:
                print(f"STALE     {name}: its pattern occurs {original.count(old)} times; update this script")
                survivors.append(name + " (stale pattern)")
                continue
            hub.write_text(original.replace(old, new))
            run = subprocess.run(["forge", "test", "--match-contract", "ValtrexHubTest"], cwd=work, capture_output=True, text=True)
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
