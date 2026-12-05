// A reading of everything that has to stay true for Valtrex to keep working: nobody is in debt to
// Reactive, the hub can pay every job back, and each job is funded and active.
//
//   npm run health            print it; exits 1 if something needs attention
//   npm run health -- --save  also write evidence/<deployment>/health.json

import { formatEther, formatGwei, type Address } from "viem";
import { erc20Abi, payableBridgeAbi } from "./abis.js";
import { destination, lasna, loadState, reader, SYSTEM } from "./env.js";
import { hubAbi } from "./generated/abi.js";
import { clients, writeEvidence } from "./loop.js";

const destId = Number(process.env.DEST_CHAIN ?? 84532);
const dest = destination(destId);
const state = loadState();
const c = clients(state, destId);
const deployer = state.deployer as Address;
const f = (wei: bigint, unit: string) => `${formatEther(wei)} ${unit}`;
/** Roughly what one event, callback and acknowledgement are charged to a job, in lREACT. */
const LOOP_CHARGE = 45_000_000_000_000_000n;

async function main() {
  const hub = { address: c.hub, abi: hubAbi } as const;
  const L = reader(lasna);
  const [
    deployerReact, deployerEth, deployerWeth,
    hubBalance, treasury, owedToJobs, hubDebt, hubReserve,
    cronSubscribed, open, dispatches, ticks, retryAfterBlocks, maxAttempts, minJobBalance, premium, callbackGasPrice, jobCount,
    runnerBalance, runnerReserve, runnerDebt, lasnaBlock, destBlock,
  ] = await Promise.all([
    L.getBalance({ address: deployer }),
    c.D.getBalance({ address: deployer }),
    c.D.readContract({ address: dest.weth, abi: erc20Abi, functionName: "balanceOf", args: [deployer] }),
    L.getBalance({ address: c.hub }),
    L.readContract({ ...hub, functionName: "treasury" }),
    L.readContract({ ...hub, functionName: "totalJobBalances" }),
    L.readContract({ address: SYSTEM, abi: payableBridgeAbi, functionName: "debt", args: [c.hub] }),
    L.readContract({ address: SYSTEM, abi: payableBridgeAbi, functionName: "reserves", args: [c.hub] }),
    L.readContract({ ...hub, functionName: "cronSubscribed" }),
    L.readContract({ ...hub, functionName: "openDispatchCount" }),
    L.readContract({ ...hub, functionName: "dispatchCount" }),
    L.readContract({ ...hub, functionName: "ticks" }),
    L.readContract({ ...hub, functionName: "retryAfterBlocks" }),
    L.readContract({ ...hub, functionName: "maxAttempts" }),
    L.readContract({ ...hub, functionName: "minJobBalance" }),
    L.readContract({ ...hub, functionName: "premiumPerMille" }),
    L.readContract({ ...hub, functionName: "callbackGasPrice", args: [BigInt(destId)] }),
    L.readContract({ ...hub, functionName: "jobCount" }),
    c.D.getBalance({ address: c.runner }),
    c.D.readContract({ address: dest.callbackProxy, abi: payableBridgeAbi, functionName: "reserves", args: [c.runner] }),
    c.D.readContract({ address: dest.callbackProxy, abi: payableBridgeAbi, functionName: "debt", args: [c.runner] }),
    L.getBlockNumber(),
    c.D.getBlockNumber(),
  ]);

  const jobs = [];
  for (let id = 1n; id <= jobCount; id++) {
    const [job, stats] = await Promise.all([
      L.readContract({ ...hub, functionName: "getJob", args: [id] }),
      L.readContract({ ...hub, functionName: "getStats", args: [id] }),
    ]);
    const answered = stats.performed + stats.notNeeded + stats.failed;
    jobs.push({
      id: id.toString(),
      name: Object.entries(state.jobs).find(([, j]) => j.jobId === id.toString())?.[0] ?? "",
      status: job.cancelled ? "cancelled" : job.active ? "active" : "off",
      kind: job.perLog ? "one run per log" : job.heartbeat ? `every ${job.heartbeat} ticks` : "on event",
      target: job.target,
      balance: job.balance,
      inFlight: job.inflight,
      stats,
      meanRoundTripBlocks: answered ? Number(stats.totalRoundTripBlocks) / answered : null,
    });
  }

  const problems: string[] = [];
  if (hubDebt > 0n) problems.push(`the hub owes Reactive ${f(hubDebt, "lREACT")}: it gets no events until it is refilled and someone calls hub.coverDebt()`);
  if (runnerDebt > 0n) problems.push(`the runner owes the callback proxy ${f(runnerDebt, "ETH")}: callbacks to it are refused until it is refilled and someone calls runner.coverDebt()`);
  if (hubBalance < owedToJobs) problems.push(`the hub holds less than it owes its jobs`);
  if (runnerReserve + runnerBalance === 0n) problems.push(`the runner has nothing left to pay for callbacks`);
  for (const j of jobs) {
    if (j.status === "off") problems.push(`job ${j.id} is switched off (balance ${f(j.balance, "lREACT")})`);
    if (j.status === "active" && j.balance < minJobBalance + LOOP_CHARGE) problems.push(`job ${j.id} cannot pay for another run (${f(j.balance, "lREACT")}; the floor is ${f(minJobBalance, "lREACT")})`);
  }

  console.log(`Deployer ${deployer}`);
  console.log(`  ${f(deployerReact, "lREACT")} · ${f(deployerEth, "ETH")} · ${f(deployerWeth, "WETH")}`);
  console.log(`\nHub ${c.hub} on ${lasna.name} (block ${lasnaBlock})`);
  console.log(`  holds ${f(hubBalance, "lREACT")}: ${f(owedToJobs, "")}owed to jobs, ${f(treasury, "")}treasury`);
  console.log(`  debt to Reactive ${f(hubDebt, "lREACT")} · prepaid with Reactive ${f(hubReserve, "lREACT")}`);
  console.log(`  ${dispatches} dispatches so far, ${open} open · timer ${cronSubscribed ? "ON" : "off"} (${ticks} ticks seen)`);
  console.log(`  retry after ${retryAfterBlocks} blocks, give up after ${maxAttempts} attempts · job floor ${f(minJobBalance, "lREACT")} · premium ${Number(premium) / 10}%`);
  console.log(`  destination gas on ${c.destChain.name} is charged at ${formatGwei(callbackGasPrice)} gwei of lREACT per unit of a job's gas limit`);
  console.log(`\nRunner ${c.runner} on ${c.destChain.name} (block ${destBlock})`);
  console.log(`  prepaid for callbacks ${f(runnerReserve, "ETH")} · own balance ${f(runnerBalance, "ETH")} · debt ${f(runnerDebt, "ETH")}`);
  console.log(`\nJobs`);
  for (const j of jobs) {
    const s = j.stats;
    console.log(`  #${j.id} ${j.name.padEnd(10)} ${j.status.padEnd(9)} ${j.kind.padEnd(16)} ${f(j.balance, "lREACT")}`);
    console.log(
      `      ${s.dispatched} dispatched: ${s.performed} performed, ${s.notNeeded} not needed, ${s.failed} failed, ${s.abandoned} abandoned` +
        (j.meanRoundTripBlocks !== null ? ` · round trip ${j.meanRoundTripBlocks.toFixed(1)} blocks on average, ${s.lastRoundTripBlocks} last` : ""),
    );
  }
  console.log(problems.length ? `\n✗ Needs attention:\n${problems.map((p) => `  - ${p}`).join("\n")}` : `\n✓ Healthy: no debt anywhere, every job funded.`);

  if (process.argv.includes("--save")) {
    const big = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
    const path = writeEvidence(
      "health.json",
      JSON.parse(
        JSON.stringify(
          {
            taken: new Date().toISOString(),
            lasnaBlock, destBlock,
            hub: { address: c.hub, balance: hubBalance, treasury, owedToJobs, debt: hubDebt, reserve: hubReserve, dispatches, open, ticks, cronSubscribed },
            runner: { address: c.runner, balance: runnerBalance, reserve: runnerReserve, debt: runnerDebt },
            jobs,
            problems,
          },
          big,
        ),
      ),
    );
    console.log(`Wrote ${path}`);
  }
  if (problems.length) process.exit(1);
}

main().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
