// Runs complete loops, one after another, and records each one.
//
// One loop: the demo wallet sends WETH away on the destination chain so its balance falls below the
// minimum the Chainlink monitor guards -> Reactive delivers that Transfer log to the hub -> the hub
// requests a callback -> the runner checks and performs the monitor, which tops the wallet up ->
// the runner's acknowledgement travels back and the hub settles the dispatch.
//
//   npm run loops -- 30              run 30 loops
//   npm run loops -- 30 --jitter 10  wait a random 0-10 s between loops (default 20)
//
// Every loop is appended to evidence/<deployment>/loops.json as soon as it finishes.

import { formatEther, parseEther, type Address, type Hex } from "viem";
import { erc20Abi } from "./abis.js";
import { account, destination, loadState, signer, sleep, txUrl } from "./env.js";
import { balanceMonitorAbi, hubAbi } from "./generated/abi.js";
import { clients, debts, followDispatch, money, readEvidence, writeEvidence, type LoopRecord, type LoopsFile } from "./loop.js";
import { writeReport } from "./report.js";

const count = Number(process.argv[2] ?? 30);
const jitterArg = process.argv.indexOf("--jitter");
const jitterSec = jitterArg > 0 ? Number(process.argv[jitterArg + 1]) : 20;
if (!Number.isInteger(count) || count < 1) throw new Error("usage: npm run loops -- <count> [--jitter seconds]");

const destId = Number(process.env.DEST_CHAIN ?? 84532);
const dest = destination(destId);
const state = loadState();
const job = state.jobs.monitor;
if (!job) throw new Error("No monitor job in the deployment file. Run `npm run deploy` first.");
const c = clients(state, destId);
const me = account().address;
const wallet = signer(dest.chain);
const jobId = BigInt(job.jobId);
const monitor = job.target;

/** A loop is not started unless the job holds this much above the hub's floor, so the job is still switched on afterwards. A loop is charged about 0.047 lREACT. */
const loopReserve = parseEther(process.env.LOOP_RESERVE ?? "0.048");

const wethOf = (who: Address) => c.D.readContract({ address: dest.weth, abi: erc20Abi, functionName: "balanceOf", args: [who] });

async function main() {
  const [, min, level] = await c.D.readContract({ address: monitor, abi: balanceMonitorAbi, functionName: "getAccountInfo", args: [me] });
  if (level === 0n) throw new Error(`${me} is not on the monitor's watch list`);
  const low = min - min / 10n;

  const file = readEvidence<LoopsFile>("loops.json", {
    deployment: process.env.DEPLOYMENT ?? "testnet",
    hub: c.hub,
    runner: c.runner,
    monitor,
    jobId: job!.jobId,
    originChainId: destId,
    runs: [],
    loops: [],
  });
  if (file.hub.toLowerCase() !== c.hub.toLowerCase()) throw new Error("evidence/loops.json belongs to a different hub; move it away first.");
  const run = { started: new Date().toISOString(), loops: 0 } as LoopsFile["runs"][number];
  file.runs.push(run);

  const atStart = await money(c, jobId, dest.callbackProxy);
  console.log(`Job ${jobId} holds ${formatEther(atStart.jobBalance)} lREACT; runner has ${formatEther(atStart.runnerReserve)} ETH prepaid for callbacks.`);
  console.log(`Each loop drops ${me}'s WETH to ${formatEther(low)}, below the monitor's minimum of ${formatEther(min)}.\n`);

  for (let i = 1; i <= count; i++) {
    const balance = await wethOf(me);
    if (balance < min) throw new Error(`The wallet is already below the minimum (${formatEther(balance)} WETH): the last top-up did not happen. Check \`npm run health\`.`);
    const jobNow = await c.L.readContract({ address: c.hub, abi: hubAbi, functionName: "getJob", args: [jobId] });
    if (!jobNow.active) throw new Error(`Job ${jobId} is not active (balance ${formatEther(jobNow.balance)} lREACT). Fund or resume it.`);
    const floor = await c.L.readContract({ address: c.hub, abi: hubAbi, functionName: "minJobBalance" });
    if (jobNow.balance < floor + loopReserve) {
      // Starting a loop the job cannot pay for would only get it switched off part-way through.
      console.log(`Stopping after ${i - 1} loop${i === 2 ? "" : "s"}: job ${jobId} holds ${formatEther(jobNow.balance)} lREACT, and a loop needs about ${formatEther(loopReserve)} above the floor of ${formatEther(floor)}.`);
      console.log(`Add to it with fundJob to run more.`);
      break;
    }

    if (i > 1 && jitterSec > 0) await sleep(Math.random() * jitterSec * 1000);

    const [before, afterDispatchId, lasnaFrom] = await Promise.all([
      money(c, jobId, dest.callbackProxy),
      c.L.readContract({ address: c.hub, abi: hubAbi, functionName: "dispatchCount" }),
      c.L.getBlockNumber(),
    ]);

    const sentAt = Date.now();
    const hash: Hex = await wallet.writeContract({ address: dest.weth, abi: erc20Abi, functionName: "transfer", args: [monitor, balance - low] });
    const receipt = await c.D.waitForTransactionReceipt({ hash, pollingInterval: 250, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`origin transfer reverted: ${txUrl(dest.chain, hash)}`);
    const originBlock = await c.D.getBlock({ blockNumber: receipt.blockNumber });
    const origin = { chainId: destId, txHash: hash, block: receipt.blockNumber.toString(), timestamp: Number(originBlock.timestamp), minedSeenMs: Date.now() - sentAt };

    process.stdout.write(`loop ${String(i).padStart(2)}  origin ${hash.slice(0, 10)}…`);
    const trace = await followDispatch(c, {
      jobId,
      afterDispatchId,
      lasnaFrom,
      destFrom: receipt.blockNumber,
      sentAt,
      onPhase: (p) => process.stdout.write(` → ${p}`),
    });

    const after = await money(c, jobId, dest.callbackProxy);
    const toppedUp = (await wethOf(me)) >= level;
    const result = !trace ? "missed" : trace.abandoned ? "abandoned" : trace.settled ? trace.settled.outcome : "timeout";
    const record: LoopRecord = {
      run: run.started,
      n: file.loops.length + 1,
      origin,
      trace,
      result,
      toppedUp,
      cost: {
        jobCharged: (before.jobBalance - after.jobBalance).toString(),
        hubSpent: (before.hubBalance - after.hubBalance).toString(),
        callbackFee: (before.runnerReserve + before.runnerBalance - after.runnerReserve - after.runnerBalance).toString(),
      },
    };
    file.loops.push(record);
    run.loops += 1;
    writeEvidence("loops.json", file);

    const took = trace?.callback ? `${trace.callback.timestamp - origin.timestamp}s event→performed` : "";
    console.log(`  ${took}${toppedUp ? "" : "  (wallet NOT topped up)"}`);
    if (result !== "performed") console.log(`    ! loop ended as "${result}"`);
  }

  // A little after the last loop, so any trailing timer tick is paid for before the totals are read.
  await sleep(15_000);
  const atEnd = await money(c, jobId, dest.callbackProxy);
  run.finished = new Date().toISOString();
  run.hubSpentTotal = (atStart.hubBalance - atEnd.hubBalance).toString();
  run.runnerSpentTotal = (atStart.runnerReserve + atStart.runnerBalance - atEnd.runnerReserve - atEnd.runnerBalance).toString();
  writeEvidence("loops.json", file);

  const { hubDebt, runnerDebt } = await debts(c, dest.callbackProxy);
  console.log(`\nDebt after the run: hub ${formatEther(hubDebt)} lREACT, runner ${formatEther(runnerDebt)} ETH.`);
  console.log(`Wrote ${writeReport()}`);
}

main().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
