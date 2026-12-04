// Measures the alternative: the same upkeep kept by an ordinary bot that polls on a fixed period.
//
// It deploys a second, identical Chainlink ERC20BalanceMonitor whose keeper is this wallet, pauses
// the Valtrex job so the two never compete for one event, then for each loop sends the same
// balance-dropping transfer and lets a poller notice it: call checkUpkeep every PERIOD seconds, send
// performUpkeep when it says yes. Nothing here is simulated or assumed; both the polls and the
// performs are real calls and real transactions.
//
//   npm run baseline -- 15              15 loops against a keeper polling every 15 s
//   npm run baseline -- 15 --period 60

import { formatEther, type Address } from "viem";
import { erc20Abi } from "./abis.js";
import { account, artifact, deploy, destination, lasna, loadState, mined, saveState, signer, sleep } from "./env.js";
import { balanceMonitorAbi, hubAbi } from "./generated/abi.js";
import { clients, followDispatch, writeEvidence, type BaselineFile } from "./loop.js";
import { writeReport } from "./report.js";

const count = Number(process.argv[2] ?? 15);
const periodArg = process.argv.indexOf("--period");
const periodSec = periodArg > 0 ? Number(process.argv[periodArg + 1]) : 15;
if (!Number.isInteger(count) || count < 1 || !(periodSec > 0)) throw new Error("usage: npm run baseline -- <count> [--period seconds]");

const destId = Number(process.env.DEST_CHAIN ?? 84532);
const dest = destination(destId);
const state = loadState();
const c = clients(state, destId);
const d = state.destinations[String(destId)]!;
const job = state.jobs.monitor;
if (!job) throw new Error("No monitor job in the deployment file. Run `npm run deploy` first.");
const jobId = BigInt(job.jobId);
const me = account().address;
const D = signer(dest.chain);
const L = signer(lasna);
const hub = { address: c.hub, abi: hubAbi } as const;
const wethOf = (who: Address) => c.D.readContract({ address: dest.weth, abi: erc20Abi, functionName: "balanceOf", args: [who] });

async function main() {
  const [, min, level] = await c.D.readContract({ address: job!.target, abi: balanceMonitorAbi, functionName: "getAccountInfo", args: [me] });
  const low = min - min / 10n;

  if (!d.controlMonitor) {
    console.log(`Deploying the control: an identical ERC20BalanceMonitor whose keeper is ${me}`);
    d.controlMonitor = await deploy(dest.chain, "ERC20BalanceMonitor (control)", artifact("ERC20BalanceMonitor"), [dest.weth, me, 0n]);
    saveState(state);
  }
  const control = { address: d.controlMonitor.address, abi: balanceMonitorAbi } as const;
  if ((await c.D.readContract({ ...control, functionName: "getWatchList" })).length === 0) {
    await mined(dest.chain, await D.writeContract({ ...control, functionName: "setWatchList", args: [[me], [min], [level]] }), "control watches the same wallet with the same thresholds");
  }

  const wasActive = (await c.L.readContract({ ...hub, functionName: "getJob", args: [jobId] })).active;
  if (wasActive) await mined(lasna, await L.writeContract({ ...hub, functionName: "pauseJob", args: [jobId] }), `pause Valtrex job ${jobId} for the duration`);

  const file: BaselineFile = { deployment: process.env.DEPLOYMENT ?? "testnet", monitor: d.controlMonitor.address, chainId: destId, periodSec, pollsMade: 0, started: new Date().toISOString(), loops: [] };
  let current: BaselineFile["loops"][number] | undefined;
  let originSeenAt = 0;
  let stop = false;

  // The keeper bot. It knows nothing about the loops below; it just polls.
  const poller = (async () => {
    const t0 = Date.now();
    for (let k = 1; !stop; k++) {
      const wait = t0 + k * periodSec * 1000 - Date.now();
      if (wait > 0) await sleep(wait);
      if (stop) break;
      file.pollsMade++;
      const [needed, performData] = await c.D.readContract({ ...control, functionName: "checkUpkeep", args: ["0x"] });
      if (!needed) continue;
      const noticedAt = Date.now();
      const hash = await D.writeContract({ ...control, functionName: "performUpkeep", args: [performData] });
      const receipt = await c.D.waitForTransactionReceipt({ hash, pollingInterval: 250 });
      const block = await c.D.getBlock({ blockNumber: receipt.blockNumber });
      if (current && !current.performed) {
        current.performed = { txHash: hash, block: receipt.blockNumber.toString(), timestamp: Number(block.timestamp) };
        current.noticedAfterMs = noticedAt - originSeenAt;
      }
    }
  })();

  try {
    for (let i = 1; i <= count; i++) {
      // A random pause up to one full period, so events land anywhere in the poller's cycle.
      await sleep(Math.random() * periodSec * 1000);
      const balance = await wethOf(me);
      if (balance < min) throw new Error("the wallet is below the minimum before the loop started");
      const hash = await D.writeContract({ address: dest.weth, abi: erc20Abi, functionName: "transfer", args: [d.controlMonitor.address, balance - low] });
      const receipt = await c.D.waitForTransactionReceipt({ hash, pollingInterval: 250 });
      const block = await c.D.getBlock({ blockNumber: receipt.blockNumber });
      originSeenAt = Date.now();
      current = { n: i, origin: { txHash: hash, block: receipt.blockNumber.toString(), timestamp: Number(block.timestamp) } };
      file.loops.push(current);

      const deadline = Date.now() + periodSec * 5000 + 60_000;
      while (!current.performed && Date.now() < deadline) await sleep(300);
      const took = current.performed ? `${current.performed.timestamp - current.origin.timestamp}s event→performed` : "NOT performed";
      console.log(`baseline ${String(i).padStart(2)}  origin ${hash.slice(0, 10)}…  ${took}`);
      writeEvidence("baseline.json", file);
      if (!current.performed) throw new Error("the polling keeper did not perform in time");
    }
  } finally {
    stop = true;
    file.finished = new Date().toISOString();
    writeEvidence("baseline.json", file);
    if (wasActive) {
      const [before, lasnaFrom, destFrom] = await Promise.all([c.L.readContract({ ...hub, functionName: "dispatchCount" }), c.L.getBlockNumber(), c.D.getBlockNumber()]);
      const sentAt = Date.now();
      await mined(lasna, await L.writeContract({ ...hub, functionName: "resumeJob", args: [jobId] }), `resume Valtrex job ${jobId}`);
      // Resuming checks once straight away, in case something happened while the job was paused.
      const t = await followDispatch(c, { jobId, afterDispatchId: before, lasnaFrom, destFrom, sentAt, timeoutMs: 180_000 });
      console.log(`  check on resume: ${t?.settled?.outcome ?? "not settled yet"}`);
    }
  }
  await poller;
  console.log(`\nThe poller made ${file.pollsMade} calls for ${file.loops.length} events. Wallet holds ${formatEther(await wethOf(me))} WETH.`);
  console.log(`Wrote ${writeReport()}`);
}

main().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
