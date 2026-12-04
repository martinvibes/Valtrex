// Deploys Valtrex and the demo upkeep, step by step. Safe to re-run: every step first checks what
// already exists (deployments/<name>.json plus the chain itself) and only does what is missing.
//
//   npm run deploy -- --plan                    show balances and what would be spent, send nothing
//   npm run deploy                              do it
//   npm run deploy -- --defer-runner-funding    leave the runner unfunded (used by the retry scenario)

import { formatEther, parseEther, parseEventLogs, type Address } from "viem";
import { erc20Abi, faucetAbi, payableBridgeAbi, TRANSFER_TOPIC } from "./abis.js";
import {
  account,
  artifact,
  CRON_TOPICS,
  deploy,
  destination,
  lasna,
  loadState,
  mined,
  reader,
  REACTIVE_IGNORE,
  saveState,
  signer,
  sleep,
} from "./env.js";

const planOnly = process.argv.includes("--plan");
const deferRunnerFunding = process.argv.includes("--defer-runner-funding");

const destId = Number(process.env.DEST_CHAIN ?? 84532);
const dest = destination(destId);

const cron = process.env.CRON ?? "10";
const cronTopic = CRON_TOPICS[cron];
if (cronTopic === undefined) throw new Error(`CRON must be one of ${Object.keys(CRON_TOPICS).join(", ")}`);

const amount = {
  /** lREACT the deployer should hold on Lasna before deploying. */
  targetReact: parseEther(process.env.TARGET_REACT ?? "5"),
  hubSeed: parseEther(process.env.HUB_SEED ?? "0.3"),
  runnerFund: parseEther(process.env.RUNNER_FUND ?? "0.002"),
  monitorJob: parseEther(process.env.MONITOR_JOB_FUND ?? "2"),
  /** The demo wallet is kept at or above `min` WETH by topping it up to `level`. */
  min: parseEther("0.001"),
  level: parseEther("0.002"),
  /** Left on the destination chain for gas after everything else. */
  gasReserve: parseEther("0.003"),
};

const me = account().address;
const L = { read: reader(lasna), write: signer(lasna) };
const D = { read: reader(dest.chain), write: signer(dest.chain) };
const hubArt = artifact("ValtrexHub");
const runnerArt = artifact("ValtrexRunner");
const monitorArt = artifact("ERC20BalanceMonitor");

const state = loadState();
state.deployer ??= me;
state.cron ??= cron;
const d = (state.destinations[String(destId)] ??= {});
d.weth ??= dest.weth;

async function main() {
  const [reactBal, ethBal] = await Promise.all([L.read.getBalance({ address: me }), D.read.getBalance({ address: me })]);
  console.log(`Deployer ${me}`);
  console.log(`  ${lasna.name}: ${formatEther(reactBal)} lREACT`);
  console.log(`  ${dest.chain.name}: ${formatEther(ethBal)} ETH`);

  // ------------------------------------------------------------ 1. lREACT
  const reactShort = state.hub ? 0n : reactBal >= amount.targetReact ? 0n : amount.targetReact - reactBal;
  const faucetEth = reactShort / 100n;
  const destNeeds =
    faucetEth + (d.runnerFunded || deferRunnerFunding ? 0n : amount.runnerFund) + (d.monitorFundedTx ? 0n : amount.level * 2n) + amount.gasReserve;
  console.log(`\nPlan`);
  console.log(`  lREACT still needed on Lasna: ${formatEther(reactShort)} (= ${formatEther(faucetEth)} ETH through the faucet)`);
  console.log(`  ETH needed on ${dest.chain.name}: about ${formatEther(destNeeds)}`);
  if (ethBal < destNeeds) {
    console.log(`\n✗ Not enough ETH on ${dest.chain.name}: have ${formatEther(ethBal)}, need about ${formatEther(destNeeds)}.`);
    console.log(`  Send testnet ETH to ${me} and run this again.`);
    process.exit(planOnly ? 0 : 1);
  }
  if (planOnly) return;

  if (faucetEth > 0n) {
    if (!dest.faucet) throw new Error(`${dest.chain.name} has no lREACT faucet; fund ${me} on Lasna another way.`);
    console.log(`\n[1] Getting lREACT: ${formatEther(faucetEth)} ETH to Reactive's faucet`);
    const hash = await D.write.writeContract({ address: dest.faucet, abi: faucetAbi, functionName: "request", args: [me], value: faucetEth });
    await mined(dest.chain, hash, "faucet request");
    const want = reactBal + (reactShort * 9n) / 10n;
    for (let i = 0; ; i++) {
      const now = await L.read.getBalance({ address: me });
      if (now >= want) {
        console.log(`  ✓ ${formatEther(now)} lREACT on Lasna`);
        break;
      }
      if (i > 120) throw new Error("lREACT did not arrive within 10 minutes. Re-run later; the ETH was sent.");
      await sleep(5_000);
    }
  }

  // --------------------------------------------------------------- 2. hub
  if (!state.hub) {
    console.log(`\n[2] ValtrexHub on ${lasna.name} (timer: Cron${cron}, treasury seed ${formatEther(amount.hubSeed)} lREACT)`);
    state.hub = await deploy(lasna, "ValtrexHub", hubArt, [cronTopic], amount.hubSeed);
    saveState(state);
  }
  const hub = state.hub.address;

  // ------------------------------------------------------------ 3. runner
  if (!d.runner) {
    console.log(`\n[3] ValtrexRunner on ${dest.chain.name}`);
    d.runner = await deploy(dest.chain, "ValtrexRunner", runnerArt, [dest.callbackProxy, hub]);
    saveState(state);
  }
  const runner = d.runner.address;

  const registered = (await L.read.readContract({ address: hub, abi: hubArt.abi, functionName: "runnerOf", args: [BigInt(destId)] })) as Address;
  if (registered.toLowerCase() !== runner.toLowerCase()) {
    if (BigInt(registered) !== 0n) throw new Error(`Hub already has a different runner for ${destId}: ${registered}`);
    console.log(`\n[4] Telling the hub about the runner`);
    const hash = await L.write.writeContract({ address: hub, abi: hubArt.abi, functionName: "setRunner", args: [BigInt(destId), runner] });
    await mined(lasna, hash, "setRunner");
    d.runnerRegistered = hash;
    saveState(state);
  }

  if (!d.runnerFunded && !deferRunnerFunding) {
    console.log(`\n[5] Prepaying ${formatEther(amount.runnerFund)} ETH of callback fees for the runner`);
    const hash = await D.write.writeContract({
      address: dest.callbackProxy,
      abi: payableBridgeAbi,
      functionName: "depositTo",
      args: [runner],
      value: amount.runnerFund,
    });
    await mined(dest.chain, hash, "depositTo(runner)");
    d.runnerFunded = hash;
    saveState(state);
  }

  // ------------------------------------------------- 4. the demo upkeep
  const jobCount = (await L.read.readContract({ address: hub, abi: hubArt.abi, functionName: "jobCount" })) as bigint;
  const forwarderOf = async (jobId: bigint) =>
    (await D.read.readContract({ address: runner, abi: runnerArt.abi, functionName: "forwarderOf", args: [jobId] })) as Address;

  if (!d.monitor) {
    console.log(`\n[6] Chainlink ERC20BalanceMonitor (unmodified) on ${dest.chain.name}, watching WETH`);
    d.monitor = await deploy(dest.chain, "ERC20BalanceMonitor", monitorArt, [dest.weth, await forwarderOf(jobCount + 1n), 0n]);
    saveState(state);
  }
  const monitor = d.monitor.address;

  const watchList = (await D.read.readContract({ address: monitor, abi: monitorArt.abi, functionName: "getWatchList" })) as Address[];
  if (watchList.length === 0) {
    const hash = await D.write.writeContract({
      address: monitor,
      abi: monitorArt.abi,
      functionName: "setWatchList",
      args: [[me], [amount.min], [amount.level]],
    });
    await mined(dest.chain, hash, `watch ${me}: keep at least ${formatEther(amount.min)} WETH, top up to ${formatEther(amount.level)}`);
    d.watchListTx = hash;
    saveState(state);
  }

  const wethOf = (who: Address) => D.read.readContract({ address: dest.weth, abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const [myWeth, monitorWeth] = await Promise.all([wethOf(me), wethOf(monitor)]);
  const wantMine = amount.level;
  const wantMonitor = amount.level;
  const toWrap = (myWeth < wantMine ? wantMine - myWeth : 0n) + (monitorWeth < wantMonitor ? wantMonitor - monitorWeth : 0n);
  if (toWrap > 0n) {
    console.log(`\n[7] Wrapping ${formatEther(toWrap)} ETH into WETH for the demo`);
    await mined(dest.chain, await D.write.writeContract({ address: dest.weth, abi: erc20Abi, functionName: "deposit", value: toWrap }), "WETH deposit");
  }
  if (monitorWeth < wantMonitor) {
    const hash = await D.write.writeContract({ address: dest.weth, abi: erc20Abi, functionName: "transfer", args: [monitor, wantMonitor - monitorWeth] });
    await mined(dest.chain, hash, "fund the monitor with WETH");
    d.monitorFundedTx = hash;
    saveState(state);
  }

  // ----------------------------------------------------------- 5. the job
  if (!state.jobs.monitor) {
    console.log(`\n[8] Registering the job: wake on WETH Transfer(from = ${me}) on ${dest.chain.name}`);
    const hash = await L.write.writeContract({
      address: hub,
      abi: hubArt.abi,
      functionName: "registerJob",
      args: [
        {
          chainId: BigInt(destId),
          target: monitor,
          checkData: "0x",
          gasLimit: 0n,
          heartbeat: 0,
          perLog: false,
          triggers: [
            { chainId: BigInt(destId), emitter: dest.weth, topic0: TRANSFER_TOPIC, topic1: BigInt(me), topic2: REACTIVE_IGNORE, topic3: REACTIVE_IGNORE },
          ],
        },
      ],
      value: amount.monitorJob,
    });
    const receipt = await mined(lasna, hash, `registerJob (funded with ${formatEther(amount.monitorJob)} lREACT)`);
    const [registeredEvent] = parseEventLogs({ abi: hubArt.abi, logs: receipt.logs, eventName: "JobRegistered" }) as unknown as { args: { jobId: bigint } }[];
    if (!registeredEvent) throw new Error("JobRegistered not found in receipt");
    const jobId = registeredEvent.args.jobId;
    state.jobs.monitor = { jobId: jobId.toString(), txHash: hash, block: receipt.blockNumber.toString(), forwarder: await forwarderOf(jobId), target: monitor };
    saveState(state);
  }

  // Chainlink's monitor only lets its "keeper registry" perform it. That must be this job's forwarder.
  const job = state.jobs.monitor;
  const keeper = (await D.read.readContract({ address: monitor, abi: monitorArt.abi, functionName: "getKeeperRegistryAddress" })) as Address;
  if (keeper.toLowerCase() !== job.forwarder.toLowerCase()) {
    const hash = await D.write.writeContract({ address: monitor, abi: monitorArt.abi, functionName: "setKeeperRegistryAddress", args: [job.forwarder] });
    await mined(dest.chain, hash, `monitor now trusts job ${job.jobId}'s forwarder ${job.forwarder}`);
  }

  // ------------------------------------- 6. upkeeps for the other job types
  if (!d.counter) {
    console.log(`\n[9] Chainlink UpkeepCounter and LogUpkeepCounter (unmodified) for the timer and log-trigger jobs`);
    d.counter = await deploy(dest.chain, "UpkeepCounter", artifact("UpkeepCounter"), [10n ** 12n, 0n]);
    saveState(state);
  }
  if (!d.logCounter) {
    d.logCounter = await deploy(dest.chain, "LogUpkeepCounter", artifact("LogUpkeepCounter"), [10n ** 12n]);
    saveState(state);
  }

  saveState(state);
  console.log(`\nDone. Hub ${hub} on ${lasna.name}; runner ${runner}, monitor ${monitor} on ${dest.chain.name}; job ${job.jobId}.`);
  console.log(`Next: npm run health, then npm run loops -- 30`);
}

main().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});

